// Virtualised data grid. Rows are fetched in blocks from a GridSource; only the
// visible rows exist in the DOM. Very tall tables (millions of rows) are mapped
// onto a capped scroll height so browsers' element-height limits don't apply.
import type { Cell, WireValue } from '../shared/columnar';
import { display, toText } from './format';

export interface GridColumn { name: string; type: string; pk?: boolean; readonly?: boolean }
export interface GridRow { key: WireValue[] | null; cells: Cell[] }
export interface GridSource {
  columns: GridColumn[];
  total: number;
  /** True when `after` (last key of the previous block) may be used instead of offset. */
  keyset: boolean;
  fetch(offset: number, limit: number, after?: WireValue[]): Promise<GridRow[]>;
}
export type GridAction = 'edit' | 'setNull' | 'delete';
export interface GridHooks {
  onHeaderClick?(col: number): void;
  onHeaderContext?(col: number, x: number, y: number): void;
  onAction?(action: GridAction, ctx: { row: number; col: number; rows: number[] }): void;
  onError?(e: Error): void;
  onSelectionChange?(): void;
}

const ROW_H = 24, HEAD_H = 28, GUTTER_W = 64, MAX_BODY_H = 8_000_000, OVERSCAN = 6;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export class Grid {
  readonly root = el('div', 'grid');
  private scroller = el('div', 'grid-scroll');
  private header = el('div', 'grid-header');
  private body = el('div', 'grid-body');
  /** Rows live in their own layer so re-rendering never detaches the cell editor. */
  private rowsLayer = el('div', 'grid-rows');
  private empty = el('div', 'grid-empty');
  private source: GridSource | null = null;
  private widths: number[] = [];
  private blocks = new Map<number, GridRow[]>();
  private loading = new Set<number>();
  private generation = 0;
  private frame = 0;
  private blockSize = 500;
  private sortState: { col: number; dir: 'asc' | 'desc' } | null = null;
  focus = { row: 0, col: 0 };
  selected = new Set<number>();
  private anchor = 0;
  editing: { row: number; col: number; input: HTMLTextAreaElement } | null = null;

  constructor(private hooks: GridHooks = {}) {
    this.scroller.tabIndex = 0;
    this.body.append(this.rowsLayer);
    this.scroller.append(this.header, this.body);
    this.root.append(this.scroller, this.empty);
    this.scroller.addEventListener('scroll', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.scroller);
    this.scroller.addEventListener('keydown', (e) => this.onKey(e));
    // Double-clicks are detected from mousedown's click count: rows are re-rendered
    // after the first click, so a native dblclick would target a detached element.
    this.body.addEventListener('mousedown', (e) => this.onMouse(e));
  }

  setBlockSize(n: number) { this.blockSize = n; }

  /** Replaces the data. `keepPosition` keeps scroll/selection (for refreshes). */
  setSource(source: GridSource, opts: { keepPosition?: boolean; emptyText?: string } = {}) {
    const sameColumns = this.source && this.source.columns.map((c) => c.name).join('\0') === source.columns.map((c) => c.name).join('\0');
    this.source = source;
    this.generation++;
    this.blocks.clear();
    this.loading.clear();
    this.cancelEdit();
    if (!sameColumns || this.widths.length !== source.columns.length) this.widths = source.columns.map(defaultWidth);
    if (!opts.keepPosition) {
      this.scroller.scrollTop = 0;
      this.scroller.scrollLeft = 0;
      this.focus = { row: 0, col: 0 };
      this.selected.clear();
    } else {
      this.focus.row = Math.min(this.focus.row, Math.max(0, source.total - 1));
      for (const r of [...this.selected]) if (r >= source.total) this.selected.delete(r);
    }
    this.empty.textContent = source.total === 0 ? (opts.emptyText ?? 'No rows') : '';
    this.empty.hidden = source.total !== 0;
    this.renderHeader();
    this.schedule();
  }

  setSort(col: number | null, dir: 'asc' | 'desc' = 'asc') {
    this.sortState = col === null ? null : { col, dir };
    this.renderHeader();
  }

  get columns() { return this.source?.columns ?? []; }
  get total() { return this.source?.total ?? 0; }

  row(i: number): GridRow | undefined {
    return this.blocks.get(Math.floor(i / this.blockSize))?.[i % this.blockSize];
  }

  selectedRows(): number[] {
    return this.selected.size ? [...this.selected].sort((a, b) => a - b) : this.total ? [this.focus.row] : [];
  }

  focusGrid() { this.scroller.focus({ preventScroll: true }); }

  // ---- layout helpers ------------------------------------------------------
  private metrics() {
    const total = this.total;
    const vh = Math.max(0, this.scroller.clientHeight - HEAD_H);
    const fullH = total * ROW_H;
    const bodyH = Math.min(fullH, MAX_BODY_H);
    const ratio = bodyH < fullH && bodyH > vh ? (fullH - vh) / (bodyH - vh) : 1;
    return { vh, bodyH, ratio };
  }

  /** Body-coordinate y of row i given the current scroll position. */
  private rowY(i: number) {
    const { ratio } = this.metrics();
    const s = this.scroller.scrollTop;
    return s - (s * ratio - i * ROW_H);
  }

  scrollToRow(i: number) {
    const { vh, ratio } = this.metrics();
    const s = this.scroller.scrollTop;
    const vTop = s * ratio;
    const y = i * ROW_H;
    if (y < vTop) this.scroller.scrollTop = y / ratio;
    else if (y + ROW_H > vTop + vh) this.scroller.scrollTop = (y + ROW_H - vh) / ratio;
    this.schedule();
  }

  private scrollToCol(c: number) {
    const left = GUTTER_W + this.widths.slice(0, c).reduce((a, b) => a + b, 0);
    const right = left + this.widths[c];
    const sl = this.scroller.scrollLeft, w = this.scroller.clientWidth;
    if (left - GUTTER_W < sl) this.scroller.scrollLeft = left - GUTTER_W;
    else if (right > sl + w) this.scroller.scrollLeft = right - w;
  }

  schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
  }

  // ---- rendering ----------------------------------------------------------
  private renderHeader() {
    this.header.replaceChildren();
    const width = GUTTER_W + this.widths.reduce((a, b) => a + b, 0);
    this.header.style.width = this.body.style.width = `${width}px`;
    this.header.append(el('div', 'cell gutter', '#'));
    this.columns.forEach((c, i) => {
      const h = el('div', 'cell head');
      h.style.width = `${this.widths[i]}px`;
      const label = el('span', 'head-name', c.name);
      const meta = el('span', 'head-type', (c.pk ? '🔑 ' : '') + (c.type || ''));
      h.append(label, meta);
      if (this.sortState?.col === i) h.append(el('span', 'head-sort', this.sortState.dir === 'asc' ? '▲' : '▼'));
      h.title = `${c.name}${c.type ? ` ${c.type}` : ''}\nClick to sort`;
      h.addEventListener('click', (e) => { if (!(e.target as HTMLElement).classList.contains('resize')) this.hooks.onHeaderClick?.(i); });
      h.addEventListener('contextmenu', (e) => { e.preventDefault(); this.hooks.onHeaderContext?.(i, e.clientX, e.clientY); });
      const grip = el('div', 'resize');
      grip.addEventListener('mousedown', (e) => this.startResize(e, i));
      grip.addEventListener('dblclick', (e) => { e.stopPropagation(); this.widths[i] = defaultWidth(c); this.renderHeader(); this.schedule(); });
      h.append(grip);
      this.header.append(h);
    });
  }

  private startResize(e: MouseEvent, i: number) {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, start = this.widths[i];
    const move = (ev: MouseEvent) => { this.widths[i] = Math.max(40, start + ev.clientX - startX); this.renderHeader(); this.schedule(); };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  private render() {
    const src = this.source;
    if (!src) return;
    const { vh, bodyH, ratio } = this.metrics();
    this.body.style.height = `${bodyH}px`;
    const vTop = this.scroller.scrollTop * ratio;
    const first = Math.max(0, Math.floor(vTop / ROW_H) - OVERSCAN);
    const last = Math.min(src.total, Math.ceil((vTop + vh) / ROW_H) + OVERSCAN);
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const r = el('div', 'row');
      r.style.transform = `translateY(${this.rowY(i)}px)`;
      r.dataset.row = String(i);
      if (this.selected.has(i)) r.classList.add('selected');
      r.append(el('div', 'cell gutter', String(i + 1)));
      const data = this.row(i);
      if (!data) this.ensureBlock(Math.floor(i / this.blockSize));
      for (let c = 0; c < src.columns.length; c++) {
        const cell = el('div', 'cell');
        cell.style.width = `${this.widths[c]}px`;
        if (data) {
          const v = data.cells[c];
          const d = display(v);
          cell.textContent = d.text;
          if (d.cls) cell.classList.add(d.cls);
          if (typeof v === 'string' && v.length > 40) cell.title = v.length > 2000 ? v.slice(0, 2000) + '…' : v;
        } else cell.classList.add('loading');
        if (i === this.focus.row && c === this.focus.col) cell.classList.add('focused');
        r.append(cell);
      }
      frag.append(r);
    }
    this.rowsLayer.replaceChildren(frag);
    if (this.editing) this.placeEditor();
  }

  private ensureBlock(b: number) {
    if (this.blocks.has(b) || this.loading.has(b) || !this.source) return;
    const src = this.source, gen = this.generation;
    const prev = this.blocks.get(b - 1);
    const after = src.keyset && b > 0 && prev?.length === this.blockSize ? prev[prev.length - 1].key ?? undefined : undefined;
    this.loading.add(b);
    src.fetch(b * this.blockSize, this.blockSize, after).then(
      (rows) => { if (gen !== this.generation) return; this.loading.delete(b); this.blocks.set(b, rows); this.schedule(); },
      (e: Error) => { if (gen !== this.generation) return; this.loading.delete(b); this.hooks.onError?.(e); },
    );
  }

  // ---- interaction ----------------------------------------------------------
  private hit(e: MouseEvent): { row: number; col: number } | null {
    const cell = (e.target as HTMLElement).closest('.cell');
    const rowEl = cell?.parentElement as HTMLElement | null;
    if (!cell || !rowEl?.dataset.row) return null;
    return { row: Number(rowEl.dataset.row), col: Array.prototype.indexOf.call(rowEl.children, cell) - 1 };
  }

  private onMouse(e: MouseEvent) {
    const hit = this.hit(e);
    if (!hit || (this.editing && (e.target as HTMLElement).closest('.cell-editor'))) return;
    if (this.editing) this.commitPendingEdit();
    if (e.shiftKey) this.selectRange(this.anchor, hit.row);
    else if (e.metaKey || e.ctrlKey) { this.selected.has(hit.row) ? this.selected.delete(hit.row) : this.selected.add(hit.row); this.anchor = hit.row; }
    else { this.selected = new Set([hit.row]); this.anchor = hit.row; }
    this.focus = { row: hit.row, col: hit.col >= 0 ? hit.col : this.focus.col };
    this.hooks.onSelectionChange?.();
    this.focusGrid();
    this.schedule();
    if (e.detail === 2 && hit.col >= 0 && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      this.hooks.onAction?.('edit', { ...hit, rows: this.selectedRows() });
    }
  }

  private selectRange(a: number, b: number) {
    this.selected = new Set();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.selected.add(i);
  }

  private moveFocus(row: number, col: number, extend: boolean) {
    const total = this.total, ncol = this.columns.length;
    if (!total) return;
    row = Math.max(0, Math.min(total - 1, row));
    col = Math.max(0, Math.min(ncol - 1, col));
    this.focus = { row, col };
    if (extend) this.selectRange(this.anchor, row);
    else { this.selected = new Set([row]); this.anchor = row; }
    this.scrollToRow(row);
    this.scrollToCol(col);
    this.hooks.onSelectionChange?.();
    this.schedule();
  }

  private onKey(e: KeyboardEvent) {
    if (this.editing) return;
    const { row, col } = this.focus;
    const page = Math.max(1, Math.floor(this.metrics().vh / ROW_H) - 1);
    const mod = e.metaKey || e.ctrlKey;
    const ctx = () => ({ row: this.focus.row, col: this.focus.col, rows: this.selectedRows() });
    switch (e.key) {
      case 'ArrowDown': this.moveFocus(mod ? this.total - 1 : row + 1, col, e.shiftKey); break;
      case 'ArrowUp': this.moveFocus(mod ? 0 : row - 1, col, e.shiftKey); break;
      case 'ArrowRight': this.moveFocus(row, mod ? this.columns.length - 1 : col + 1, false); break;
      case 'ArrowLeft': this.moveFocus(row, mod ? 0 : col - 1, false); break;
      case 'PageDown': this.moveFocus(row + page, col, e.shiftKey); break;
      case 'PageUp': this.moveFocus(row - page, col, e.shiftKey); break;
      case 'Home': this.moveFocus(mod ? 0 : row, 0, false); break;
      case 'End': this.moveFocus(mod ? this.total - 1 : row, this.columns.length - 1, false); break;
      case 'Escape': this.selected = new Set([row]); this.schedule(); break;
      case 'Enter': case 'F2': this.hooks.onAction?.('edit', ctx()); break;
      case 'Backspace': if (!mod) { this.hooks.onAction?.('setNull', ctx()); break; } // Cmd+Backspace = delete
      // falls through
      case 'Delete': this.hooks.onAction?.('delete', ctx()); break;
      case 'a': if (mod) { this.selectRange(0, this.total - 1); this.schedule(); break; } return;
      case 'c': if (mod) { void this.copy(); break; } return;
      default: return;
    }
    e.preventDefault();
  }

  private async copy() {
    const rows = this.selectedRows();
    let text: string;
    if (rows.length <= 1) text = toText(this.row(this.focus.row)?.cells[this.focus.col] ?? null);
    else {
      const lines = [this.columns.map((c) => c.name).join('\t')];
      for (const r of rows.slice(0, 100_000)) lines.push((this.row(r)?.cells ?? []).map((v) => toText(v).replace(/[\t\n]/g, ' ')).join('\t'));
      text = lines.join('\n');
    }
    await navigator.clipboard.writeText(text);
  }

  // ---- inline editor (used by the editing layer) ------------------------------
  private commitPendingEdit: () => void = () => {};

  /** Opens a text editor over a cell; resolves with the text, or null if cancelled. */
  editCell(row: number, col: number, initial: string): Promise<string | null> {
    this.cancelEdit();
    this.focus = { row, col };
    this.scrollToRow(row);
    this.scrollToCol(col);
    return new Promise((resolve) => {
      const input = el('textarea', 'cell-editor');
      input.value = initial;
      input.spellcheck = false;
      let done = false;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        this.editing = null;
        this.commitPendingEdit = () => {};
        input.remove();
        this.focusGrid();
        resolve(v);
      };
      this.commitPendingEdit = () => finish(input.value);
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); finish(input.value); }
        else if (e.key === 'Tab') { e.preventDefault(); finish(input.value); this.moveFocus(row, col + (e.shiftKey ? -1 : 1), false); }
      });
      input.addEventListener('blur', () => setTimeout(() => finish(input.value), 0));
      this.editing = { row, col, input };
      this.cancelEdit = () => finish(null);
      this.placeEditor();
      this.body.append(input);
      input.focus();
      input.select();
    });
  }

  cancelEdit: () => void = () => {};

  private placeEditor() {
    if (!this.editing) return;
    const { row, col, input } = this.editing;
    const left = GUTTER_W + this.widths.slice(0, col).reduce((a, b) => a + b, 0);
    input.style.transform = `translate(${left}px, ${this.rowY(row)}px)`;
    input.style.width = `${Math.max(this.widths[col], 220)}px`;
    if (!input.isConnected) this.body.append(input);
  }
}

function defaultWidth(c: GridColumn): number {
  const t = c.type.toUpperCase();
  const base = /INT|REAL|FLOA|DOUB|NUM|DEC|BOOL/.test(t) ? 110 : /BLOB/.test(t) ? 130 : /DATE|TIME/.test(t) ? 180 : 200;
  return Math.max(base, Math.min(320, c.name.length * 8 + 48));
}
