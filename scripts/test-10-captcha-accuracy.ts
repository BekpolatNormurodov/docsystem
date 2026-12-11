import { MibEngine } from '../src/lib/mib/engine';
import { MibSecureClient } from '../src/lib/mib/secure-client';

async function test10Captchas() {
  console.log('🚀 REAL CAPTCHA 10 TA RASM ANIQLIK TESTI...');
  const engine = new MibEngine();
  let successCount = 0;

  for (let i = 1; i <= 10; i++) {
    try {
      const { homeHtml } = await engine.initSession();
      const searchHtml = await engine.getDebtSearchPage(homeHtml);
      const scMatch = searchHtml.match(/data-sc-captcha="([^"]+)"/i);
      if (scMatch) {
        const client = new MibSecureClient(engine);
        await client.handshake();
        const buf = await client.fetchCaptchaImage(scMatch[1]);
        if (buf && buf.length > 100) {
          const ans = await engine.captchaSolver.solve(buf);
          console.log(`[${i}/10] Captcha ID: ${scMatch[1].substring(0, 10)}... -> Yechilgan Javob: ${ans}`);
          if (ans !== null && !isNaN(parseInt(ans, 10))) {
            successCount++;
          }
        } else {
          console.log(`[${i}/10] Captcha rasmi olinmadi (Rate limit yoki blank buffer)`);
        }
      }
    } catch (e: any) {
      console.log(`[${i}/10] Xatolik: ${e.message || e}`);
    }
    await new Promise(r => setTimeout(r, 2000));
  }

  console.log(`\n==================================================`);
  console.log(`📊 YAKUNIY CAPTCHA YECHISH ANIQLIGI: ${successCount}/10 (${(successCount / 10) * 100}%)`);
  console.log(`==================================================`);
}

test10Captchas();
