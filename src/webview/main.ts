import { decodeBatch, toWire } from '../shared/columnar';
import type { InitResult, Sort } from '../shared/protocol';
import type { TableInfo } from '../shared/schema';
import { toText } from './format';
import { Grid, type GridAction, type GridRow, type GridSource } from './grid';
import { parseInput } from './parse';
import { QueryPanel } from './queryPanel';
import { call, onEvent, vscode } from './rpc';

interface ViewState { table?: string; filter?: string; sort?: Sort | null; sql?: string; queryOpen?: boolean }

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export class App {
  info!: InitResult;
  tables: TableInfo[] = [];
  current: TableInfo | null = null;
  filter = '';
  sort: Sort | null = null;
  total = 0;

  readonly root = el('div', 'layout');
  readonly sidebar = el('aside', 'sidebar');
  readonly main = el('main', 'main');
  readonly toolbar = el('div', 'toolbar');
  readonly titleEl = el('span', 'title');
  readonly filterInput = el('input', 'filter');
  readonly countEl = el('span', 'count');
  readonly actions = el('div', 'actions');
  readonly toastEl = el('div', 'toast');
  readonly grid: Grid;
  readonly addBtn = el('button', '', '+ Row');
  readonly delBtn = el('button', '', 'Delete');
  readonly exportBtn = el('button', '', 'Export…');
  readonly sqlBtn = el('button', '', 'SQL');
  readonly query: QueryPanel;

  constructor() {
    this.grid = new Grid({
      onHeaderClick: (c) => this.cycleSort(c),
      onError: (e) => this.toast(e.message),
      onAction: (a, ctx) => void this.action(a, ctx).catch((e: Error) => this.toast(e.message)),
      onSelectionChange: () => this.updateButtons(),
    });
    this.addBtn.title = 'Insert a row with default values';
    this.delBtn.title = 'Delete selected rows (Delete / ⌘⌫)';
    this.addBtn.addEventListener('click', () => void this.insertRow().catch((e: Error) => this.toast(e.message)));
    this.delBtn.addEventListener('click', () => void this.action('delete', { row: this.grid.focus.row, col: this.grid.focus.col, rows: this.grid.selectedRows() }).catch((e: Error) => this.toast(e.message)));
    this.exportBtn.title = 'Export this table (with the current filter and sort) as CSV, JSON or SQL';
    this.sqlBtn.title = 'Toggle the query panel';
    this.exportBtn.addEventListener('click', () => void this.exportTable());
    this.sqlBtn.addEventListener('click', () => this.toggleQuery());
    this.actions.append(this.addBtn, this.delBtn, this.exportBtn, this.sqlBtn);
    this.query = new QueryPanel({
      onError: (m) => this.toast(m),
      onChanged: () => void this.reload(true),
      getState: () => vscode.getState<ViewState>()?.sql ?? '',
      saveState: (sql) => this.saveState({ sql }),
    });
    this.filterInput.placeholder = 'Filter rows…';
    this.filterInput.type = 'search';
    let t = 0;
    this.filterInput.addEventListener('input', () => {
      clearTimeout(t);
      t = window.setTimeout(() => { this.filter = this.filterInput.value; void this.reload(false); }, 250);
    });
    this.toolbar.append(this.titleEl, this.filterInput, this.countEl, el('div', 'spacer'), this.actions);
    this.main.append(this.toolbar, this.grid.root, this.query.root, this.toastEl);
    this.root.append(this.sidebar, this.main);
    document.getElementById('app')!.append(this.root);
  }

  async start() {
    this.info = await call('init');
    this.grid.setBlockSize(this.info.pageSize);
    this.tables = this.info.tables;
    const st = vscode.getState<ViewState>() ?? {};
    this.renderSidebar();
    if (st.queryOpen) this.query.toggle(true);
    const first = this.tables.find((t) => t.name === st.table) ?? this.tables[0];
    if (first) await this.select(first.name, st);
    else this.grid.setSource({ columns: [], total: 0, keyset: false, fetch: async () => [] }, { emptyText: 'This database has no tables.' });
  }

  renderSidebar() {
    this.sidebar.replaceChildren(el('div', 'file', this.info.fileName + (this.info.readonly ? ' (read-only)' : '')));
    for (const [label, type] of [['Tables', 'table'], ['Views', 'view']] as const) {
      const items = this.tables.filter((t) => t.type === type);
      if (!items.length) continue;
      const ul = el('ul');
      for (const t of items) {
        const li = el('li', t.name === this.current?.name ? 'active' : '', t.name);
        li.title = t.sql ?? t.name;
        li.addEventListener('click', () => void this.select(t.name));
        ul.append(li);
      }
      this.sidebar.append(el('div', 'section', `${label} (${items.length})`), ul);
    }
  }

  async select(name: string, st: ViewState = {}) {
    const t = this.tables.find((x) => x.name === name);
    if (!t) return;
    this.current = t;
    this.filter = st.filter ?? '';
    this.sort = st.sort ?? null;
    this.filterInput.value = this.filter;
    this.titleEl.textContent = t.name;
    this.renderSidebar();
    await this.reload(false);
  }

  /** Re-counts and re-fetches the current table. keepPosition keeps scroll & selection. */
  async reload(keepPosition: boolean) {
    const t = this.current;
    if (!t) return;
    this.saveState({ table: t.name, filter: this.filter, sort: this.sort });
    try {
      this.total = await call('count', { table: t.name, filter: this.filter });
    } catch (e) {
      this.toast((e as Error).message);
      this.total = 0;
    }
    this.countEl.textContent = `${this.total.toLocaleString()} row${this.total === 1 ? '' : 's'}`;
    this.grid.setSource(this.tableSource(t), { keepPosition, emptyText: this.filter ? 'No matching rows' : 'No rows' });
    const sortCol = this.sort ? t.columns.findIndex((c) => c.name === this.sort!.column) : -1;
    this.grid.setSort(sortCol >= 0 ? sortCol : null, this.sort?.dir);
    this.updateButtons();
  }

  tableSource(t: TableInfo): GridSource {
    const filter = this.filter, sort = this.sort;
    const pkIdx = !t.rowidAlias && t.type === 'table' && t.pk.length ? t.pk.map((p) => t.columns.findIndex((c) => c.name === p)) : null;
    return {
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk > 0, readonly: c.hidden === 2 || c.hidden === 3 })),
      total: this.total,
      keyset: !sort,
      fetch: async (offset, limit, after): Promise<GridRow[]> => {
        const buf = await call('page', { table: t.name, filter, sort, offset, limit, after });
        const { rows } = decodeBatch(buf);
        if (t.rowidAlias) return rows.map((r) => ({ key: [toWire(r[0])], cells: r.slice(1) }));
        return rows.map((r) => ({ key: pkIdx ? pkIdx.map((i) => toWire(r[i])) : null, cells: r }));
      },
    };
  }

  saveState(patch: Partial<ViewState>) {
    vscode.setState<ViewState>({ ...(vscode.getState<ViewState>() ?? {}), ...patch });
  }

  toggleQuery(show?: boolean) {
    this.query.toggle(show);
    this.saveState({ queryOpen: !this.query.root.hidden });
  }

  async exportTable() {
    const t = this.current;
    if (!t) return;
    try { await call('export', { target: { table: t.name, filter: this.filter, sort: this.sort } }); }
    catch (e) { this.toast((e as Error).message); }
  }

  /** Why the current table can't be edited, or null if it can. */
  readOnlyReason(): string | null {
    const t = this.current;
    if (!t) return 'No table selected.';
    if (this.info.readonly) return 'The database file is read-only.';
    if (t.type === 'view') return `"${t.name}" is a view.`;
    if (!t.rowidAlias && !t.pk.length) return `"${t.name}" has no rowid or primary key.`;
    return null;
  }

  updateButtons() {
    const ro = this.readOnlyReason();
    this.addBtn.disabled = !!ro || !this.current?.rowidAlias;
    this.delBtn.disabled = !!ro || this.total === 0;
    this.addBtn.title = ro ?? (this.current?.rowidAlias ? 'Insert a row with default values' : 'Use the query panel to insert into WITHOUT ROWID tables');
  }

  private keysOf(rows: number[]) {
    const keys = rows.map((r) => this.grid.row(r)?.key);
    if (keys.some((k) => !k)) throw new Error('Some selected rows are still loading; try again.');
    return keys as NonNullable<(typeof keys)[number]>[];
  }

  async action(a: GridAction, ctx: { row: number; col: number; rows: number[] }) {
    const t = this.current;
    const ro = this.readOnlyReason();
    if (!t || !this.total) return;
    if (ro) { this.toast(ro, 'info'); return; }
    const col = this.grid.columns[ctx.col];
    if (a === 'delete') {
      const keys = this.keysOf(ctx.rows);
      await call('deleteRows', { table: t.name, keys });
      this.grid.selected.clear();
      await this.reload(true);
      return;
    }
    if (!col) return;
    if (col.readonly) { this.toast(`"${col.name}" is a generated column.`, 'info'); return; }
    if (a === 'setNull') {
      await call('setCells', { table: t.name, keys: this.keysOf(ctx.rows), column: col.name, value: null });
      await this.reload(true);
      return;
    }
    // edit
    const row = this.grid.row(ctx.row);
    if (!row?.key) return;
    const old = row.cells[ctx.col];
    const text = await this.grid.editCell(ctx.row, ctx.col, toText(old));
    if (text === null || text === toText(old)) return;
    await call('setCells', { table: t.name, keys: [row.key], column: col.name, value: parseInput(text, col.type, old) });
    await this.reload(true);
  }

  async insertRow() {
    const t = this.current;
    if (!t) return;
    await call('insertRow', { table: t.name });
    await this.reload(true);
    if (!this.sort && !this.filter && this.total) {
      this.grid.focus = { row: this.total - 1, col: 0 };
      this.grid.selected = new Set([this.total - 1]);
      this.grid.scrollToRow(this.total - 1);
      this.grid.focusGrid();
    }
  }

  cycleSort(col: number) {
    const name = this.grid.columns[col]?.name;
    if (!name || !this.current) return;
    if (this.sort?.column !== name) this.sort = { column: name, dir: 'asc' };
    else if (this.sort.dir === 'asc') this.sort = { column: name, dir: 'desc' };
    else this.sort = null;
    void this.reload(false);
  }

  toast(msg: string, kind: 'error' | 'info' = 'error') {
    const t = el('div', `toast-item ${kind}`, msg);
    t.addEventListener('click', () => t.remove());
    this.toastEl.append(t);
    setTimeout(() => t.remove(), kind === 'error' ? 8000 : 3000);
  }
}

const app = new App();
onEvent((e) => {
  if (e.name === 'reload') void app.reload(true);
  else if (e.name === 'command') {
    if (e.command === 'export') void app.exportTable();
    if (e.command === 'toggleQuery') app.toggleQuery();
  } else if (e.name === 'schema') {
    app.tables = e.tables;
    const still = app.current && e.tables.find((t) => t.name === app.current!.name);
    app.renderSidebar();
    if (still) { app.current = still; void app.reload(true); }
    else if (e.tables[0]) void app.select(e.tables[0].name);
  }
});
app.start().catch((e) => app.toast((e as Error).message));
