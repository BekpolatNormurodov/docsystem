import { MibEngine } from '../src/lib/mib/engine';

const sample35Pinfls = [
  '51005046290028', '51902005560036', '51609035180042', '51607075930023', '31811995920026',
  '32702986140019', '31401920160016', '50901010000076', '31401010000016', '31502930160025',
  '31603940160034', '31704950160043', '31805960160052', '31906970160061', '32007980160070',
  '32108990160079', '42906776150032', '60406055110026', '51504065350017', '31008922380068',
  '30101910160011', '30202920160022', '30303930160033', '30404940160044', '30505950160055',
  '30606960160066', '30707970160077', '30808980160088', '30909990160099', '31101910160012',
  '31202920160023', '31303930160034', '32209990160080', '32301990160091', '32402990160092'
];

(async () => {
  const startTime = Date.now();
  console.log('🚀 MAC LOKAIDA 35 TA PINFL TURKUM BENCHMARK TESTI BOSHSHLANDI...');
  let successCount = 0;
  let rateLimitCount = 0;
  let captchaFailCount = 0;

  try {
    const engine = new MibEngine();
    (engine as any).log = (msg: string) => console.log('  [LOG]', msg);

    const { homeHtml } = await engine.initSession();
    console.log('✅ MIB Sessiyasi yaratildi. JSESSIONID:', engine.jsessionid);

    for (let i = 0; i < sample35Pinfls.length; i++) {
      const pStart = Date.now();
      const pinfl = sample35Pinfls[i];
      console.log(`\n[ ${i + 1} / 35 ] 🔍 Qidirilmoqda: PINFL ${pinfl}...`);
      try {
        const searchHtml = await engine.getDebtSearchPage(homeHtml);
        const result = await engine.searchDebtsByPinfl(pinfl, searchHtml);
        const duration = ((Date.now() - pStart) / 1000).toFixed(2);

        if (result.success) {
          successCount++;
          console.log(`🎯 [OK ${duration}s] PINFL: ${pinfl} -> Qarzdorlik: ${result.totalDebt || '0'} so'm, Cases: ${result.cases?.length || 0}`);
        } else if (result.retryAfter) {
          rateLimitCount++;
          console.log(`⚠️ [RATE LIMIT ${duration}s] RetryAfter: ${result.retryAfter}s`);
        } else {
          captchaFailCount++;
          console.log(`❌ [XATO ${duration}s] Message: ${result.message}`);
        }
      } catch (e: any) {
        console.log(`💥 [EXCEPTION] PINFL ${pinfl}: ${e.message || e}`);
      }

      // 2.5s staggered delay
      await new Promise(r => setTimeout(r, 2500));
    }
  } catch (err: any) {
    console.error('Fatal err:', err.message || err);
  }

  const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log('\n==================================================');
  console.log('📊 35 TA REAL PINFL MAC BENCHMARK YAKUNIY NATIJASI:');
  console.log(`✅ Muvaffaqiyatli javob olindi: ${successCount}/35 (${((successCount / 35) * 100).toFixed(0)}%)`);
  console.log(`⚠️ Rate Limit holati: ${rateLimitCount}/35`);
  console.log(`❌ Captcha yechilmadi: ${captchaFailCount}/35`);
  console.log(`⏱️ Jami vaqt: ${totalTime}s`);
  console.log('==================================================');
})();
