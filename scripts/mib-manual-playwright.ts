import { chromium } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';

/**
 * MIB yarim-avtomatik (Semi-Automated) qidiruv skripti.
 * 
 * Ishlash tartibi:
 * 1. Playwright brauzerni ochadi (headful rejimda).
 * 2. Sahifa va PINFL avtomatik to'ldiriladi.
 * 3. Captcha paydo bo'lganda terminalda xabar chiqariladi va brauzer operator kiritishini kutadi.
 * 4. Operator brauzerda captchani kiritib "Qidirish" tugmasini bosadi.
 * 5. Playwright natijalar sahifasi yuklangach, ma'lumotlarni o'qiydi va JSON/baza uchun saqlaydi.
 */

async function runManualMibSearch(pinflList: string[]) {
  console.log('🚀 Playwright brauzeri ishga tushirilmoqda (Headful)...');
  
  const browser = await chromium.launch({
    headless: false, // Operator ko'rishi uchun brauzer ochiq holda ishlaydi
    slowMo: 100,
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });

  const page = await context.newPage();

  const results: any[] = [];

  for (const pinfl of pinflList) {
    console.log(`\n========================================`);
    console.log(`🔍 PINFL tekshirilmoqda: ${pinfl}`);
    console.log(`========================================`);

    try {
      // 1. MIB qidiruv sahifasiga o'tish
      await page.goto('https://mib.uz/services/blacklist', { waitUntil: 'domcontentloaded', timeout: 30000 });

      // Sahifada JS va dinamik captchalar to'liq yuklanishi uchun 2.5 soniya kutamiz
      await page.waitForTimeout(2500);

      // Captcha rasmi chizilishini kutish (data-sc-captcha yoki img elementi)
      await page.waitForSelector('img[alt="Защитный код"], img[data-sc-captcha], img[src*="antiCache"], img[src*="captcha"]', {
        state: 'attached',
        timeout: 10000
      }).catch(() => {
        console.log('⚠️ Captcha elementi 10 soniyada paydo bo\'lmadi, davom etilmoqda...');
      });
      if (await pinflInput.count() === 0) {
        console.log('⚠️ PINFL kiritish maydoni topilmadi, bosh sahifani tekshiring.');
        continue;
      }

      await pinflInput.fill(pinfl);
      console.log(`✅ PINFL (${pinfl}) avtomatik kiritildi.`);

      // 3. Operator kiritishini kutish (Captcha uchun)
      console.log(`\n⏳ CAPTCHA KUTILMOQDA...`);
      console.log(`👉 Iltimos, brauzer oynasida Captcha javobini kiritib, "Qidirish" (Ижро ишини қидириш) tugmasini bosing.`);

      // Natijalar sahifasi yuklanishini kutamiz (redirect yoki AJAX javobi)
      // Qidiruv tugmasi bosilganda URL o'zgaradi yoki natijalar bloki ko'rinadi
      await page.waitForNavigation({ timeout: 120000 }).catch(() => {
        console.log('ℹ️ Sahifa navigatsiyasi kutilmoqda yoki AJAX natijasi ko\'rinmoqda...');
      });

      // Sahifa yuklangach natijalarni ajratib olish
      await page.waitForTimeout(2000); // Ma'lumotlar to'liq rendering bo'lishi uchun

      const bodyText = await page.innerText('body');

      if (bodyText.includes('aniqlanmadi') || bodyText.includes('анимиланмади')) {
        console.log(`✅ Natija: PINFL ${pinfl} bo'yicha qarzdorlik aniqlanmadi (CLEAN).`);
        results.push({ pinfl, status: 'CLEAN', cases: [] });
      } else {
        // Ijro ishlari jadvalini o'qish
        const cases = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('table tbody tr'));
          return rows.map(r => {
            const cols = Array.from(r.querySelectorAll('td')).map(c => c.innerText.trim());
            return cols;
          }).filter(c => c.length > 0);
        });

        console.log(`📋 Natija: ${cases.length} ta ijro ishi topildi.`);
        results.push({ pinfl, status: 'FOUND', casesCount: cases.length, cases });
      }

    } catch (err: any) {
      console.error(`❌ Xatolik yuz berdi (${pinfl}):`, err.message);
    }
  }

  // 4. Natijalarni saqlash
  const outputPath = path.resolve('data/mib-manual-results.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
  console.log(`\n💾 Barcha natijalar saqlandi: ${outputPath}`);

  console.log('👋 Ish yakunlandi. Brauzer yopilmoqda...');
  await browser.close();
}

// Skriptni ishga tushirish uchun namuna PINFL lar
const samplePinfls = process.argv.slice(2);
if (samplePinfls.length === 0) {
  console.log('ℹ️ Ishlatish: npx ts-node scripts/mib-manual-playwright.ts <PINFL1> <PINFL2>');
  console.log('Namuna PINFL bilan ishga tushirilmoqda...');
  runManualMibSearch(['31401010000016', '50901010000076']);
} else {
  runManualMibSearch(samplePinfls);
}
