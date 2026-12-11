import { describe, expect, it } from 'vitest';
import { MibEngine, debtSearchLink } from './engine';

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

describe('debtSearchLink', () => {
  it('eski menyu havolasi', () => {
    expect(debtSearchLink('<a href="home">Бош саҳифа</a><a href="./AAA/x">\n Қарздорликни текшириш</a>')).toBe('./AAA/x');
  });
  it('yangi kartochka (matn <h4> ichida), qo\'shni kartochka havolasi olinmaydi', () => {
    const tile = (href: string, t: string) => `<a href="${href}" class="inner-box-link"><div><span class="icon"></span><h4>${t}</h4></div></a>`;
    expect(debtSearchLink(tile('./BBB/1', 'Автотранспортни текшириш') + tile('./CCC/2', 'Қарздорликни текшириш'))).toBe('./CCC/2');
  });
  it('havola yo\'q — null', () => expect(debtSearchLink('<a href="#">Хизматлар</a>')).toBeNull());
});
