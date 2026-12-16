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

const enc = new TextEncoder();

/** Encodes rows into the columnar batch format (used by the WASM engine). */
export function encodeBatch(columns: Column[], rows: Cell[][]): Uint8Array {
  const n = rows.length, nc = columns.length;
  const names = columns.map((c) => [enc.encode(c.name), enc.encode(c.type)] as const);
  const encoded: (Uint8Array | undefined)[][] = [];
  let size = 8 + names.reduce((a, [n1, t]) => a + 8 + n1.length + t.length, 0);
  for (let c = 0; c < nc; c++) {
    const col: (Uint8Array | undefined)[] = new Array(n);
    size += 4 + n;
    for (let r = 0; r < n; r++) {
      const v = rows[r][c];
      if (v === null) continue;
      if (typeof v === 'number' || typeof v === 'bigint') size += 8;
      else { const b = typeof v === 'string' ? enc.encode(v) : v; col[r] = b; size += 4 + b.length; }
    }
    encoded.push(col);
  }
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  let o = 0;
  dv.setUint32(o, nc, true); o += 4; dv.setUint32(o, n, true); o += 4;
  for (const [nm, ty] of names) {
    dv.setUint32(o, nm.length, true); o += 4; out.set(nm, o); o += nm.length;
    dv.setUint32(o, ty.length, true); o += 4; out.set(ty, o); o += ty.length;
  }
  for (let c = 0; c < nc; c++) {
    const lenAt = o; o += 4;
    const tagsAt = o; o += n;
    const start = o;
    for (let r = 0; r < n; r++) {
      const v = rows[r][c];
      if (v === null) { out[tagsAt + r] = 0; continue; }
      if (typeof v === 'bigint') { out[tagsAt + r] = 1; dv.setBigInt64(o, v, true); o += 8; }
      else if (typeof v === 'number') {
        if (Number.isInteger(v) && !Object.is(v, -0)) { out[tagsAt + r] = 1; dv.setBigInt64(o, BigInt(v), true); }
        else { out[tagsAt + r] = 2; dv.setFloat64(o, v, true); }
        o += 8;
      } else {
        const b = encoded[c][r]!;
        out[tagsAt + r] = typeof v === 'string' ? 3 : 4;
        dv.setUint32(o, b.length, true); o += 4; out.set(b, o); o += b.length;
      }
    }
    dv.setUint32(lenAt, o - start, true);
  }
  return out;
}
