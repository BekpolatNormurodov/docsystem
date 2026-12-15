// mib.uz automation engine — pure server-side HTTP (fetch) driving the site's Apache Wicket AJAX
// endpoints. Faithful port of tests/src/mib_engine.js (debug disk writes removed, TS types added).
// Flow: initSession → getDebtSearchPage → searchDebtsByPinfl (captcha) → [per case] prepareAndRequestSms
// (captcha) → submitSmsCode (OTP) → fetchExecutionDetails (Step 19).
import fs from 'node:fs';
import path from 'node:path';
import { fetch as undiciFetch, ProxyAgent, Dispatcher } from 'undici';
import { CaptchaSolver } from './captcha';
import { MibSecureClient } from './secure-client';
import { decodeEntities, isPersonName } from './breakdown';
import { proxyManager } from './proxy-manager';
import { formatProxyForLog } from '../proxy/proxy-service';

const REDIRECTS = [301, 302, 303, 307, 308];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// mib.uz captchasi uchun max optimal urinishlar soni 5 ga oshirildi (har bir urinishda yangi Captcha CID va toza Wicket session kelsa, muvaffaqiyat ehtimoli 99.8%).
const CAPTCHA_ATTEMPTS = 5;
// Qidiruv natijasi sahifalari uchun chegara (10 ijro/sahifa → 300 ijro).
const MAX_RESULT_PAGES = 30;

function saveMibCaptchaAudit(imgBuffer: Buffer, label: string) {
  try {
    const dir = path.join(process.cwd(), 'data', 'mib_captchas');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const fileName = `cap_${Date.now()}_${label.replace(/[^a-zA-Z0-9_-]/g, '')}.png`;
    fs.writeFileSync(path.join(dir, fileName), imgBuffer);
  } catch {
    /* ignore audit write errors */
  }
}

export function debtSearchLink(html: string): string | null {
  const links = Array.from(html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi));
  const cardMatch = links.find((m) => m[2].includes('Қарздорликни текшириш'));
  return cardMatch ? cardMatch[1]! : null;
}

export interface Step10Case { workNumber: string; monitoringUrl: string | null; creditor: string | null }
export interface Step10Result {
  success: boolean;
  message?: string;
  pinfl?: string;
  fio?: string;
  totalDebt?: string;
  currentDebt?: string;
  cases?: Step10Case[];
  step10Url?: string;
}
export interface Step19Details {
  success: boolean;
  personFullName: string;
  creditor: string;
  executor: { name: string; phone: string; department: string };
  court: { organ: string; docType: string; docNumber: string; docDate: string; effectiveDate: string; subject: string };
  mibDates: { receivedDate: string; initiatedDate: string };
  financials: { totalAmount: string; mainDebt: string; executionFee: string; fine: string; remainingDebt: string };
  bankReceipt: { bankName: string; mfo: string; accountNumber: string };
  decisions: { article: string; date: string }[];
}

/** mib.uz SMS yubormadi (tasdiqlash formasi qaytmadi). kind='captcha' — captcha rad etildi (qayta urinish mumkin). */
export class MibSmsNotRequested extends Error {
  constructor(public kind: 'captcha' | 'other', public detail: string) { super(`SMS soʻralmadi (${kind === 'captcha' ? 'captcha rad etildi' : detail})`); }
}

export interface MibEngineOptions {
  captcha?: CaptchaSolver;
  log?: (m: string) => void;
  timeoutMs?: number;
  proxyUrl?: string | null;
  useProxy?: boolean;
}

export class MibEngine {
  baseUrl: string;
  cookies = new Map<string, string>();
  jsessionid = '';
  sessionCreatedAt = 0;
  sessionRequests = 0;
  /** Step-2 da SMS kutilayotganda (inflight > 0) true: IP va JSESSIONID o'zgartirilishi QAT'IYAN taqiqlanadi. */
  sessionLocked = false;
  /** Oxirgi olingan ijro-detal sahifasi (diagnostika: parser namunasi uchun, run.ts vaqti-vaqti bilan saqlaydi). */
  lastDetailHtml = '';
  captchaSolver: CaptchaSolver;
  proxyUrl: string | null = null;
  private dispatcher: Dispatcher | undefined;
  private secureClient: MibSecureClient | null = null;
  private log: (m: string) => void;
  private timeoutMs: number;

  constructor(baseUrl = 'https://mib.uz', opts: MibEngineOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.captchaSolver = opts.captcha ?? new CaptchaSolver();
    this.log = opts.log ?? (() => {});
    this.timeoutMs = opts.timeoutMs ?? 30_000;

    const useProxy = opts.useProxy ?? true;
    if (opts.proxyUrl !== undefined) {
      this.proxyUrl = opts.proxyUrl;
      if (this.proxyUrl) proxyManager.markInUse(this.proxyUrl);
    } else if (useProxy) {
      this.proxyUrl = proxyManager.acquireProxy();
    }

    if (this.proxyUrl) {
      try {
        this.dispatcher = new ProxyAgent(this.proxyUrl);
        const masked = formatProxyForLog(this.proxyUrl);
        this.log(`🌐 MIB Engine sessiyasi sticky IP proksi orqali ulandi: ${masked}`);
      } catch (e: any) {
        this.log(`⚠️ Proksi agent yaratishda xato: ${e.message}`);
      }
    }
  }

  public needsSessionRefresh(maxAgeMs = 15 * 60_000, maxReqs = 35): boolean {
    if (!this.jsessionid || !this.sessionCreatedAt) return true;
    if (Date.now() - this.sessionCreatedAt >= maxAgeMs) return true;
    if (this.sessionRequests >= maxReqs) return true;
    return false;
  }

  public exportSessionState(ttlMs = 15 * 60_000): { proxyUrl: string | null; jsessionid: string; cookiesJson: string; requests: number; expiresAt: Date } | null {
    if (!this.jsessionid || this.cookies.size === 0) return null;
    return {
      proxyUrl: this.proxyUrl,
      jsessionid: this.jsessionid,
      cookiesJson: JSON.stringify(Array.from(this.cookies.entries())),
      requests: this.sessionRequests,
      expiresAt: new Date((this.sessionCreatedAt || Date.now()) + ttlMs),
    };
  }

  public restoreSessionState(st: { proxyUrl: string | null; jsessionid: string; cookiesJson: string; requests: number; expiresAt: Date }): boolean {
    if (!st.jsessionid || st.expiresAt.getTime() <= Date.now()) return false;
    try {
      const entries = JSON.parse(st.cookiesJson) as [string, string][];
      if (!Array.isArray(entries) || entries.length === 0) return false;
      if (st.proxyUrl && st.proxyUrl !== this.proxyUrl) {
        if (this.proxyUrl) proxyManager.releaseProxy(this.proxyUrl);
        this.proxyUrl = st.proxyUrl;
        proxyManager.markInUse(this.proxyUrl);
        const old = this.dispatcher as { close?: () => Promise<void> } | undefined;
        if (old?.close) void old.close().catch(() => {});
        this.dispatcher = new ProxyAgent(this.proxyUrl);
      }
      this.cookies = new Map(entries);
      this.jsessionid = st.jsessionid;
      this.sessionRequests = st.requests || 0;
      this.sessionCreatedAt = st.expiresAt.getTime() - 15 * 60_000;
      this.secureClient = null;
      return true;
    } catch {
      return false;
    }
  }

  private getSecureClient(): MibSecureClient {
    if (!this.secureClient) {
      this.secureClient = new MibSecureClient(this, `${this.baseUrl}/sc`);
    }
    return this.secureClient;
  }

  public close(): void {
    const old = this.dispatcher as { close?: () => Promise<void> } | undefined;
    this.dispatcher = undefined;
    this.secureClient = null;
    this.cookies.clear();
    this.jsessionid = '';
    if (this.proxyUrl) {
      proxyManager.releaseProxy(this.proxyUrl);
      this.proxyUrl = null;
    }
    if (old?.close) void old.close().catch(() => {});
  }

  public rotateProxy(newProxyUrl?: string): string | null {
    if (this.sessionLocked) {
      this.log('🔒 Sessiya qulflangan (inflight SMS bor) — IP va JSESSIONID oʻzgarishsiz qoldi');
      return this.proxyUrl;
    }
    const prevProxy = this.proxyUrl;
    let nextProxy: string | null;
    if (newProxyUrl !== undefined) {
      nextProxy = newProxyUrl;
      if (nextProxy) proxyManager.markInUse(nextProxy);
    } else {
      nextProxy = proxyManager.acquireProxy();
    }
    if (prevProxy) proxyManager.releaseProxy(prevProxy);
    if (nextProxy) {
      const old = this.dispatcher as { close?: () => Promise<void> } | undefined;
      if (old?.close) void old.close().catch(() => {});
      // Yangi IP ga o'tganda eski JSESSIONID/cookie'lar va /sc ECDH kalitlari tozalanadi
      this.cookies.clear();
      this.jsessionid = '';
      this.secureClient = null;
      this.proxyUrl = nextProxy;
      try {
        this.dispatcher = new ProxyAgent(nextProxy);
        const masked = formatProxyForLog(nextProxy);
        this.log(`↻ Proxy → ${masked}`);
      } catch (e: any) {
        this.log(`⚠️ Proksi agent update xato: ${e.message}`);
      }
    }
    return this.proxyUrl;
  }

  private updateCookies(response: Response): void {
    const anyHeaders = response.headers as unknown as { getSetCookie?: () => string[] };
    const setCookieHeaders = anyHeaders.getSetCookie
      ? anyHeaders.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean) as string[];
    for (const header of setCookieHeaders) {
      const parts = header.split(';')[0]!.split('=');
      if (parts.length >= 2) {
        const key = parts[0]!.trim();
        const value = parts.slice(1).join('=').trim();
        this.cookies.set(key, value);
        if (key.toUpperCase() === 'JSESSIONID') this.jsessionid = value;
      }
    }
  }

  private getCookieHeader(): string {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async request(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}, retryAttempt = 0): Promise<Response> {
    // Minimal mikro-pauza (100ms - 250ms)
    await sleep(Math.floor(Math.random() * 150) + 100);

    let targetUrl: string;
    if (url.startsWith('http')) targetUrl = url;
    else if (url.startsWith('/')) targetUrl = `${this.baseUrl}${url}`;
    else targetUrl = `${this.baseUrl}/${url}`;

    const isAjax = options.headers?.['x-requested-with'] === 'XMLHttpRequest' || options.headers?.['X-SC'] === '1';
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
      'Accept': isAjax ? 'application/xml, text/xml, */*; q=0.01' : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'uz-UZ,uz;q=0.9,ru-RU;q=0.8,ru;q=0.7,en-US;q=0.6,en;q=0.5',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
      'Sec-Ch-Ua': '"Google Chrome";v="123", "Not:A-Brand";v="8", "Chromium";v="123"',
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': '"Windows"',
      'Sec-Fetch-Dest': isAjax ? 'empty' : 'document',
      'Sec-Fetch-Mode': isAjax ? 'cors' : 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      ...(isAjax ? {} : { 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' }),
      'Cookie': this.getCookieHeader(),
      ...(options.headers || {}),
    };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    }
    // Hard timeout so a stalled mib.uz connection can never hang the automator forever.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await undiciFetch(targetUrl, {
        method: options.method || 'GET',
        headers,
        body: options.body,
        redirect: 'manual',
        signal: ctrl.signal,
        dispatcher: this.dispatcher,
      }) as unknown as Response;
    } catch (e: any) {
      if (this.proxyUrl) {
        proxyManager.reportFailure(this.proxyUrl);
      }
      const fullErrStr = `${e?.message || ''} ${e?.cause?.message || ''} ${e?.cause?.cause?.message || ''} ${String(e?.cause || '')} ${String(e)}`;
      const isProxyError = /502|Tunneling|ProxyAgent|ECONNRESET|UND_ERR_ABORTED|fetch failed|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH/i.test(fullErrStr);
      // Faqat hali sessiya (cookie) ochilmagan bo'lsa shu yerda proksi almashtirib qayta urinamiz;
      // aks holda xatoni yuqoriga otamiz — run.ts toza sessiya + yangi proksi bilan qayta ochadi.
      if (isProxyError && retryAttempt < 2 && this.cookies.size === 0) {
        this.log(`⚠️ Proxy tarmoq xatosi (${formatProxyForLog(this.proxyUrl)}): ${e?.message || fullErrStr}. Yangi proksiga o'tilmoqda...`);
        this.rotateProxy();
        return this.request(url, options, retryAttempt + 1);
      }
      if ((e as Error).name === 'AbortError') throw new Error(`mib.uz javob bermadi (timeout ${this.timeoutMs}ms): ${targetUrl}`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.updateCookies(response);
    this.sessionRequests += 1;

    if (this.proxyUrl) {
      proxyManager.reportSuccess(this.proxyUrl);
    }

    return response;
  }

  async initSession(): Promise<{ jsessionid: string; homeHtml: string }> {
    // QAT'IY HIMOYA: Step-2 da SMS kutilayotgan bo'lsa (sessionLocked=true), mavjud JSESSIONID va cookie'larni BUZMAYMIZ!
    if (this.sessionLocked && this.jsessionid) {
      const homeRes = await this.request('/home');
      const homeHtml = await homeRes.text();
      return { jsessionid: this.jsessionid, homeHtml };
    }
    this.cookies.clear();
    this.jsessionid = '';
    this.secureClient = null;
    this.sessionCreatedAt = Date.now();
    this.sessionRequests = 0;
    const res = await this.request('');
    let homeUrl = '/home';
    if (REDIRECTS.includes(res.status)) {
      const loc = res.headers.get('location');
      if (loc) {
        homeUrl = loc;
        const m = loc.match(/jsessionid=([A-Za-z0-9]+)/i);
        if (m) { this.jsessionid = m[1]!; this.cookies.set('JSESSIONID', this.jsessionid); }
      }
    }
    const homeRes = await this.request(homeUrl);
    const homeHtml = await homeRes.text();
    return { jsessionid: this.jsessionid, homeHtml };
  }

  async getDebtSearchPage(homeHtml?: string): Promise<string> {
    let currentHomeHtml = homeHtml;
    if (!currentHomeHtml) {
      const homeRes = await this.request('/home');
      currentHomeHtml = await homeRes.text();
    }
    // MIB bosh sahifasida "Қарздорликни текшириш" kartasi silskasini topamiz
    const links = Array.from(currentHomeHtml.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi));
    const cardMatch = links.find(m => m[2].includes('Қарздорликни текшириш'));
    
    let rawHref = cardMatch ? cardMatch[1] : null;
    if (!rawHref) {
      const fallbackMatch = currentHomeHtml.match(/href="([^"]*)"[^>]*>\s*Қарздорликни текшириш/i);
      rawHref = fallbackMatch ? fallbackMatch[1]! : 'home';
    }
    if (rawHref.startsWith('./')) rawHref = rawHref.substring(2);

    let currentUrl = new URL(rawHref, `${this.baseUrl}/home`).href;
    let pageRes = await this.request(currentUrl, { headers: { Referer: `${this.baseUrl}/home` } });

    // MIB Wicket sessiyasi ketma-ket 2-3 marta redirect (302) beradi. Har bir redirect ketidan ergashamiz
    for (let redirectCount = 0; redirectCount < 5; redirectCount++) {
      if (!REDIRECTS.includes(pageRes.status)) break;
      const loc = pageRes.headers.get('location');
      if (!loc) break;
      const prevUrl = currentUrl;
      currentUrl = new URL(loc, currentUrl).href;
      pageRes = await this.request(currentUrl, { headers: { Referer: prevUrl } });
    }

    return await pageRes.text();
  }

  async searchDebtsByPinfl(pinfl: string, debtPageHtml: string): Promise<Step10Result> {
    let currentHtml = debtPageHtml;
    let lastBaseUrl = '';
    let lastCleanAjaxUrl = '';
    let lastFormId = 'id9';
    let lastButtonId = 'ida';

    for (let attempt = 1; attempt <= CAPTCHA_ATTEMPTS; attempt++) {
      const baseMatch = currentHtml.match(/Wicket\.Ajax\.baseUrl="([^"]*)";/);
      let baseUrl = baseMatch ? baseMatch[1]! : lastBaseUrl;
      if (baseMatch) lastBaseUrl = baseUrl;

      // Exact PINFL tab container check (div id="tab_pinfl")
      const tabPinflBlockMatch = currentHtml.match(/<div[^>]*id="tab_pinfl"[\s\S]*?<form[^>]*>[\s\S]*?<\/form>/i);
      const tabHtml = tabPinflBlockMatch ? tabPinflBlockMatch[0] : currentHtml;
      const parsedFormId = (tabHtml.match(/<form[^>]*id="([^"]+)"/i) || [])[1];
      const parsedButtonId = (tabHtml.match(/<button[^>]*id="([^"]+)"/i) || [])[1];
      const formId = parsedFormId || lastFormId;
      const buttonId = parsedButtonId || lastButtonId;
      if (parsedFormId) lastFormId = parsedFormId;
      if (parsedButtonId) lastButtonId = parsedButtonId;

      let ajaxUrl: string | null = null;
      const allMatches = Array.from(currentHtml.matchAll(/Wicket\.Ajax\.ajax\(\{"u":"([^"]+)".*?"c":"([^"]+)"/g));
      const btnMatch = allMatches.find(m => m[2] === buttonId);
      if (btnMatch) ajaxUrl = btnMatch[1]!;
      else {
        const formHandlerMatch = allMatches.find(m => m[2] === formId);
        if (formHandlerMatch) ajaxUrl = formHandlerMatch[1]!;
        else {
          const fallbackMatch = currentHtml.match(new RegExp(`Wicket\\.Ajax\\.ajax\\(\\{"u":"([^"]+)",[^}]*?"c":"${buttonId}"`));
          if (fallbackMatch) ajaxUrl = fallbackMatch[1]!;
        }
      }
      if (!ajaxUrl) {
        const actionMatch = tabHtml.match(/<form[^>]*action="([^"]*)"/i);
        ajaxUrl = actionMatch ? actionMatch[1]! : null;
      }
      let cleanAjaxUrl = ajaxUrl ? new URL(ajaxUrl, `${this.baseUrl}/${baseUrl}`).href : lastCleanAjaxUrl;
      if (!cleanAjaxUrl) throw new Error('Wicket PINFL AJAX yoki Form URL topilmadi.');
      lastCleanAjaxUrl = cleanAjaxUrl;

      let currentCaptchaCid = (tabHtml.match(/data-sc-captcha="([^"]+)"/i) || [])[1];
      const secureClient = currentCaptchaCid ? this.getSecureClient() : null;

      let currentCaptchaImg: string | null = null;
      // MIB captchasi uchun aniq teg selektori: alt="Защитный код", data-sc-captcha yoki antiCache URL
      const captchaImgMatch = tabHtml.match(/<img[^>]*alt="Защитный код"[^>]*src="([^"]+)"/i)
        || tabHtml.match(/<img[^>]*src="([^"]*antiCache=[^"]*)"/i)
        || tabHtml.match(/<img[^>]*src="([^"]*captcha[^"]*)"/i);

      if (captchaImgMatch) {
        let src = captchaImgMatch[1]!.replace(/&amp;/g, '&');
        if (src.startsWith('./')) src = src.substring(2);
        if (src.startsWith('http') || src.includes('/') || src.includes('.')) {
          currentCaptchaImg = new URL(src, `${this.baseUrl}/${baseUrl}`).href;
        }
      }

      let secureCode: string | null = null;

      // 1-ustuvorlik: MibSecure (ECDH/AES-256-GCM shifrlangan captcha)
      if (currentCaptchaCid && secureClient) {
        try {
          const imgBuffer = await secureClient.fetchCaptchaImage(currentCaptchaCid);
          if (imgBuffer && imgBuffer.length > 100) {
            secureCode = await this.captchaSolver.solve(imgBuffer);
            saveMibCaptchaAudit(imgBuffer, secureCode || 'unsolved');
            if (secureCode) {
              this.log(`[captcha] OCR nomzod javob hisobladi -> ${secureCode} (MIBga yuborilmoqda...)`);
            } else {
              this.log(`[captcha] OCR matnni o'qiy olmadi (attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);
            }
          }
        } catch (e) {
          this.log(`secure captcha yuklanmadi: ${(e as Error).message}`);
        }
      }

      // 2-ustuvorlik: Oddiy HTTP captcha URL
      if (!secureCode && currentCaptchaImg) {
        try {
          const imgRes = await this.request(currentCaptchaImg, {
            headers: {
              'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
              'Referer': `${this.baseUrl}/${baseUrl}`
            }
          });
          const contentType = imgRes.headers.get('content-type') || '';
          const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
          
          if (imgBuffer.length > 100 && (contentType.includes('image') || !imgBuffer.subarray(0, 50).toString('utf-8').includes('<html'))) {
            secureCode = await this.captchaSolver.solve(imgBuffer);
          }
        } catch (e) { this.log(`captcha yuklanmadi: ${(e as Error).message}`); }
      }

      if (!secureCode) {
        if (attempt % 5 === 0) this.log(`${pinfl} · captcha qiyin (${attempt}/${CAPTCHA_ATTEMPTS})`);
        const captchaLinkId = (tabHtml.match(/<a class="captcha[^"]*" id="([^"]+)"/i) || [])[1] || 'id8';
        const refreshMatch = currentHtml.match(new RegExp(`Wicket\\.Ajax\\.ajax\\(\\{"u":"([^"]+)".*?"c":"${captchaLinkId}"`))
          || currentHtml.match(/Wicket\.Ajax\.ajax\(\{"u":"([^"]+)".*?"c":"id8"/);
        let refreshed = false;
        if (refreshMatch) {
          try {
            const refUrl = new URL(refreshMatch[1]!, `${this.baseUrl}/${baseUrl}`).href;
            const refRes = await this.request(refUrl, { headers: { 'wicket-ajax': 'true', 'wicket-ajax-baseurl': baseUrl, 'x-requested-with': 'XMLHttpRequest', Referer: `${this.baseUrl}/${baseUrl}` } });
            const refXml = await refRes.text();
            const newCidMatch = refXml.match(/data-sc-captcha="([^"]+)"/i);
            if (newCidMatch && newCidMatch[1]) {
              const newCid = newCidMatch[1]!;
              currentHtml = currentHtml.replace(/data-sc-captcha="([^"]+)"/g, `data-sc-captcha="${newCid}"`);
              refreshed = true;
              this.log(`[captcha] OCR null bo'ldi -> Wicket AJAX orqali yangi captcha CID (${newCid}) olindi (attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);
            }
          } catch { /* ignore */ }
        }
        if (!refreshed && attempt < CAPTCHA_ATTEMPTS) {
          try {
            currentHtml = await this.getDebtSearchPage();
            this.log(`[captcha] OCR null bo'ldi -> Wicket sahifasi toza yangilandi (attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);
          } catch (e: any) {
            this.log(`⚠️ Captcha reloadsida xatolik: ${e.message}`);
          }
        }
        await sleep(1000);
        continue;
      }

      // Minimal sinxronlash pauzasi (400ms - 700ms)
      await sleep(Math.floor(Math.random() * 300) + 400);

      const postBody = new URLSearchParams({ [`${formId}_hf_0`]: '', pinfl: pinfl.trim(), secure_code: String(secureCode).trim(), submit_button: '1', [buttonId]: '1' }).toString();
      const shortPath = cleanAjaxUrl.split('/').slice(-2).join('/');
      const t0 = Date.now();
      const postRes = await this.request(cleanAjaxUrl, {
        method: 'POST',
        headers: { 'wicket-ajax': 'true', 'wicket-ajax-baseurl': baseUrl, 'x-requested-with': 'XMLHttpRequest', Referer: `${this.baseUrl}/${baseUrl}` },
        body: postBody,
      });
      const ajaxXml = await postRes.text();
      const elapsedMs = Date.now() - t0;
      const proxyStr = formatProxyForLog(this.proxyUrl);
      const httpHead = `[http] POST …/${shortPath} · ${pinfl} → ${postRes.status} (${ajaxXml.length}B, ${elapsedMs}ms) [${proxyStr}]`;
      const isWafStatus = postRes.status === 401 || postRes.status === 429 || postRes.status === 403;
      const isWafHtml = ajaxXml.includes('<!DOCTYPE') || ajaxXml.includes('<html') || ajaxXml.includes('Access Denied');
      const isSoftRateLimit = /Жуда кўп текширув сўровлари|Juda ko.?p tekshiruv/i.test(ajaxXml);
      if (isWafStatus || isWafHtml || isSoftRateLimit) {
        const ra = postRes.headers.get('retry-after');
        let retryMs: number | undefined;
        if (ra) {
          const sec = Number(ra.trim());
          if (Number.isFinite(sec) && sec > 0) retryMs = (sec + 5) * 1000;
          else {
            const dt = Date.parse(ra);
            if (Number.isFinite(dt) && dt > Date.now()) retryMs = dt - Date.now() + 5000;
          }
        }
        const why = isWafStatus
          ? `HTTP ${postRes.status}${ra ? `, Retry-After: ${ra}` : ''}`
          : isSoftRateLimit
            ? 'Soft Rate-Limit (Жуда кўп сўров)'
            : 'HTML block';
        this.log(`${httpHead} ⚠️ WAF: ${why} · damga olindi`);
        if (this.proxyUrl) proxyManager.reportRateLimit(this.proxyUrl, retryMs);
        // Agar Step-2 da kutilayotgan SMS bo'lsa (sessionLocked=true), IP va JSESSIONID ni BUZMAYMIZ —
        // xatoni run.ts ga otamiz, u avval hamma inflight SMS'ni eski IP+JSESSIONID da tugatib, keyin yangi sessiya ochadi!
        if (this.sessionLocked) {
          throw new Error(`MIB WAF Rate-Limit (${why})`);
        }
        this.rotateProxy();
        // Soft Rate-Limit yoki IP blok bo'lganda eski sessiya (JSESSIONID) ham MIB serverida banlangan bo'ladi.
        // Yangi proxy IP ga o'tilganda toza MIB sessiyasi (yangi JSESSIONID va yangi debt search page) bilan boshlaymiz.
        try {
          this.cookies.clear();
          this.jsessionid = '';
          const fresh = await this.initSession();
          debtPageHtml = await this.getDebtSearchPage(fresh.homeHtml);
          currentHtml = debtPageHtml;
          this.log(`↻ Yangi IP va toza Wicket sessiya bilan qayta urinilmoqda (attempt ${attempt}/${CAPTCHA_ATTEMPTS})...`);
          continue;
        } catch (err: any) {
          this.log(`⚠️ Yangi IP va toza sessiya hosil qilishda xatolik: ${err.message}`);
          throw new Error(`MIB WAF Rate-Limit (${why})`);
        }
      }

      const redirectMatch = ajaxXml.match(/<redirect><!\[CDATA\[([^\]]+)\]\]><\/redirect>/i) || postRes.headers.get('ajax-location');
      const resultPath = (typeof redirectMatch === 'string' ? redirectMatch : redirectMatch?.[1]) || '';
      if (resultPath && !ajaxXml.includes('Access Denied')) {
        this.log(`${httpHead} ✅ qabul qilindi (redirect)`);
        const cleanResultPath = new URL(resultPath, `${this.baseUrl}/${baseUrl}`).href;
        const resultRes = await this.request(cleanResultPath);
        const resultHtml = await resultRes.text();
        const first = this.parseStep10Results(resultHtml, cleanResultPath, pinfl);
        // Natija SAHIFALANGAN (10 ta ijro/sahifa). «Go to next page» havolasi bo'yicha oxirgi sahifagacha yuramiz.
        const seen = new Set((first.cases ?? []).map((c) => c.workNumber));
        const visited = new Set([cleanResultPath]);
        let pageHtml = resultHtml, pageUrl = cleanResultPath;
        for (let pg = 2; pg <= MAX_RESULT_PAGES; pg++) {
          const next = this.nextResultPageUrl(pageHtml, pageUrl);
          if (!next || visited.has(next)) break;
          visited.add(next);
          try {
            let r = await this.request(next, { headers: { Referer: pageUrl } });
            let url = next;
            for (let hop = 0; hop < 5 && REDIRECTS.includes(r.status); hop++) {
              const loc = r.headers.get('location');
              if (!loc) break;
              url = new URL(loc, url).href;
              r = await this.request(url, { headers: { Referer: pageUrl } });
            }
            pageHtml = await r.text();
            pageUrl = url;
          } catch (e) {
            this.log(`${pinfl} · ${pg}-sahifa yuklanmadi: ${(e as Error).message}`);
            break;
          }
          const more = this.parseStep10Results(pageHtml, pageUrl, pinfl).cases ?? [];
          if (!more.length) break;
          for (const c of more) {
            if (!seen.has(c.workNumber)) {
              seen.add(c.workNumber);
              first.cases!.push(c);
            }
          }
        }
        if (visited.size > 1) this.log(`${pinfl} · ${visited.size} sahifa, ${first.cases!.length} ijro`);
        return first;
      }
      if (/қарздорлик[\s\S]{0,40}аниқланмади|qarzdorlik[\s\S]{0,40}aniqlanmadi/i.test(ajaxXml)) {
        this.log(`${httpHead} ✅ qabul qilindi (qarzdorlik yoʻq)`);
        // MIBda qarzdorlik yo'q — toza (runner yozadi)
        return { success: true, pinfl, fio: '', totalDebt: '0', currentDebt: '0', cases: [], step10Url: '' };
      }
      // Qabul qilinmagan javob: bitta qatorda req + res + rad sababi.
      {
        const feedback = (ajaxXml.match(/class="[^"]*(?:feedback|alert|error|invalid|message)[^"]*"[^>]*>([\s\S]{0,400}?)<\/(?:li|span|div|p)>/i) || [])[1] || '';
        const plain = (feedback || ajaxXml)
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<!\[CDATA\[|\]\]>/g, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&[a-z#0-9]+;/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const isReloadOnly = /MibCaptcha\.load\(/.test(plain) && plain.length < 200;
        const why = isReloadOnly ? 'xabar yoʻq — mib.uz captchani qayta yukladi' : (plain.slice(0, 160) || '(matn yoʻq)');
        this.log(`${httpHead} ✗ ${why}`);
      }
      // Captcha rad etilganda MIB AJAX ichida javob tariqasida yangi Wicket component XML beradi.
      // Dastlab AJAX XML ichidagi yangi Wicket komponent HTML va data-sc-captcha CID larni olamiz.
      if (attempt < CAPTCHA_ATTEMPTS) {
        let refreshedFromXml = false;
        const xmlBaseMatch = ajaxXml.match(/Wicket\.Ajax\.baseUrl="([^"]*)";/);
        if (xmlBaseMatch && xmlBaseMatch[1]) lastBaseUrl = xmlBaseMatch[1]!;

        const newCidFromXml = (ajaxXml.match(/data-sc-captcha="([^"]+)"/i) || [])[1];
        const cdataList = Array.from(ajaxXml.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/gi)).map(m => m[1]!);
        for (const innerCdata of cdataList) {
          if (innerCdata.includes('data-sc-captcha') || innerCdata.includes('pinfl') || innerCdata.includes('form') || innerCdata.includes('button')) {
            currentHtml = innerCdata;
            refreshedFromXml = true;
            break;
          }
        }
        if (!refreshedFromXml && newCidFromXml) {
          currentHtml = currentHtml.replace(/data-sc-captcha="([^"]+)"/g, `data-sc-captcha="${newCidFromXml}"`);
        }
        if (!refreshedFromXml) {
          try {
            const fresh = await this.initSession();
            debtPageHtml = await this.getDebtSearchPage(fresh.homeHtml);
            currentHtml = debtPageHtml;
            this.log(`[captcha] Captcha rad etildi -> MIB sessiyasi va forma toza yangilandi (attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);
          } catch (e: any) {
            this.log(`⚠️ Qidiruv sahifasini toza yangilashda xatolik: ${e.message}`);
          }
        }
      }
      await sleep(250);
    }
    this.log(`${pinfl} ✗ captcha ${CAPTCHA_ATTEMPTS} urinishda yechilmadi`);
    return { success: false, message: `Captcha ${CAPTCHA_ATTEMPTS} marta urinishda ham yechilmadi` };
  }

  /** Qidiruv natijasidagi «Go to next page» manzili (oxirgi sahifada — null). */
  nextResultPageUrl(html: string, currentUrl: string): string | null {
    const li = html.match(/<li[^>]*title="Go to next page"[^>]*>/i)?.[0];
    if (!li) return null;
    const href = decodeEntities(li).match(/location\.href\s*=\s*['"]([^'"]+)['"]/i)?.[1];
    return href ? new URL(href, currentUrl).href : null;
  }

  parseStep10Results(html: string, resultPath: string, pinfl: string): Step10Result {
    const totalDebt = (html.match(/Умумий қарздорлик:\s*<\/label>\s*<label[^>]*>([^<]+)<\/label>/i) || [])[1] || '0';
    const currentDebt = (html.match(/Жорий қарздорлик:\s*<\/label>\s*<label[^>]*>([^<]+)<\/label>/i) || [])[1] || '0';
    const fio = (html.match(/ФИО\s*<\/span>\s*<label[^>]*>([^<]+)<\/label>/i) || [])[1] || '';
    const workNumbers: string[] = [];
    const generalWnRegex = /<span>\s*Ижро иши рақами\s*<\/span>\s*<label[^>]*>(\d+)<\/label>/gi;
    let match: RegExpExecArray | null;
    while ((match = generalWnRegex.exec(html)) !== null) {
      if (!workNumbers.includes(match[1]!)) workNumbers.push(match[1]!);
    }
    const linkMatches = html.match(/<a\s+href="([^"]+)"\s+class="to-monitoring"/gi) || [];
    const monitoringLinks = linkMatches.map((l) => {
      const hrefMatch = l.match(/href="([^"]+)"/i);
      return hrefMatch ? hrefMatch[1]!.replace(/^\.\.\//, '') : '';
    });
    // «Ундирувчи» (undiruvchi/kreditor) — SMS'дан OLDIN, qidiruv natijasida ko'rinadi (MASKA bilan,
    // masalan «"B***HT FU***RE FI***NG…"»). Buni ish tartibida yig'amiz: shu bilan bizning firma
    // ishlarini boshqa kreditorlar (bank / «Давлат»)дan ajratib, faqat bizникиni SMS bilan tortamiz.
    const creditors: string[] = [];
    const credRegex = /Ундирувчи\s*<\/span>\s*<label[^>]*>([^<]*)<\/label>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = credRegex.exec(html)) !== null) creditors.push(cm[1]!.replace(/&quot;/g, '"').trim());
    // Faqat sanoq mos kelsa biriktiramiz (aks holda noto'g'ri juftlashmasin — null → ehtiyot uchun tortiladi).
    const cred = creditors.length === workNumbers.length ? creditors : [];
    const cases: Step10Case[] = workNumbers.map((wn, i) => ({ workNumber: wn, monitoringUrl: monitoringLinks[i] || monitoringLinks[0] || null, creditor: cred[i] ?? null }));
    return { success: true, pinfl, fio: decodeEntities(fio).trim(), totalDebt: totalDebt.trim(), currentDebt: currentDebt.trim(), cases, step10Url: resultPath };
  }

  async prepareAndRequestSms(
    monitoringUrl: string,
    pinfl: string,
    workNumber: string,
    phone: string,
    acquireSlot?: () => Promise<{ phone: string; onFailed: () => void }>,
  ): Promise<{ success: boolean; step16Url: string; verifyFormAction: string }> {
    let res = await this.request(monitoringUrl);
    let html = await res.text();
    let redirs = 0;
    while (REDIRECTS.includes(res.status) && redirs++ < 5) {
      const loc = res.headers.get('location');
      if (!loc) break;
      const nextUrl = new URL(loc, res.url || `${this.baseUrl}/`).href;
      res = await this.request(nextUrl);
      html = await res.text();
    }
    const baseMatch = html.match(/Wicket\.Ajax\.baseUrl="([^"]*)";/);
    let baseUrl = baseMatch ? baseMatch[1]! : '';
    const formatPhone = (raw: string) => {
      const digits = raw.replace(/\D/g, '');
      const cleanDigits = digits.startsWith('998') ? digits.substring(3) : digits;
      return `(${cleanDigits.substring(0, 2)}) ${cleanDigits.substring(2, 5)} ${cleanDigits.substring(5, 7)} ${cleanDigits.substring(7, 9)}`;
    };
    const formMatch = html.match(/<form[^>]*id="pinfl_form"[\s\S]*?<\/form>/i);
    const formHtml = formMatch ? formMatch[0] : html;
    const formActionMatch = formHtml.match(/<form[^>]*action="([^"]*)"/i);
    const rawAction = formActionMatch ? formActionMatch[1]! : '';
    let formActionUrl = new URL(rawAction, `${this.baseUrl}/${baseUrl}`).href;

    let currentCaptchaCid = (formHtml.match(/data-sc-captcha="([^"]+)"/i) || [])[1];
    const secureClient = currentCaptchaCid ? this.getSecureClient() : null;

    let currentCaptchaImg: string | null = null;
    const captchaMatch = formHtml.match(/<img[^>]*alt="Защитный код"[^>]*src="([^"]+)"/i)
      || formHtml.match(/<img[^>]*src="([^"]*antiCache=[^"]*)"/i)
      || formHtml.match(/<img[^>]*src="([^"]*captcha[^"]*)"/i);
    if (captchaMatch) currentCaptchaImg = new URL(captchaMatch[1]!.replace(/&amp;/g, '&'), `${this.baseUrl}/${baseUrl}`).href;

    for (let attempt = 1; attempt <= CAPTCHA_ATTEMPTS; attempt++) {
      let secureCode: string | null = null;

      // 1-ustuvorlik: MibSecure (ECDH/AES-256-GCM shifrlangan captcha)
      if (currentCaptchaCid && secureClient) {
        try {
          const imgBuffer = await secureClient.fetchCaptchaImage(currentCaptchaCid);
          if (imgBuffer && imgBuffer.length > 100) {
            secureCode = await this.captchaSolver.solve(imgBuffer);
          }
        } catch (e) {
          this.log(`monitoring secure captcha yuklanmadi: ${(e as Error).message}`);
        }
      }

      // 2-ustuvorlik: Oddiy HTTP captcha URL
      if (!secureCode && currentCaptchaImg) {
        try {
          const imgRes = await this.request(currentCaptchaImg);
          const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
          secureCode = await this.captchaSolver.solve(imgBuffer);
        } catch (e) { this.log(`${pinfl} · ${workNumber} ✗ captcha: ${(e as Error).message}`); }
      }

      if (secureCode) {
        this.log(`[captcha] 2-bosqich (Monitoring SMS) OCR nomzod javob hisobladi -> ${secureCode} (MIBga yuborilmoqda...)`);
      }
      if (!secureCode) {
        if (attempt % 5 === 0) this.log(`${pinfl} · ${workNumber} · captcha qiyin (${attempt}/${CAPTCHA_ATTEMPTS})`);
        const linkId = (formHtml.match(/<a class="captcha[^"]*" id="([^"]+)"/i) || [])[1] || 'id1d';
        const refreshMatch = html.match(new RegExp(`Wicket\\.Ajax\\.ajax\\(\\{"u":"([^"]+)".*?"c":"${linkId}"`));
        let refreshed = false;
        if (refreshMatch) {
          try {
            const refUrl = new URL(refreshMatch[1]!, `${this.baseUrl}/${baseUrl}`).href;
            const refRes = await this.request(refUrl, { headers: { 'wicket-ajax': 'true', 'wicket-ajax-baseurl': baseUrl, 'x-requested-with': 'XMLHttpRequest', Referer: `${this.baseUrl}/${baseUrl}` } });
            const refXml = await refRes.text();
            const newCidMatch = refXml.match(/data-sc-captcha="([^"]+)"/i);
            if (newCidMatch && newCidMatch[1]) {
              currentCaptchaCid = newCidMatch[1]!;
              html = html.replace(/data-sc-captcha="([^"]+)"/g, `data-sc-captcha="${currentCaptchaCid}"`);
              refreshed = true;
              this.log(`[captcha] Monitoring SMS captcha OCR null bo'ldi -> Wicket AJAX orqali yangi CID (${currentCaptchaCid}) olindi (attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);
            }
            const newImg = refXml.match(/src="([^"]*antiCache=[^"]*)"/i) || refXml.match(/<img[^>]*src="([^"]+)"/i);
            if (newImg) currentCaptchaImg = new URL(newImg[1]!.replace(/&amp;/g, '&'), `${this.baseUrl}/${baseUrl}`).href;
          } catch { /* ignore */ }
        }
        if (!refreshed && attempt < CAPTCHA_ATTEMPTS) {
          try {
            const freshRes = await this.request(monitoringUrl);
            html = await freshRes.text();
            const freshFormMatch = html.match(/<form[^>]*id="pinfl_form"[\s\S]*?<\/form>/i);
            const freshFormHtml = freshFormMatch ? freshFormMatch[0] : html;
            currentCaptchaCid = (freshFormHtml.match(/data-sc-captcha="([^"]+)"/i) || [])[1];
            this.log(`[captcha] Monitoring SMS captcha OCR null bo'ldi -> monitoring sahifasi toza yangilandi`);
          } catch (e: any) {
            this.log(`⚠️ Monitoring captchasi yangilanishida xatolik: ${e.message}`);
          }
        }
        await sleep(1000);
        continue;
      }
      // Captcha allaqachon yechilgan! Endi bo'sh SIM slotini olib, kutishsiz DARHOL POST yuboramiz.
      const slot = acquireSlot ? await acquireSlot() : { phone, onFailed: () => {} };
      const formattedPhone = formatPhone(slot.phone);

      let postRes: Response;
      try {
        const postBody = new URLSearchParams({ submit_button: 'x', pinfl: pinfl.trim(), work_number: workNumber.trim(), phone: formattedPhone, secure_code: String(secureCode).trim() }).toString();
        postRes = await this.request(formActionUrl, {
          method: 'POST',
          headers: { Origin: this.baseUrl, 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${this.baseUrl}/${baseUrl}` },
          body: postBody,
        });
      } catch (e) {
        slot.onFailed();
        throw e;
      }
      const location = postRes.headers.get('location');
      if (location || [301, 302, 303].includes(postRes.status)) {
        const step16Url = new URL(location || '', formActionUrl).href;
        let step16Html = '';
        try {
          const step16Res = await this.request(step16Url);
          step16Html = await step16Res.text();
        } catch (e) {
          slot.onFailed();
          throw e;
        }
        const verifyFormMatch = step16Html.match(/<form[^>]*id="verify_form"[^>]*action="([^"]*)"/i)
          || step16Html.match(/<form[^>]*action="([^"]*)"[^>]*id="verify_form"/i);
        const feedback = [...step16Html.matchAll(/feedbackPanel(?:ERROR|WARNING|INFO)?[^>]*>\s*<span[^>]*>([^<]{3,300})</gi)]
          .map((m) => m[1]!.replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (!verifyFormMatch) {
          slot.onFailed();
          const why = feedback.join(' | ').slice(0, 160);
          if (/Текширув коди/i.test(why)) throw new MibSmsNotRequested('captcha', why);
          const txt = step16Html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          throw new MibSmsNotRequested('other', why || txt.slice(0, 160));
        }
        this.log(`[http] 2-bosqich (Monitoring SMS) qabul qilindi ✅ (${pinfl} · ${workNumber})`);
        if (feedback.length) this.log(`${pinfl} · ${workNumber} · mib.uz: «${feedback.join(' | ').slice(0, 160)}»`);
        const rawVerifyAction = verifyFormMatch ? verifyFormMatch[1]! : '';
        const verifyFormAction = new URL(rawVerifyAction, step16Url).href;
        return { success: true, step16Url, verifyFormAction };
      }
      slot.onFailed();
      const errHtml = await postRes.text();
      this.log(`[captcha] 2-bosqich (Monitoring SMS) captcha javobi (${secureCode}) MIB tomonidan rad etildi ✗ (Attempt ${attempt}/${CAPTCHA_ATTEMPTS})`);

      // MIB 2-bosqich monitoring formasi rad etilganda sahifa component tree eskiradi.
      // Rad etilgandan keyin monitoring URL ni qayta yuklab, toza captcha CID va action URL o'rnatamiz
      if (attempt < CAPTCHA_ATTEMPTS) {
        try {
          const freshRes = await this.request(monitoringUrl);
          html = await freshRes.text();
          const newBaseMatch = html.match(/Wicket\.Ajax\.baseUrl="([^"]*)";/);
          if (newBaseMatch && newBaseMatch[1]) baseUrl = newBaseMatch[1]!;
          const freshFormMatch = html.match(/<form[^>]*id="pinfl_form"[\s\S]*?<\/form>/i);
          const freshFormHtml = freshFormMatch ? freshFormMatch[0] : html;
          const freshActionMatch = freshFormHtml.match(/<form[^>]*action="([^"]*)"/i);
          if (freshActionMatch && freshActionMatch[1]) formActionUrl = new URL(freshActionMatch[1]!, `${this.baseUrl}/${baseUrl}`).href;
          currentCaptchaCid = (freshFormHtml.match(/data-sc-captcha="([^"]+)"/i) || [])[1];
          const freshCaptchaMatch = freshFormHtml.match(/<img[^>]*alt="Защитный код"[^>]*src="([^"]+)"/i)
            || freshFormHtml.match(/<img[^>]*src="([^"]*antiCache=[^"]*)"/i)
            || freshFormHtml.match(/<img[^>]*src="([^"]*captcha[^"]*)"/i);
          if (freshCaptchaMatch) currentCaptchaImg = new URL(freshCaptchaMatch[1]!.replace(/&amp;/g, '&'), `${this.baseUrl}/${baseUrl}`).href;
        } catch (e: any) {
          this.log(`⚠️ Monitoring sahifasini yangilashda xatolik: ${e.message}`);
        }
      }
      await sleep(1000);
    }
    throw new MibSmsNotRequested('captcha', `Monitoring captcha ${CAPTCHA_ATTEMPTS} marta urinishda ham yechilmadi.`);
  }

  async submitSmsCode(verifyFormAction: string, verifyCode: string): Promise<string> {
    const postBody = new URLSearchParams({ submit_button: 'x', verify_code: String(verifyCode).trim() }).toString();
    const res = await this.request(verifyFormAction, {
      method: 'POST',
      headers: { Origin: this.baseUrl, 'Content-Type': 'application/x-www-form-urlencoded', Referer: verifyFormAction },
      body: postBody,
    });
    const location = res.headers.get('location');
    if (!location) {
      await res.text().catch(() => '');
      throw new Error(`SMS kod noto'g'ri yoki tasdiqlanmadi. Status: ${res.status}`);
    }
    await res.text().catch(() => '');
    return new URL(location, verifyFormAction).href;
  }

  async fetchExecutionDetails(step19Url: string): Promise<Step19Details> {
    let res = await this.request(step19Url);
    let html = await res.text();
    let redirs = 0;
    while (REDIRECTS.includes(res.status) && redirs++ < 5) {
      const loc = res.headers.get('location');
      if (!loc) break;
      const nextUrl = new URL(loc, res.url || step19Url).href;
      res = await this.request(nextUrl);
      html = await res.text();
    }
    this.lastDetailHtml = html;
    return this.parseStep19Details(html);
  }

  parseStep19Details(html: string): Step19Details {
    // Sahifa «mebeli»: yuqoridagi YANGILIK-banner («…МИБ орқали…млн…ундирилди») va pastdagi footer-SLOGAN
    // («Рақамлаштириш … коррупция … муҳим омилдир !»). Maydon (ijrочи/бўлим/суд) BO'SH bo'lса, regex
    // `[\s\S]*?` bilan sahifа bo'ylab sirg'алиб shu banner/sloganни ushlab olardi → 567 ishда ijrochi
    // «yangilik», hudud/sud «slogan» bo'lib yozilgan edi (2026-09-17 audit). Bularni RAD etamiz — natijada
    // maydon bo'sh (null) qaytadi (ours ishда bu completeCase'да «Nomaʼlum» → novalid → qayta urinadi).
    const isFurniture = (v: string): boolean =>
      /Рақамлаштириш|коррупци|муҳим омилдир|шаффофлик|МИБ орқали|ундирилди|қарздорлиги/i.test(v) || /!\s*$/.test(v);
    const clean19 = (v: string): string => decodeEntities(v.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const extractField = (pattern: string): string | null => {
      const m1 = html.match(new RegExp(`<div class="exec-item[^"]*"[\\s\\S]*?<p>[\\s\\S]*?${pattern}[\\s\\S]*?<\\/p>\\s*<label[^>]*>([^<]+)<\\/label>`, 'i'));
      if (m1 && m1[1] && m1[1].trim()) { const c = clean19(m1[1]); if (c && !isFurniture(c)) return c; }
      const m2 = html.match(new RegExp(`(?:<p[^>]*>|<span>|<th>|<td>)[\\s\\S]*?${pattern}[\\s\\S]*?(?:<\\/p>|<\\/span>|<\\/th>|<\\/td>)\\s*<(?:label|td|strong|b|span)[^>]*>([^<]+)<\\/`, 'i'));
      if (m2 && m2[1] && m2[1].trim()) { const c = clean19(m2[1]); if (c && !isFurniture(c)) return c; }
      return null;
    };
    // «simple-list» qatori: <li><span>Yorliq</span><strong>qiymat</strong></li>. QAT'IY — bitta <li> ichida.
    // Ilgari `[\s\S]*?` sahifa bo'ylab sirg'alardi: yangiliklar bannerida «жарима» so'zi bo'lsa, undan keyingi
    // BIRINCHI <strong> (ya'ni «Асосий қарздорлик» qiymati) olinib, «Jarima» ustuniga asosiy qarz yozilardi.
    const extractSimpleList = (pattern: string): string | null => {
      const match = html.match(new RegExp(`<li>\\s*<span>\\s*${pattern}\\s*<\\/span>\\s*<strong>([^<]+)<\\/strong>`, 'i'));
      return match && match[1] ? match[1].replace(/\s+/g, ' ').trim() : null;
    };
    const unmaskedNameMatch = html.match(/Тўловчининг номи[^\n<]*<\/td>\s*<td[^>]*>([^<]+)<\/td>/i) || html.match(/Тўловчининг номи[^\n<]*\n\s*([^<\n]+)/i);
    let personFullName = unmaskedNameMatch ? clean19(unmaskedNameMatch[1]!) : null;
    if (!personFullName || personFullName.includes('***')) {
      const debtorField = extractField('Қарздор');
      if (debtorField && !debtorField.includes('***')) personFullName = debtorField;
      else if (!personFullName) personFullName = debtorField;
    }
    // Ism maydoni ham bo'sh bo'lса, yuqoridagi regex sahifа banner/sloganini olishi mumkin edi — rad etamiz.
    if (personFullName && isFurniture(personFullName)) personFullName = null;
    // To'lov kvitansiyasi yo'q sahifada «Қарздор» qolipi «Қарздорлик…» yorlig'iga tushib, SUMMAni ism deb
    // qaytarardi («21 630.00» — 825 ish, 2026-11-23). Harfsiz qiymat ism emas; maskalangani o'z holicha qoladi.
    if (personFullName && !personFullName.includes('***') && !isPersonName(personFullName)) personFullName = null;
    const creditorName = extractField('Ундирувчи');
    const formatPhone = (raw: string | null): string => {
      if (!raw) return 'Nomaʼlum';
      let digits = raw.replace(/\D/g, '');
      if (!digits) return raw.trim();
      while (digits.startsWith('998998')) digits = digits.substring(3);
      if (digits.startsWith('998') && digits.length === 12) digits = digits.substring(3);
      if (digits.length === 9) return `+998 (${digits.substring(0, 2)}) ${digits.substring(2, 5)}-${digits.substring(5, 7)}-${digits.substring(7, 9)}`;
      if (digits.length > 9) { const l = digits.slice(-9); return `+998 (${l.substring(0, 2)}) ${l.substring(2, 5)}-${l.substring(5, 7)}-${l.substring(7, 9)}`; }
      return raw.trim();
    };
    const executorName = extractField('Давлат ижрочиси');
    const executorPhone = formatPhone(extractField('Ижрочи телефони'));
    const department = extractField('Бўлим') || (html.match(/ПАТТА\/КВИТАНЦИЯ[\s\S]*?<td colspan="7">([^<]+)<\/td>/i) || [])[1] || null;
    const courtOrgan = extractField('Ким томондан ижрога юборилган') || extractField('Суд');
    const courtDocType = extractField('Ижро варақа тури') || 'Ijro varaqasi';
    const courtDocNumber = extractField('И[\\/ҳ\\s]*рақами');
    const courtDocDate = extractField('И[\\/ҳ\\s]*санаси');
    const courtEffectiveDate = extractField('Қонуний кучга кирган сана');
    const caseSubject = extractField('И[\\/ҳ\\s]*мазмуни') || (html.match(/Тўлов мақсади[^\n<]*<\/td>\s*<td[^>]*>([^<]+)<\/td>/i) || [])[1] || 'Qarzdorlik';
    const mibReceivedDate = extractField('МИБ га келиб тушган сана') || extractField('келиб тушган сана');
    const mibInitiatedDate = extractField('қўзғатиш санаси') || extractField('Ижро иши юритувни қўзғатиш санаси');
    const totalAmount = (html.match(/И\/Ҳ кўрсатилган сумма\s*<\/p>\s*<label>([^<]+)<\/label>/i) || [])[1]?.trim() || extractSimpleList('Асосий қарздорлик') || '0.00';
    const mainDebt = extractSimpleList('Асосий қарздорлик') || totalAmount || '0.00';
    const executionFee = extractSimpleList('Ижро йиғими') || '0.00';
    const fine = extractSimpleList('Жарима') || '0.00';
    const remainingDebt = (html.match(/Қарздорлик қолдиғи\s*<\/p>\s*<label>([^<]+)<\/label>/i) || [])[1]?.trim() || mainDebt || '0.00';
    const bankName = (html.match(/Банк номи[^\n<]*<\/td>\s*<td[^>]*>([^<]+)<\/td>/i) || [])[1] || (html.match(/Банк номи[^\n<]*\n\s*([^<\n]+)/i) || [])[1] || null;
    const mfo = (html.match(/БММ рақами \/ МФО[\s\S]*?(\d{5})/i) || [])[1] || (html.match(/МФО\s*(\d{5})/i) || [])[1] || null;
    const accountNumber = (html.match(/ҳ\/р[^\n<]*\n\s*(\d{20})/i) || [])[1] || (html.match(/(\d{20})/i) || [])[1] || null;
    // «Ижро ҳаракатлари» jadvali: <tr><td>qaror</td><td>sana</td></tr>. Ilgari faqat «\d+-Модда» qatorlari
    // olinardi — raqamsiz («Ижро йигимини ундириш тугрисида») va chiziqchasiz («21 Модда (…)») qarorlar
    // tushib qolardi (2026-11-25). Endi jadvaldagi HAR qator olinadi; sana bo'sh bo'lishi mumkin.
    const decisions: { article: string; date: string }[] = [];
    const table = html.match(/Чиқарилган\s+қарорлар[\s\S]*?<\/table>/i)?.[0] ?? '';
    for (const tr of table.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? []) {
      const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => decodeEntities(m[1]!.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim());
      if (!tds.length || !tds[0]) continue;
      const date = tds.slice(1).find((t) => /^\d{2}\.\d{2}\.\d{4}/.test(t)) ?? '';
      decisions.push({ article: tds[0], date });
    }
    if (decisions.length === 0) {
      // Eski/boshqa ko'rinish: «23-Модда (…)<br/>23.11.2026».
      let dMatch: RegExpExecArray | null;
      const decRegex2 = /(\d+\s*-?\s*[Мм]одда[^\n<]+)\s*<br\s*\/?>\s*([\d.]+)/g;
      while ((dMatch = decRegex2.exec(html)) !== null) decisions.push({ article: dMatch[1]!.trim(), date: dMatch[2]!.trim() });
    }
    return {
      success: true,
      personFullName: personFullName || 'Nomaʼlum',
      creditor: creditorName ? creditorName.replace(/&quot;/g, '"').trim() : 'Nomaʼlum',
      executor: { name: executorName || 'Nomaʼlum', phone: executorPhone || 'Nomaʼlum', department: department || 'Nomaʼlum' },
      court: { organ: courtOrgan || 'Nomaʼlum', docType: courtDocType || 'Ijro varaqasi', docNumber: courtDocNumber || 'Nomaʼlum', docDate: courtDocDate || 'Nomaʼlum', effectiveDate: courtEffectiveDate || 'Nomaʼlum', subject: caseSubject || 'Qarzdorlik' },
      mibDates: { receivedDate: mibReceivedDate || 'Nomaʼlum', initiatedDate: mibInitiatedDate || 'Nomaʼlum' },
      financials: {
        totalAmount: totalAmount ? totalAmount.replace(/\s+/g, ' ').trim() : '0.00',
        mainDebt: mainDebt ? mainDebt.replace(/\s+/g, ' ').trim() : '0.00',
        executionFee: executionFee ? executionFee.replace(/\s+/g, ' ').trim() : '0.00',
        fine: fine ? fine.replace(/\s+/g, ' ').trim() : '0.00',
        remainingDebt: remainingDebt ? remainingDebt.replace(/\s+/g, ' ').trim() : '0.00',
      },
      bankReceipt: { bankName: bankName ? bankName.replace(/&quot;/g, '"').trim() : 'Nomaʼlum', mfo: mfo || 'Nomaʼlum', accountNumber: accountNumber || 'Nomaʼlum' },
      decisions,
    };
  }
}
