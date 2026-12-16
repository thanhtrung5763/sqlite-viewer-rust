// Decoder for the columnar batch produced by the Rust engine (see native/src/lib.rs).
// Shared by the extension host and the webview.

/** A cell value. Integers beyond 2^53 stay bigint; blobs are Uint8Array. */
export type Cell = null | number | bigint | string | Uint8Array;

export interface Column { name: string; type: string }
export interface Batch { columns: Column[]; rows: Cell[][] }

const dec = new TextDecoder();
const MAX = BigInt(Number.MAX_SAFE_INTEGER), MIN = BigInt(Number.MIN_SAFE_INTEGER);

export function decodeBatch(buf: Uint8Array): Batch {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const u32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
  const str = () => { const n = u32(); const s = dec.decode(buf.subarray(o, o + n)); o += n; return s; };
  const ncols = u32(), nrows = u32();
  const columns: Column[] = [];
  for (let c = 0; c < ncols; c++) columns.push({ name: str(), type: str() });
  const rows: Cell[][] = Array.from({ length: nrows }, () => new Array<Cell>(ncols));
  for (let c = 0; c < ncols; c++) {
    u32(); // byte length of value section (lets readers skip a column)
    const tagsAt = o; o += nrows;
    for (let r = 0; r < nrows; r++) {
      switch (buf[tagsAt + r]) {
        case 0: rows[r][c] = null; break;
        case 1: { const v = dv.getBigInt64(o, true); o += 8; rows[r][c] = v <= MAX && v >= MIN ? Number(v) : v; break; }
        case 2: rows[r][c] = dv.getFloat64(o, true); o += 8; break;
        case 3: rows[r][c] = str(); break;
        case 4: { const n = u32(); rows[r][c] = buf.slice(o, o + n); o += n; break; }
        default: throw new Error(`bad tag ${buf[tagsAt + r]}`);
      }
    }
  }
  return { columns, rows };
}

/** JSON-safe value used in RPC and as engine params. */
export type WireValue = null | number | string | { $blob: string } | { $int: string };

export function toWire(v: Cell): WireValue {
  if (v === null || typeof v === 'number' || typeof v === 'string') return v;
  if (typeof v === 'bigint') return { $int: v.toString() };
  let hex = '';
  for (const b of v) hex += b.toString(16).padStart(2, '0');
  return { $blob: hex };
}

/** Converts wire values to the engine's param JSON ($int becomes a JSON number literal). */
export function paramsJson(values: WireValue[]): string {
  return '[' + values.map((v) => (v !== null && typeof v === 'object' && '$int' in v ? v.$int : JSON.stringify(v))).join(',') + ']';
}
