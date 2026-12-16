import type { Cell, WireValue } from '../shared/columnar';

/**
 * Turns editor text into a value for a column, following SQLite type affinity:
 * numeric-looking text becomes a number in INTEGER/REAL/NUMERIC (and untyped)
 * columns, stays text in TEXT columns; blobs are edited as hex.
 */
export function parseInput(text: string, type: string, old: Cell): WireValue {
  const t = type.toUpperCase();
  const s = text.trim();
  if (old instanceof Uint8Array && /^([0-9a-f]{2})*$/i.test(s)) return { $blob: s.toLowerCase() };
  const isInt = /^[-+]?\d+$/.test(s);
  const isNum = s !== '' && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s);
  const asInt = (): WireValue => {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : { $int: BigInt(s).toString() };
  };
  if (/INT/.test(t)) return isInt ? asInt() : isNum ? Number(s) : text;
  if (/CHAR|CLOB|TEXT/.test(t)) return text;
  if (t === '' || /BLOB/.test(t)) return isInt ? asInt() : isNum ? Number(s) : text;
  // REAL, FLOAT, DOUBLE, NUMERIC, DECIMAL, BOOLEAN, DATE…: numeric affinity
  return isInt ? asInt() : isNum ? Number(s) : text;
}
