import { decodeBatch, toWire } from '../shared/columnar';
import type { InitResult, Sort } from '../shared/protocol';
import type { TableInfo } from '../shared/schema';
import { toText } from './format';
import { Grid, type GridAction, type GridRow, type GridSource } from './grid';
import { parseInput } from './parse';
import { DetailPanel } from './detail';
import { openPragmaEditor } from './pragmas';
import { QueryPanel } from './queryPanel';
import { contextMenu, dialog } from './ui';
import { call, onEvent, vscode } from './rpc';

interface ViewState { table?: string; filter?: string; sort?: Sort | null; sql?: string; queryOpen?: boolean; detailOpen?: boolean }

import { el } from './ui';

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
  readonly detailBtn = el('button', '', 'Details');
  readonly query: QueryPanel;
  readonly detail: DetailPanel;
  readonly content = el('div', 'content');
  readonly center = el('div', 'center');

  constructor() {
    this.grid = new Grid({
      onHeaderClick: (c) => this.cycleSort(c),
      onError: (e) => this.toast(e.message),
      onAction: (a, ctx) => void this.guard(() => this.action(a, ctx)),
      onSelectionChange: () => { this.updateButtons(); this.syncDetail(); },
      onHeaderContext: (c, x, y) => this.columnMenu(c, x, y),
    });
    this.detail = new DetailPanel({
      tables: () => this.tables,
      readonly: () => this.info.readonly,
      changed: () => void this.reload(true),
      error: (m) => this.toast(m),
    });
    this.detailBtn.title = 'Show all fields of the selected row';
    this.detailBtn.addEventListener('click', () => { this.detail.toggle(); this.saveState({ detailOpen: this.detail.open }); this.syncDetail(); });
    this.addBtn.title = 'Insert a row with default values';
    this.delBtn.title = 'Delete selected rows (Delete / ⌘⌫)';
    this.addBtn.addEventListener('click', () => void this.insertRow().catch((e: Error) => this.toast(e.message)));
    this.delBtn.addEventListener('click', () => void this.guard(() => this.action('delete', { row: this.grid.focus.row, col: this.grid.focus.col, rows: this.grid.selectedRows() })));
    this.exportBtn.title = 'Export this table (with the current filter and sort) as CSV, JSON or SQL';
    this.sqlBtn.title = 'Toggle the query panel';
    this.exportBtn.addEventListener('click', () => void this.exportTable());
    this.sqlBtn.addEventListener('click', () => this.toggleQuery());
    this.actions.append(this.addBtn, this.delBtn, this.exportBtn, this.detailBtn, this.sqlBtn);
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
    this.center.append(this.grid.root, this.query.root);
    this.content.append(this.center, this.detail.root);
    this.main.append(this.toolbar, this.content, this.toastEl);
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
    if (st.detailOpen) this.detail.toggle(true);
    const first = this.tables.find((t) => t.name === st.table) ?? this.tables[0];
    if (first) await this.select(first.name, st);
    else this.grid.setSource({ columns: [], total: 0, keyset: false, fetch: async () => [] }, { emptyText: 'This database has no tables.' });
  }

  renderSidebar() {
    this.sidebar.replaceChildren(el('div', 'file', this.info.fileName + (this.info.readonly ? ' (read-only)' : '')));
    const tools = el('div', 'sidebar-tools');
    const newTable = el('button', '', '+ Table');
    newTable.disabled = this.info.readonly;
    newTable.addEventListener('click', () => void this.guard(() => this.newTable()));
    const pragmas = el('button', '', 'Pragmas…');
    pragmas.addEventListener('click', () => void openPragmaEditor((m) => this.toast(m)));
    tools.append(newTable, pragmas);
    this.sidebar.append(tools);
    for (const [label, type] of [['Tables', 'table'], ['Views', 'view']] as const) {
      const items = this.tables.filter((t) => t.type === type);
      if (!items.length) continue;
      const ul = el('ul');
      for (const t of items) {
        const li = el('li', t.name === this.current?.name ? 'active' : '', t.name);
        li.title = t.sql ?? t.name;
        li.addEventListener('click', () => void this.select(t.name));
        li.addEventListener('contextmenu', (e) => { e.preventDefault(); this.tableMenu(t, e.clientX, e.clientY); });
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
    if (this.detail.open) setTimeout(() => { this.syncDetail(); void this.detail.refresh(); }, 50);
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

  /** Runs an action, showing errors as toasts (with a retry for FK failures). */
  async guard(f: () => Promise<unknown>): Promise<void> {
    try { await f(); }
    catch (e) {
      const msg = (e as Error).message;
      if (/FOREIGN KEY constraint failed/i.test(msg)) {
        this.toast(`${msg}. Other rows still reference this data.`, 'error', {
          label: 'Defer foreign keys & retry',
          run: async () => { await call('setPragma', { name: 'defer_foreign_keys', value: '1' }); await this.guard(f); },
        });
      } else this.toast(msg);
    }
  }

  syncDetail() {
    if (!this.detail.open || !this.current) return;
    this.detail.show(this.current.name, this.grid.row(this.grid.focus.row)?.key ?? null);
  }

  // ---- schema editing ---------------------------------------------------------

  async newTable() {
    const v = await dialog({
      title: 'New table',
      fields: [
        { name: 'name', label: 'Name', placeholder: 'my_table' },
        { name: 'body', label: 'Columns and constraints', kind: 'textarea', value: 'id INTEGER PRIMARY KEY,\nname TEXT NOT NULL,\ncreated_at TEXT DEFAULT CURRENT_TIMESTAMP', hint: 'One definition per line, comma-separated, as in CREATE TABLE.' },
      ],
      ok: 'Create',
    });
    if (!v) return;
    await call('createTable', { name: v.name.trim(), body: v.body });
    await this.select(v.name.trim());
  }

  tableMenu(t: TableInfo, x: number, y: number) {
    const ro = this.info.readonly;
    contextMenu(x, y, [
      { label: 'Copy name', action: () => void navigator.clipboard.writeText(t.name) },
      { label: 'Copy CREATE statement', action: () => void navigator.clipboard.writeText(t.sql ?? '') },
      '-',
      { label: 'Rename…', disabled: ro || t.type !== 'table', action: () => void this.guard(async () => {
        const v = await dialog({ title: `Rename ${t.name}`, fields: [{ name: 'to', label: 'New name', value: t.name }], ok: 'Rename' });
        if (v && v.to.trim() && v.to !== t.name) await call('renameTable', { name: t.name, to: v.to.trim() });
      }) },
      { label: `Drop ${t.type}…`, danger: true, disabled: ro || t.type !== 'table', action: () => void this.guard(async () => {
        const v = await dialog({ title: `Drop table ${t.name}?`, message: 'The table and all its rows are removed. You can undo this until you save.', ok: 'Drop', danger: true });
        if (v) await call('dropTable', { name: t.name });
      }) },
    ]);
  }

  columnMenu(c: number, x: number, y: number) {
    const t = this.current;
    const col = t?.columns[c];
    if (!t || !col) return;
    const ro = !!this.info.readonly || t.type !== 'table';
    contextMenu(x, y, [
      { label: 'Sort ascending', action: () => { this.sort = { column: col.name, dir: 'asc' }; void this.reload(false); } },
      { label: 'Sort descending', action: () => { this.sort = { column: col.name, dir: 'desc' }; void this.reload(false); } },
      { label: 'Copy column name', action: () => void navigator.clipboard.writeText(col.name) },
      '-',
      { label: 'Edit column…', disabled: ro, action: () => void this.guard(() => this.editColumn(t.name, col.name)) },
      { label: 'Add column…', disabled: ro, action: () => void this.guard(() => this.addColumn(t.name)) },
      { label: 'Drop column…', danger: true, disabled: ro, action: () => void this.guard(async () => {
        const v = await dialog({ title: `Drop column ${col.name}?`, message: 'Its data is removed. Indexes on it are dropped too. You can undo until you save.', ok: 'Drop', danger: true });
        if (v) await call('dropColumn', { table: t.name, column: col.name });
      }) },
    ]);
  }

  async editColumn(table: string, column: string) {
    const defs = await call('columnDefs', { table });
    const def = defs.find((d) => d.name === column)?.def ?? '';
    const v = await dialog({
      title: `Edit column ${column}`,
      fields: [
        { name: 'name', label: 'Name', value: column },
        { name: 'def', label: 'Type and constraints', value: def, placeholder: 'TEXT NOT NULL DEFAULT \'\'', hint: 'Changing anything but the name rebuilds the table (data, indexes and triggers are kept).' },
      ],
      ok: 'Apply',
    });
    if (!v) return;
    await call('editColumn', { table, column, name: v.name.trim(), def: v.def });
  }

  async addColumn(table: string) {
    const v = await dialog({
      title: `Add column to ${table}`,
      fields: [
        { name: 'name', label: 'Name' },
        { name: 'def', label: 'Type and constraints', value: 'TEXT', hint: 'e.g. INTEGER NOT NULL DEFAULT 0, TEXT REFERENCES users(id)' },
      ],
      ok: 'Add',
    });
    if (!v || !v.name.trim()) return;
    await call('addColumn', { table, name: v.name.trim(), def: v.def.trim() });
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

  toast(msg: string, kind: 'error' | 'info' = 'error', action?: { label: string; run(): Promise<void> }) {
    const t = el('div', `toast-item ${kind}`, msg);
    t.addEventListener('click', () => t.remove());
    if (action) {
      const b = el('button', 'primary', action.label);
      b.addEventListener('click', (e) => { e.stopPropagation(); t.remove(); void action.run(); });
      t.append(el('br'), b);
    }
    this.toastEl.append(t);
    setTimeout(() => t.remove(), action ? 15000 : kind === 'error' ? 8000 : 3000);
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
