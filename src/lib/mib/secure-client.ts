import crypto from 'node:crypto';
import { MibEngine } from './engine';
import { pushMibLog } from './log-buffer';
import { proxyManager } from './proxy-manager';
import { formatProxyForLog } from '../proxy/proxy-service';

const VERSION = 1;
const PREFIX = 'mib-sc-v' + VERSION + '|';

function toB64(buf: Buffer): string {
  return buf.toString('base64');
}

function fromB64(str: string): Buffer {
  return Buffer.from(str, 'base64');
}

export class MibSecureClient {
  private engine: MibEngine;
  private endpointUrl: string;
  private kid: string | null = null;
  private c2sKey: crypto.CipherKey | null = null;
  private s2cKey: crypto.CipherKey | null = null;
  private offset = 0;
  private seq = 0;

  constructor(engine: MibEngine, endpointUrl = 'https://mib.uz/sc') {
    this.engine = engine;
    this.endpointUrl = endpointUrl;
  }

  async handshake(attempt = 1): Promise<void> {
    // 1. Generate local ECDH P-256 keypair
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const pubKeyUncompressed = ecdh.getPublicKey(); // Raw 65 bytes 0x04...

    // Wrap raw ECDH uncompressed P-256 public key into SubjectPublicKeyInfo (SPKI) DER format
    const spkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
    const spkiDer = Buffer.concat([spkiPrefix, pubKeyUncompressed]);

    const t0 = Date.now();
    const hsRes = await this.engine.request(this.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SC': '1',
        'Referer': 'https://mib.uz/home'
      },
      body: JSON.stringify({ v: VERSION, op: 'hs', pub: toB64(spkiDer) })
    });

    const hsRawText = await hsRes.text();
    let hs: { kid: string; pub: string; salt: string; now?: number };
    try {
      hs = JSON.parse(hsRawText);
    } catch {
      if (this.engine.proxyUrl && !this.engine.sessionLocked && attempt < 3) {
        const msg = `⚠️ Proxy IP WAF/Rate-limited (${formatProxyForLog(this.engine.proxyUrl)}) [urinish ${attempt}/3]! Proksi almashtirilmoqda...`;
        console.log(`[mib] ${msg}`);
        try { (this.engine as any).log?.(msg); } catch { /* ignore */ }
        proxyManager.reportRateLimit(this.engine.proxyUrl);
        this.engine.rotateProxy();
        return this.handshake(attempt + 1);
      }
      throw new Error(`MIB /sc handshake javobi JSON emas (urinish ${attempt}): ${hsRawText.slice(0, 100)}`);
    }

    const t1 = Date.now();
    this.offset = typeof hs.now === 'number' ? hs.now - Math.round((t0 + t1) / 2) : 0;
    this.kid = hs.kid;

    // 2. Parse Server SPKI and compute shared ECDH secret (256 bits)
    const serverSpkiBuf = fromB64(hs.pub);
    // Uncompressed public key is last 65 bytes of SPKI
    const serverPubKeyUncompressed = serverSpkiBuf.subarray(serverSpkiBuf.length - 65);
    const sharedSecret = ecdh.computeSecret(serverPubKeyUncompressed);

    // 3. HKDF-SHA256 to derive c2s and s2c AES-256-GCM keys
    const salt = fromB64(hs.salt);
    const hkdfKey = crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.from(PREFIX + 'c2s'), 32);
    this.c2sKey = Buffer.from(hkdfKey);

    const hkdfKeyS2c = crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.from(PREFIX + 's2c'), 32);
    this.s2cKey = Buffer.from(hkdfKeyS2c);

    this.seq = 0;
  }

  async fetchCaptchaImage(cid: string): Promise<Buffer | null> {
    if (!this.kid || !this.c2sKey || !this.s2cKey) {
      await this.handshake();
    }

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        this.seq++;
        const iv = crypto.randomBytes(12);
        const msg = { cid, op: 'captcha', ts: Date.now() + this.offset };
        const plainMsg = Buffer.from(JSON.stringify(msg), 'utf-8');

        const reqAad = Buffer.from(`${PREFIX}req|${this.kid}|${this.seq}`, 'utf-8');

        // AES-256-GCM encrypt
        const cipher = crypto.createCipheriv('aes-256-gcm', this.c2sKey!, iv);
        cipher.setAAD(reqAad);
        const ciphertext = Buffer.concat([cipher.update(plainMsg), cipher.final()]);
        const tag = cipher.getAuthTag();
        const ctWithTag = Buffer.concat([ciphertext, tag]);

        const reqRes = await this.engine.request(this.endpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-SC': '1',
            'Referer': 'https://mib.uz/home'
          },
          body: JSON.stringify({
            v: VERSION,
            kid: this.kid,
            seq: this.seq,
            iv: toB64(iv),
            ct: toB64(ctWithTag)
          })
        });

        const resRawText = await reqRes.text();
        let resData: { iv: string; ct: string; error?: string; retryAfter?: number };
        try {
          resData = JSON.parse(resRawText);
        } catch {
          if (this.engine.proxyUrl && !this.engine.sessionLocked) {
            const msg = `⚠️ Proxy IP rate-limited/blocked (${formatProxyForLog(this.engine.proxyUrl)})! Proksi almashtirilmoqda...`;
            console.log(`[mib] ${msg}`);
            try { (this.engine as any).log?.(msg); } catch { /* ignore */ }
            proxyManager.reportRateLimit(this.engine.proxyUrl);
            this.engine.rotateProxy();
            await this.handshake();
            continue;
          }
          if (this.engine.sessionLocked) {
            if (this.engine.proxyUrl) proxyManager.reportRateLimit(this.engine.proxyUrl);
            throw new Error('WAF/Rate-limit (sessionLocked — inflight SMS himoyalangan)');
          }
          return null;
        }

        if (resData.error) {
          if (resData.error === 'sc_rate_limited') {
            const waitSec = Math.max(10, resData.retryAfter || 15);
            if (this.engine.sessionLocked) {
              if (this.engine.proxyUrl) proxyManager.reportRateLimit(this.engine.proxyUrl, waitSec * 1000);
              throw new Error(`WAF sc_rate_limited (${waitSec}s, sessionLocked)`);
            }
            if (this.engine.proxyUrl) {
              const msg = `⚠️ Proxy IP rate-limited (${formatProxyForLog(this.engine.proxyUrl)})! Proksi zudlik bilan almashtirilmoqda...`;
              console.log(`[mib] ${msg}`);
              try { (this.engine as any).log?.(msg); } catch { /* ignore */ }
              proxyManager.reportRateLimit(this.engine.proxyUrl, waitSec * 1000);
              this.engine.rotateProxy();
            } else {
              const msg = `⏸ MIB serveri Rate Limit berdi! ${waitSec} soniya (${Math.ceil(waitSec / 60)} daqiqa) avto-kutish...`;
              console.log(`[mib] ${msg}`);
              try { (this.engine as any).log?.(msg); } catch { /* ignore */ }
              await new Promise(r => setTimeout(r, waitSec * 1000));
            }
            await this.handshake();
            continue;
          }
          if (attempt === 1 && (resData.error === 'sc_rekey' || resData.error === 'sc_replay')) {
            await this.handshake();
            continue;
          }
          console.error('[MibSecureClient] Response error:', resData.error);
          return null;
        }

        const resIv = fromB64(resData.iv);
        const resCtWithTag = fromB64(resData.ct);
        const resTag = resCtWithTag.subarray(resCtWithTag.length - 16);
        const resCt = resCtWithTag.subarray(0, resCtWithTag.length - 16);

        const resAad = Buffer.from(`${PREFIX}res|${this.kid}|${this.seq}`, 'utf-8');

        // AES-256-GCM decrypt
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.s2cKey!, resIv);
        decipher.setAAD(resAad);
        decipher.setAuthTag(resTag);
        const plainBuf = Buffer.concat([decipher.update(resCt), decipher.final()]);

        const json = JSON.parse(plainBuf.toString('utf-8')) as { ok: boolean; data: string; mime?: string };
        if (json.ok && json.data) {
          return Buffer.from(json.data, 'base64');
        }
      } catch (err: any) {
        console.error('[MibSecureClient] Handshake/Decrypt retry error:', err.message || err);
        if (attempt === 1) {
          await this.handshake();
        }
      }
    }
    return null;
  }
}
