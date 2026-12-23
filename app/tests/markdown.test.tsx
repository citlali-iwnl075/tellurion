import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown, stripMarkdown } from '@/components/Markdown';

const html = (text: string) => render(<Markdown text={text} />).container.firstElementChild as HTMLElement;

describe('Markdown', () => {
  it('renders inline styles and keeps single newlines as breaks', () => {
    const el = html('**粗体** 和 *斜体*、`code`、~~删掉~~\n第二行');
    expect(el.querySelector('strong')?.textContent).toBe('粗体');
    expect(el.querySelector('em')?.textContent).toBe('斜体');
    expect(el.querySelector('code')?.textContent).toBe('code');
    expect(el.querySelector('del')?.textContent).toBe('删掉');
    expect(el.querySelectorAll('p')).toHaveLength(1);
    expect(el.querySelector('br')).not.toBeNull();
  });

  it('leaves snake_case and lone asterisks alone', () => {
    const el = html('run my_var_name with 2 * 3 = 6');
    expect(el.querySelector('em')).toBeNull();
    expect(el.textContent).toBe('run my_var_name with 2 * 3 = 6');
  });

  it('renders fenced code verbatim, including Markdown inside it', () => {
    const el = html('看这段：\n```ts\nconst a = **b**;\n<script>x</script>\n```\n完');
    const pre = el.querySelector('pre');
    expect(pre?.dataset.lang).toBe('ts');
    expect(pre?.textContent).toBe('const a = **b**;\n<script>x</script>');
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelectorAll('p')).toHaveLength(2);
  });

  it('keeps an unclosed fence (a reply still streaming) as code', () => {
    const el = html('```\nline 1\nline 2');
    expect(el.querySelector('pre')?.textContent).toBe('line 1\nline 2');
  });

  it('renders headings, quotes, rules and nested lists', () => {
    const el = html('## 结论\n> 引用一句\n\n- 甲\n- 乙\n  - 乙一\n  - 乙二\n- 丙\n\n---\n1. 一\n2. 二');
    expect(el.querySelector('h4')?.textContent).toBe('结论');
    expect(el.querySelector('blockquote')?.textContent).toBe('引用一句');
    const ul = el.querySelector('ul')!;
    expect(ul.children).toHaveLength(3);
    expect(ul.children[1].querySelector('ul')?.children).toHaveLength(2);
    expect(el.querySelector('hr')).not.toBeNull();
    expect(el.querySelector('ol')?.children).toHaveLength(2);
  });

  it('renders tables with alignment', () => {
    const el = html('| 伙伴 | 用量 |\n|---|--:|\n| 小克 | 34% |\n| 龙娘 | 52% |');
    expect(el.querySelectorAll('th')).toHaveLength(2);
    expect(el.querySelectorAll('tbody tr')).toHaveLength(2);
    expect((el.querySelectorAll('td')[1] as HTMLElement).style.textAlign).toBe('right');
  });

  it('labels HTTP, allows mail and drops credentials in inline and bare links', () => {
    const el = html('[联系](mailto:help@example.org) [站点](http://example.org) [坏](mailto://evil) [拒绝](https://name:pw@example.org) https://name@example.org');
    const links = [...el.querySelectorAll('a')];
    expect(links.map((link) => link.href)).toEqual(['mailto:help@example.org', 'http://example.org/']);
    expect(links[1].textContent).toContain('HTTP');
    expect(links.every((link) => link.target === '_blank' && link.rel === 'noreferrer')).toBe(true);
  });

  it('only links http(s) and mailto, and trims trailing punctuation from bare URLs', () => {
    const el = html('[文档](https://example.com/a) [坏的](javascript:alert(1)) 看 https://example.com/b。');
    const links = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(el.querySelector('a')?.getAttribute('target')).toBe('_blank');
  });

  it('honours backslash escapes', () => {
    const el = html('\\*不是斜体\\*');
    expect(el.querySelector('em')).toBeNull();
    expect(el.textContent).toBe('*不是斜体*');
  });
});

describe('stripMarkdown', () => {
  it('turns a formatted message into one readable line', () => {
    expect(stripMarkdown('## 第 0 批\n- **HTTP** 好了\n- 见 [文档](https://x.y)\n```\ncode\n```')).toBe('第 0 批 HTTP 好了 见 文档 code');
  });

  it('keeps snake_case and arithmetic', () => {
    expect(stripMarkdown('my_var_name = 2 * 3')).toBe('my_var_name = 2 * 3');
  });
});
