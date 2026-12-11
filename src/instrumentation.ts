// Next server ishga tushganda bir marta: tashqi so'rovlarni MAC_TUNNEL kalitiga qarab yo'naltiradi.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installEgress } = await import('./lib/egress');
    installEgress();
  }
}
