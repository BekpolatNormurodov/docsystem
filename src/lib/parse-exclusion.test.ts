import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import Excel from 'exceljs';
import { parseExclusionPinfls, parseExclusionList } from './parse-exclusion';
import { pickListedLoans } from './exclusion-narrow';

describe('parseExclusionPinfls', () => {
  let fixturePath: string | null = null;

  afterEach(async () => {
    if (fixturePath) {
      await fs.rm(fixturePath, { force: true });
      fixturePath = null;
    }
  });

  it('reads pinfls from the Pnfl sheet and ignores a decoy sheet', async () => {
    fixturePath = path.join(os.tmpdir(), `exclusion-fixture-${Date.now()}.xlsx`);

    const workbook = new Excel.Workbook();

    const decoy = workbook.addWorksheet('Muamolilar');
    decoy.addRow(['ПНФЛ', 'ФИО', 148.01, 124.05, 163.77, '12405%+16377%', 'ТЕЛ', 'ВИЛОЯТ', 'ТУМАН']);
    decoy.addRow(['99999999999999', 'DECOY PERSON', 1, 2, 3, '', '', '', '']);

    const sheet = workbook.addWorksheet('Pnfl');
    sheet.addRow(['ПНФЛ', 'ФИО', 148.01, 124.05, 163.77, '12405%+16377%', 'ТЕЛ', 'ВИЛОЯТ', 'ТУМАН']);
    sheet.addRow(['10000000000001', 'ALPHA ONE', 1, 2, 3, '', '', '', '']);
    sheet.addRow(['10000000000002', 'BETA TWO', 1, 2, 3, '', '', '', '']);
    sheet.addRow(['10000000000003', 'GAMMA THREE', 1, 2, 3, '', '', '', '']);

    await workbook.xlsx.writeFile(fixturePath);

    const result = await parseExclusionPinfls(fixturePath);

    expect(result).toBeInstanceOf(Set);
    expect(result.size).toBe(3);
    expect(result.has('10000000000001')).toBe(true);
    expect(result.has('10000000000002')).toBe(true);
    expect(result.has('10000000000003')).toBe(true);
    expect(result.has('99999999999999')).toBe(false);
  });
});

describe('parseExclusionList — NOTARIUS (one sheet per firm)', () => {
  it('reads EVERY firm sheet and collects pinfl|Kredit ID keys', async () => {
    const p = path.join(os.tmpdir(), `exclusion-multi-${Date.now()}.xlsx`);
    const wb = new Excel.Workbook();
    const hdr = ['№', 'Qarzdor F.I.Sh', 'PINFL', 'Pasport ID', 'kredit summa', 'jami qarz', 'Asosiy qarz', 'Foiz qarz', 'Kredit ID '];
    const a = wb.addWorksheet('BRIGHT'); a.addRow(hdr); a.addRow([1, 'A', '10000000000001', 'AA 1', 1, 1, 1, 0, '111']);
    a.addRow([2, 'B', '10000000000002', 'AA 2', 1, 1, 1, 0, '222']);
    const b = wb.addWorksheet('URBAN'); b.addRow(hdr); b.addRow([1, 'C', '10000000000003', 'AA 3', 1, 1, 1, 0, '333']);
    await wb.xlsx.writeFile(p);
    try {
      const r = await parseExclusionList(p);
      expect([...r.pinfls].sort()).toEqual(['10000000000001', '10000000000002', '10000000000003']);
      expect(r.loanKeys && [...r.loanKeys].sort()).toEqual(['10000000000001|111', '10000000000002|222', '10000000000003|333']);
    } finally { await fs.rm(p, { force: true }); }
  });
});

describe('pickListedLoans', () => {
  it('keeps only the listed firm of a person; unlisted-credit pinfls fall back to all firms', () => {
    const loans = [
      { id: 1, pinfl: 'P1', branchCode: 'B1', ldId: '111' }, // listed
      { id: 2, pinfl: 'P1', branchCode: 'B1', ldId: '112' }, // same firm, other credit → keep
      { id: 3, pinfl: 'P1', branchCode: 'B2', ldId: '999' }, // other firm → drop
      { id: 4, pinfl: 'P2', branchCode: 'B2', ldId: '444' }, // no listed credit found → fallback keep
    ];
    const r = pickListedLoans(loans, new Set(['P1|111', 'P2|000']));
    expect([...r.keepIds].sort()).toEqual([1, 2, 4]);
    expect([...r.fallbackPinfls]).toEqual(['P2']);
  });
});
