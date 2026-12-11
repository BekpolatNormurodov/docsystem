import { prisma } from './db';

/** Pure core: which of the PINFL-matched loans stay excluded.
 *  A listed credit (pinfl|ldId) found in the portfolio pins its person to that loan's firm
 *  (branchCode); the person's loans at OTHER firms are dropped. A listed PINFL none of whose
 *  credits are in the portfolio keeps the old PINFL-wide behaviour (never silently lose a client). */
export function pickListedLoans(
  loans: { id: number; pinfl: string | null; branchCode: string | null; ldId: string | null }[],
  loanKeys: Set<string>,
): { keepIds: Set<number>; fallbackPinfls: Set<string> } {
  const pairs = new Set<string>();
  const pinnedPinfls = new Set<string>();
  for (const l of loans) {
    if (l.pinfl && l.ldId && loanKeys.has(`${l.pinfl}|${l.ldId.trim()}`)) {
      pairs.add(`${l.pinfl}|${l.branchCode ?? ''}`);
      pinnedPinfls.add(l.pinfl);
    }
  }
  const keepIds = new Set<number>();
  const fallbackPinfls = new Set<string>();
  for (const l of loans) {
    if (!l.pinfl) continue;
    if (!pinnedPinfls.has(l.pinfl)) { keepIds.add(l.id); fallbackPinfls.add(l.pinfl); continue; }
    if (pairs.has(`${l.pinfl}|${l.branchCode ?? ''}`)) keepIds.add(l.id);
  }
  return { keepIds, fallbackPinfls };
}

/** Un-mark `excluded` on a snapshot's loans that belong to a firm the list did not name for that
 *  person. Runs right after the import, before the conveyor sync creates cases. */
export async function narrowExclusionToListedLoans(
  snapshotId: number,
  loanKeys: Set<string>,
): Promise<{ kept: number; unmarked: number; fallbackPinfls: number }> {
  const loans = await prisma.loan.findMany({
    where: { snapshotId, excluded: true },
    select: { id: true, pinfl: true, branchCode: true, ldId: true },
  });
  const { keepIds, fallbackPinfls } = pickListedLoans(loans, loanKeys);
  const drop = loans.filter((l) => !keepIds.has(l.id)).map((l) => l.id);
  for (let i = 0; i < drop.length; i += 1000) {
    await prisma.loan.updateMany({ where: { id: { in: drop.slice(i, i + 1000) } }, data: { excluded: false } });
  }
  return { kept: keepIds.size, unmarked: drop.length, fallbackPinfls: fallbackPinfls.size };
}
