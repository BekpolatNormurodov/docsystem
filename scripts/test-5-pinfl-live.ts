import { MibEngine } from './src/lib/mib/engine';

const pinfls = [
  '31401920160016',
  '50901010000076',
  '31401010000016',
  '31502930160025',
  '31603940160034'
];

async function runLive5PinflTest() {
  try {
    const engine = new MibEngine();
    console.log('🚀 MIB 5 ta PINFL live testi boshlandi...');
    const { homeHtml } = await engine.initSession();
    console.log('✅ Sessiya ochildi! JSESSIONID:', engine.jsessionid);
    
    for (let i = 0; i < pinfls.length; i++) {
      const pinfl = pinfls[i];
      console.log(`\n[${i + 1}/5] 🔍 PINFL tekshirilmoqda: ${pinfl}`);
      const searchHtml = await engine.getDebtSearchPage(homeHtml);
      const res = await engine.searchDebtsByPinfl(pinfl, searchHtml);
      console.log(`📋 Natija (${pinfl}):`, JSON.stringify(res, null, 2));
      
      if (i < pinfls.length - 1) {
        console.log('⏳ 10 soniya interval kutilmoqda...');
        await new Promise(r => setTimeout(r, 10000));
      }
    }
  } catch (e: any) {
    console.error('Xatolik:', e.message || e);
  }
}

runLive5PinflTest();
