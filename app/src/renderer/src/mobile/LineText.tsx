import type { ReactNode } from 'react';

/** Bold and inline code only, as React text nodes: links, images and HTML in a message stay plain text. */
export function lineText(text: string): ReactNode[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((part, i) => i % 2 === 0 ? part
    : part.startsWith('`') ? <code key={i}>{part.slice(1, -1)}</code>
    : <span className="pl-strong" key={i}>{part.slice(2, -2)}</span>);
}
