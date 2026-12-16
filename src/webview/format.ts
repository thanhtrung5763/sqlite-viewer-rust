import type { Cell } from '../shared/columnar';

export function display(v: Cell, max = 300): { text: string; cls: string } {
  if (v === null) return { text: 'NULL', cls: 'null' };
  if (typeof v === 'number') return { text: String(v), cls: 'num' };
  if (typeof v === 'bigint') return { text: v.toString(), cls: 'num' };
  if (v instanceof Uint8Array) return { text: `BLOB · ${v.length.toLocaleString()} B`, cls: 'blob' };
  const s = v.length > max ? v.slice(0, max) + '…' : v;
  return { text: s.replace(/\r?\n/g, ' ⏎ '), cls: '' };
}

/** Plain-text value for copying and for the inline editor. */
export function toText(v: Cell): string {
  if (v === null) return '';
  if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('');
  return String(v);
}
