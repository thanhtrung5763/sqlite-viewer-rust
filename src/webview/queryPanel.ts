// SQL editor + results grid docked under the table grid.
import { decodeBatch } from '../shared/columnar';
import { Grid, type GridSource } from './grid';
import { call } from './rpc';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export class QueryPanel {
  readonly root = el('section', 'query-panel');
  private splitter = el('div', 'splitter');
  readonly input = el('textarea', 'query-input');
  private runBtn = el('button', 'primary', 'Run');
  private explainBtn = el('button', '', 'Explain');
  private cancelBtn = el('button', '', 'Cancel');
  private exportBtn = el('button', '', 'Export…');
  private status = el('span', 'query-status');
  readonly grid: Grid;
  private running = false;
  private lastSql = '';

  constructor(private hooks: { onError(msg: string): void; onChanged(): void; getState(): string; saveState(sql: string): void }) {
    this.grid = new Grid({ onError: (e) => hooks.onError(e.message) });
    this.input.placeholder = 'SELECT * FROM … — ⌘/Ctrl+Enter to run. Writes become undoable edits.';
    this.input.spellcheck = false;
    this.input.value = hooks.getState();
    this.input.addEventListener('input', () => hooks.saveState(this.input.value));
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void this.run(); }
    });
    this.runBtn.title = 'Run (⌘/Ctrl+Enter). Runs the selection if there is one.';
    this.explainBtn.title = 'EXPLAIN QUERY PLAN';
    this.cancelBtn.title = 'Interrupt the running statement';
    this.exportBtn.title = 'Export the full result of the last query';
    this.runBtn.addEventListener('click', () => void this.run());
    this.explainBtn.addEventListener('click', () => void this.run(true));
    this.cancelBtn.addEventListener('click', () => void call('cancel'));
    this.exportBtn.addEventListener('click', () => void this.exportResult());
    this.cancelBtn.disabled = true;
    this.exportBtn.disabled = true;
    const bar = el('div', 'query-bar');
    bar.append(this.runBtn, this.explainBtn, this.cancelBtn, this.exportBtn, this.status);
    const editor = el('div', 'query-editor');
    editor.append(this.input, bar);
    this.root.append(this.splitter, editor, this.grid.root);
    this.root.hidden = true;
    this.splitter.addEventListener('mousedown', (e) => this.drag(e));
  }

  toggle(show = this.root.hidden) {
    this.root.hidden = !show;
    if (show) this.input.focus();
  }

  private drag(e: MouseEvent) {
    e.preventDefault();
    const main = this.root.parentElement!;
    const move = (ev: MouseEvent) => {
      const rect = main.getBoundingClientRect();
      const h = Math.min(rect.height - 120, Math.max(140, rect.bottom - ev.clientY));
      this.root.style.height = `${h}px`;
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  private selectedSql() {
    const { selectionStart: a, selectionEnd: b, value } = this.input;
    return (a !== b ? value.slice(a, b) : value).trim();
  }

  async run(explain = false) {
    if (this.running) return;
    let sql = this.selectedSql();
    if (!sql) return;
    if (explain) sql = `EXPLAIN QUERY PLAN ${sql.replace(/^\s*EXPLAIN\s+(QUERY\s+PLAN\s+)?/i, '')}`;
    this.setRunning(true);
    try {
      const r = await call('runQuery', { sql });
      if (r.kind === 'rows') {
        const { columns, rows } = decodeBatch(r.batch);
        const source: GridSource = {
          columns: columns.map((c) => ({ name: c.name, type: c.type })),
          total: rows.length,
          keyset: false,
          fetch: async (offset, limit) => rows.slice(offset, offset + limit).map((cells) => ({ key: null, cells })),
        };
        this.grid.setSource(source, { emptyText: 'Query returned no rows' });
        this.lastSql = explain ? '' : sql;
        this.exportBtn.disabled = !this.lastSql;
        this.status.textContent = `${rows.length.toLocaleString()} row${rows.length === 1 ? '' : 's'}${r.truncated ? ' (limit reached — export for all rows)' : ''} · ${r.ms} ms`;
      } else {
        this.grid.setSource({ columns: [], total: 0, keyset: false, fetch: async () => [] }, { emptyText: `${r.changes.toLocaleString()} row${r.changes === 1 ? '' : 's'} changed` });
        this.status.textContent = `Done · ${r.changes.toLocaleString()} changed · ${r.ms} ms · undo with ⌘/Ctrl+Z, save to keep`;
        this.exportBtn.disabled = true;
        this.hooks.onChanged();
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (/interrupt/i.test(msg)) { this.status.textContent = 'Cancelled'; return; }
      this.status.textContent = '';
      this.hooks.onError(msg);
    } finally {
      this.setRunning(false);
    }
  }

  private setRunning(on: boolean) {
    this.running = on;
    this.runBtn.disabled = this.explainBtn.disabled = on;
    this.cancelBtn.disabled = !on;
    if (on) this.status.textContent = 'Running…';
  }

  async exportResult() {
    if (!this.lastSql) return;
    try { await call('export', { target: { sql: this.lastSql } }); } catch (e) { this.hooks.onError((e as Error).message); }
  }
}
