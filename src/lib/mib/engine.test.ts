import { describe, expect, it } from 'vitest';
import { MibEngine } from './engine';

const e = new MibEngine();
const cur = 'https://mib.uz/AAA/XFOb0';

describe('nextResultPageUrl', () => {
  it('«Go to next page» onclick manzilini oladi', () => {
    const html = `<li data-lp="2" class="next page-item" onclick="var win = this.ownerDocument.defaultView; if (win == window) { window.location.href=&#039;../BBB-next/XFOb0&#039;; } ;return false" title="Go to next page">`;
    expect(e.nextResultPageUrl(html, cur)).toBe('https://mib.uz/BBB-next/XFOb0');
  });
  it('oxirgi sahifada (onclick yo\'q) null', () => {
    const html = `<li data-lp="2" class="next page-item" title="Go to next page"><a href="javascript:void(0);" class="page-link"></a></li>`;
    expect(e.nextResultPageUrl(html, cur)).toBeNull();
  });
  it('sahifalash yo\'q — null', () => {
    expect(e.nextResultPageUrl('<div>no pager</div>', cur)).toBeNull();
  });
});
