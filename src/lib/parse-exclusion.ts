// Parses the exclusion/problem-clients xlsx uploaded alongside the portfolio on import. Its
// pinfls are excluded from Hujjatlar/ariza export only (they still appear in Mijozlar/Portfel).
import Excel from 'exceljs';
import { canonHeader, isPinflHeader, pinflColumnIndex } from './pinfl-header';

export interface ExclusionList {
  /** Every PINFL in the list (union of all PINFL sheets). */
  pinfls: Set<string>;
  /** `${pinfl}|${kreditId}` for rows that carry a credit id («Kredit ID» / ld_id column), or null
   *  when the list has no such column. Lets the import mark only the LISTED firm's loans of a person
   *  instead of every firm they borrowed from (a NOTARIUS list is one sheet per firm). */
  loanKeys: Set<string> | null;
}

/**
 * Opens the (small) exclusion xlsx and returns the Set of pinfl strings found in its PINFL
 * worksheet(s). Detection is script- and case-insensitive (Latin PINFL/PNFL and Cyrillic
 * ПИНФЛ/ПНФЛ, any case, decorated or not — see `pinfl-header.ts`): first a sheet whose NAME reads
 * like PINFL, else EVERY sheet whose header row carries a PINFL column. The matched column is read
 * (not blindly column 1), so a list with leading «№» columns still works.
 */
export async function parseExclusionPinfls(filePath: string): Promise<Set<string>> {
  return (await parseExclusionList(filePath)).pinfls;
}

export async function parseExclusionList(filePath: string): Promise<ExclusionList> {
  const workbook = new Excel.Workbook();
  await workbook.xlsx.readFile(filePath);

  const sheets = pickWorksheets(workbook);
  if (sheets.length === 0) {
    // NEVER silently return an empty set — that would treat "PINFL column not found" as "nobody is
    // excluded", and every do-not-sue client would be sued. Fail loud so the operator rechecks.
    throw new Error('Istisno faylida «PINFL» / «ПНФЛ» ustuni topilmadi — fayl formatini tekshiring');
  }

  const pinfls = new Set<string>();
  const loanKeys = new Set<string>();
  let allRowsHaveLoanId = true;
  for (const { worksheet, col } of sheets) {
    const loanCol = loanIdColumn(worksheet);
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // header
      const str = cellStr(row.getCell(col)).trim();
      if (!str) return;
      pinfls.add(str);
      const ld = loanCol > 0 ? cellStr(row.getCell(loanCol)).trim() : '';
      if (ld) loanKeys.add(`${str}|${ld}`);
      else allRowsHaveLoanId = false;
    });
  }

  // Firm-precise matching only when EVERY row names its credit — a partial column would leave some
  // listed people unmatched, so fall back to plain PINFL matching for the whole list then.
  return { pinfls, loanKeys: allRowsHaveLoanId && loanKeys.size > 0 ? loanKeys : null };
}

/** Read an exceljs cell as text, unwrapping rich-text/formula/hyperlink objects.
 *  Plain String(cell.value) yields "[object Object]" for those, which would drop
 *  a real PINFL from the exclusion set and get an excluded client sued. */
function cellStr(cell: Excel.Cell): string {
  const v = cell.value as any;
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v.richText)) return v.richText.map((r: any) => r.text ?? '').join('');
  if (v.text != null) return String(v.text);     // hyperlink cell
  if (v.result != null) return String(v.result); // formula cell
  return cell.text ?? '';                          // last resort (Date, etc.)
}

function pickWorksheets(workbook: Excel.Workbook): { worksheet: Excel.Worksheet; col: number }[] {
  // 1) A sheet whose NAME reads like PINFL (either script/case) — its list is in column 1.
  const byName = workbook.worksheets.find((ws) => isPinflHeader(ws.name));
  if (byName) {
    const named = columnFromHeader(byName);
    return [{ worksheet: byName, col: named > 0 ? named : 1 }];
  }

  // 2) Fallback: EVERY sheet whose header ROW carries a PINFL column (Latin PINFL/PNFL or Cyrillic
  //    ПИНФЛ/ПНФЛ, any case, decorated or not). A NOTARIUS list comes as one sheet per firm
  //    (BRIGHT, URBAN, …) — taking only the biggest one silently dropped every other firm's
  //    clients (2026-12-04). Header read via cellStr (rich-text/formula aware).
  return workbook.worksheets
    .map((ws) => ({ worksheet: ws, col: columnFromHeader(ws) }))
    .filter((c) => c.col > 0);
}

function headerCells(ws: Excel.Worksheet): string[] {
  const header = ws.getRow(1);
  const cells: string[] = [];
  for (let c = 1; c <= 40; c += 1) cells.push(cellStr(header.getCell(c)));
  return cells;
}

/** 1-based index of the PINFL column in a sheet's header row (exceljs is 1-indexed), or -1. Scans the
 *  first ~40 header cells so a PINFL column past leading «№»/name columns is still found. */
function columnFromHeader(ws: Excel.Worksheet): number {
  const idx = pinflColumnIndex(headerCells(ws)); // 0-based
  return idx < 0 ? -1 : idx + 1; // → 1-based for exceljs
}

/** 1-based index of a credit-id column («Kredit ID», «LD ID», ld_id), or -1. */
function loanIdColumn(ws: Excel.Worksheet): number {
  const idx = headerCells(ws).findIndex((h) => {
    const c = canonHeader(h);
    return c === 'KREDITID' || c === 'LDID' || c === 'KREDITIDSI';
  });
  return idx < 0 ? -1 : idx + 1;
}
