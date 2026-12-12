import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireAccess } from '@/lib/auth';
import { requeueFailedClients, requeueMissingDetail } from '@/lib/mib/run';
import { getMibConfig } from '@/lib/mib/config';
import { getT } from '@/lib/i18n/server';

export const runtime = 'nodejs';
export const maxDuration = 300;

// POST — GO: start (or resume) the durable automator for this report. Runs INLINE in the web process
// (long-lived loop), so it doesn't block the shared doc worker. Idempotent-ish: refuses if already
// running. It processes only PENDING clients, so pressing GO again after a restart resumes cleanly.
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  await requireAccess('mib-report');
  const t = getT();
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: t('id noto‘g‘ri') }, { status: 400 });
  const report = await prisma.mibReport.findUnique({ where: { id }, select: { autoRun: true, total: true } });
  if (!report) return NextResponse.json({ error: t('Hisobot topilmadi') }, { status: 404 });
  // Single-runner: MIB hisobotini faqat docsystem_worker ishlatadi.
  // autoRun allaqachon true bo'lsa, worker uni ishlatyapti yoki 5 soniyada boshlaydi.
  if (report.autoRun) return NextResponse.json({ error: t('Allaqachon ishlayapti') }, { status: 409 });

  // «Xatolarni davom ettirish»: body { retryFailed: true } → FAILED mijozlar qayta navbatga.
  const body = await req.json().catch(() => ({}));
  const requeued = body?.retryFailed ? await requeueFailedClients(id) : 0;
  // GO — bizniki ishi detalsiz qolgan mijozlar ham qayta navbatga (tugagan hisobotda ham: navbat bo'sh
  // bo'lsa-da shular tortiladi). Chuqur detal o'chiq yoki SIM yo'q bo'lsa foydasiz — tegilmaydi.
  const cfg0 = await getMibConfig();
  const redo = cfg0.deepDetail && cfg0.phone ? await requeueMissingDetail(id).catch(() => 0) : 0;

  // Recover any client stuck RUNNING (killed/duplicate loop) so it re-enters the queue.
  await prisma.mibClient.updateMany({ where: { reportId: id, status: 'RUNNING' }, data: { status: 'PENDING' } });
  const pending = await prisma.mibClient.count({ where: { reportId: id, status: 'PENDING' } });
  if (pending === 0) return NextResponse.json({ error: t('Tekshiriladigan (PENDING) mijoz yo‘q') }, { status: 422 });

  const cfg = await getMibConfig();
  // Faqat DB'da autoRun=true qilamiz — docsystem_worker 5 soniya ichida o'zi ishga tushiradi.
  await prisma.mibReport.update({ where: { id }, data: { autoRun: true, runJobId: null } });

  return NextResponse.json({ queued: true, pending, requeued, redo, phoneConfigured: !!cfg.phone, intervalSec: cfg.intervalSec });
}
