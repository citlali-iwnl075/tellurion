// Small, dependency-free Markdown renderer for chat messages. Builds React elements directly
// (never HTML strings), so message text can't inject markup. Covers what partners actually write:
// paragraphs, headings, lists, quotes, fenced code, tables, rules, and inline code/bold/italic/
// strike/links. Single newlines inside a paragraph stay as line breaks (chat style).

import { memo, useMemo, type ReactNode } from 'react';
import { parseExternalLink } from '../../../shared/externalLink';

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'h'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { kind: 'table'; head: string[]; align: ('left' | 'center' | 'right' | undefined)[]; rows: string[][] };

const indentOf = (line: string) => line.length - line.trimStart().length;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** True when `line` starts a block other than a paragraph (so a paragraph must stop before it). */
function startsBlock(line: string, next: string | undefined): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    ITEM.test(line) ||
    (line.includes('|') && next !== undefined && TABLE_SEP.test(next))
  );
}

export function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(marker[0].repeat(marker.length)) && lines[i].trim().replace(/[`~]/g, '') === '')) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence (or end of text while a reply is still streaming)
      out.push({ kind: 'code', lang: fence[2], text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: 'h', level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push({ kind: 'hr' });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        body.push(lines[i].replace(QUOTE, ''));
        i++;
      }
      out.push({ kind: 'quote', blocks: parseBlocks(body) });
      continue;
    }

    const item = ITEM.exec(line);
    if (item) {
      const base = item[1].length;
      const ordered = /\d/.test(item[2]);
      const items: string[][] = [];
      let cur: string[] = [];
      let blank = false;
      while (i < lines.length) {
        const l = lines[i];
        const m = ITEM.exec(l);
        if (m && m[1].length <= base + 1 && /\d/.test(m[2]) === ordered) {
          if (items.length || cur.length) items.push(cur);
          cur = [m[3]];
          blank = false;
        } else if (!l.trim()) {
          blank = true;
        } else if (indentOf(l) > base) {
          if (blank) cur.push('');
          cur.push(l.slice(Math.min(indentOf(l), base + (m ? 2 : 4))).replace(/^\s{0,1}/, ''));
          blank = false;
        } else if (!blank && !startsBlock(l, lines[i + 1])) {
          cur.push(l.trim()); // lazy continuation of the item's paragraph
        } else break;
        i++;
      }
      items.push(cur);
      out.push({
        kind: 'list',
        ordered,
        start: ordered ? parseInt(item[2], 10) : 1,
        items: items.map((it) => parseBlocks(it)),
      });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : undefined,
      );
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push({ kind: 'table', head, align, rows });
      continue;
    }

    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) {
      para.push(lines[i].trim());
      i++;
    }
    out.push({ kind: 'p', lines: para });
  }
  return out;
}

// ---------- inline ----------

function externalLink(raw: string, label: ReactNode, key: string): ReactNode {
  const url = parseExternalLink(raw);
  if (!url) return <span key={key}>{label}</span>;
  return (
    <a key={key} href={url.href} target="_blank" rel="noreferrer">
      {label}{url.protocol === 'http:' && label !== raw && ' (HTTP)'}
    </a>
  );
}

const INLINE: { re: RegExp; make: (m: RegExpExecArray, key: string) => ReactNode }[] = [
  { re: /\\([\\`*_{}[\]()#+\-.!~|>])/, make: (m) => m[1] },
  { re: /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/, make: (m, k) => <code key={k}>{m[2].trim() || m[2]}</code> },
  {
    re: /\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/,
    make: (m, k) => externalLink(m[2], inline(m[1], k), k),
  },
  {
    re: /https?:\/\/[^\s<>()（）「」『』，。、；：！？【】]+/,
    make: (m, k) => {
      const url = m[0].replace(/[.,;:!?'"]+$/, '');
      return externalLink(url, url, k);
    },
  },
  { re: /(\*\*|__)(?=\S)([\s\S]*?\S)\1/, make: (m, k) => <strong key={k}>{inline(m[2], k)}</strong> },
  { re: /~~(?=\S)([\s\S]*?\S)~~/, make: (m, k) => <del key={k}>{inline(m[1], k)}</del> },
  { re: /\*(?=[^\s*])([\s\S]*?[^\s*])\*/, make: (m, k) => <em key={k}>{inline(m[1], k)}</em> },
  { re: /(?<![A-Za-z0-9_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![A-Za-z0-9_])/, make: (m, k) => <em key={k}>{inline(m[1], k)}</em> },
];

/** Inline Markdown → React nodes. Earliest match wins; ties go to the earlier rule (code before emphasis). */
export function inline(text: string, keyBase = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let n = 0;
  while (rest) {
    let best: { m: RegExpExecArray; rule: (typeof INLINE)[number] } | null = null;
    for (const rule of INLINE) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, rule };
    }
    if (!best) {
      out.push(rest);
      break;
    }
    if (best.m.index > 0) out.push(rest.slice(0, best.m.index));
    out.push(best.rule.make(best.m, `${keyBase}.${n++}`));
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out;
}

// ---------- render ----------

function renderBlocks(blocks: Block[], key: string, tight = false): ReactNode[] {
  return blocks.map((b, i) => {
    const k = `${key}.${i}`;
    switch (b.kind) {
      case 'p': {
        const content = b.lines.flatMap((l, j) => (j ? [<br key={`${k}.br${j}`} />, ...inline(l, `${k}.${j}`)] : inline(l, `${k}.${j}`)));
        return tight ? <span key={k}>{content}</span> : <p key={k}>{content}</p>;
      }
      case 'h': {
        const Tag = `h${Math.min(b.level + 2, 6)}` as 'h3';
        return <Tag key={k}>{inline(b.text, k)}</Tag>;
      }
      case 'hr':
        return <hr key={k} />;
      case 'code':
        return (
          <pre key={k} data-lang={b.lang || undefined}>
            <code>{b.text}</code>
          </pre>
        );
      case 'quote':
        return <blockquote key={k}>{renderBlocks(b.blocks, k)}</blockquote>;
      case 'list': {
        const items = b.items.map((it, j) => {
          const onlyPara = it.length === 1 && it[0].kind === 'p';
          return <li key={`${k}.${j}`}>{renderBlocks(it, `${k}.${j}`, onlyPara || (it[0]?.kind === 'p' && it.every((x, n) => n === 0 || x.kind === 'list')))}</li>;
        });
        return b.ordered ? (
          <ol key={k} start={b.start === 1 ? undefined : b.start}>
            {items}
          </ol>
        ) : (
          <ul key={k}>{items}</ul>
        );
      }
      case 'table':
        return (
          <div key={k} className="md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((c, j) => (
                    <th key={j} style={{ textAlign: b.align[j] }}>
                      {inline(c, `${k}.h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, ri) => (
                  <tr key={ri}>
                    {b.head.map((_, j) => (
                      <td key={j} style={{ textAlign: b.align[j] }}>
                        {inline(r[j] ?? '', `${k}.${ri}.${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const nodes = useMemo(() => renderBlocks(parseBlocks(text.replace(/\r\n?/g, '\n').split('\n')), 'md'), [text]);
  return <div className={className ? `md ${className}` : 'md'}>{nodes}</div>;
});

/** Plain one-line text for previews: drops Markdown syntax, keeps the words. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => !FENCE.test(l) && !TABLE_SEP.test(l) && !RULE.test(l))
    .map((l) =>
      l
        .replace(HEADING, '$2')
        .replace(QUOTE, '')
        .replace(/^\s*([-*+]|\d{1,9}[.)])\s+/, '')
        .replace(/^\s*\|(.*)\|\s*$/, '$1')
        .replace(/\s*\|\s*/g, ' · '),
    )
    .join(' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(`+)([\s\S]*?)\1/g, '$2')
    .replace(/(\*\*|__|~~)(\S[\s\S]*?\S|\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(\S[\s\S]*?\S|\S)\*(?!\*)/g, '$1')
    .replace(/(?<![A-Za-z0-9_])_(\S[\s\S]*?\S|\S)_(?![A-Za-z0-9_])/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
