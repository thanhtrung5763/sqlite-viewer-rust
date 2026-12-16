// Row detail panel: every column of one row as an editable field. Foreign key
// columns can expand the referenced row inline (recursively) and edit it too.
import { decodeBatch, toWire, type Cell, type WireValue } from '../shared/columnar';
import type { TableInfo } from '../shared/schema';
import { display, toText } from './format';
import { parseInput } from './parse';
import { call } from './rpc';
import { el } from './ui';

export interface DetailHooks {
  tables(): TableInfo[];
  readonly(): boolean;
  /** Called after an edit was saved to the database. */
  changed(): void;
  error(msg: string): void;
}

const MAX_DEPTH = 4;

export class DetailPanel {
  readonly root = el('aside', 'detail');
  private body = el('div', 'detail-body');
  private header = el('div', 'detail-header');
  private target: { table: string; key: WireValue[] } | null = null;
  /** Expanded foreign keys (table/key/column), kept across refreshes so edits don't collapse them. */
  private expanded = new Set<string>();

  constructor(private hooks: DetailHooks) {
    const close = el('button', 'icon', '×');
    close.title = 'Close details';
    close.addEventListener('click', () => this.toggle(false));
    const top = el('div', 'detail-top');
    top.append(this.header, close);
    this.root.append(top, this.body);
    this.root.hidden = true;
  }

  get open() { return !this.root.hidden; }

  toggle(show = this.root.hidden) {
    this.root.hidden = !show;
    if (show) void this.refresh();
  }

  show(table: string, key: WireValue[] | null) {
    this.target = key ? { table, key } : null;
    if (this.open) void this.refresh();
  }

  async refresh() {
    if (!this.target) {
      this.header.textContent = 'No row selected';
      this.body.replaceChildren(el('p', 'muted', 'Select a row in a table to see all of its fields.'));
      return;
    }
    const { table, key } = this.target;
    this.header.textContent = `${table} · ${key.map((k) => toText(k as Cell)).join(', ')}`;
    try {
      this.body.replaceChildren(await this.form(table, key, 0));
    } catch (e) {
      this.body.replaceChildren(el('p', 'muted', (e as Error).message));
    }
  }

  private async form(table: string, key: WireValue[], depth: number): Promise<HTMLElement> {
    const t = this.hooks.tables().find((x) => x.name === table);
    if (!t) throw new Error(`No such table: ${table}`);
    const { columns, rows } = decodeBatch(await call('getRow', { table, key }));
    if (!rows.length) throw new Error('The row no longer exists.');
    const offset = columns[0]?.name === '__rowid__' ? 1 : 0;
    const wrap = el('div', 'form');
    const pending: Promise<unknown>[] = [];
    t.columns.forEach((col, i) => {
      const value = rows[0][i + offset];
      const field = el('div', 'form-field');
      const label = el('div', 'form-label');
      label.append(el('span', 'form-name', col.name), el('span', 'form-type', [col.type, col.pk ? 'PK' : '', col.notnull ? 'NOT NULL' : ''].filter(Boolean).join(' · ')));
      const fk = t.foreignKeys.find((f) => f.from.length === 1 && f.from[0] === col.name);
      const tools = el('span', 'form-tools');
      const openBtn = el('button', 'icon', '↗');
      openBtn.title = 'Open in an editor tab';
      openBtn.addEventListener('click', () => void call('openCell', { table, column: col.name, value: toWire(value), type: col.type }).catch((e: Error) => this.hooks.error(e.message)));
      tools.append(openBtn);
      label.append(tools);
      field.append(label);

      const generated = col.hidden === 2 || col.hidden === 3;
      const editable = !this.hooks.readonly() && !generated;
      if (value instanceof Uint8Array) {
        const pre = el('pre', 'form-blob', `${value.length.toLocaleString()} bytes\n${toText(value.slice(0, 256)).replace(/(..)/g, '$1 ').replace(/(.{48})/g, '$1\n')}${value.length > 256 ? '…' : ''}`);
        field.append(pre);
      } else {
        const input = el('textarea', 'form-input');
        input.value = toText(value);
        input.placeholder = value === null ? 'NULL' : '';
        input.readOnly = !editable;
        input.rows = Math.min(12, Math.max(1, input.value.split('\n').length, Math.ceil(input.value.length / 60)));
        if (generated) input.title = 'Generated column';
        const commit = async () => {
          if (input.value === toText(value)) return;
          try {
            await call('setCells', { table, keys: [key], column: col.name, value: parseInput(input.value, col.type, value) });
            this.hooks.changed();
          } catch (e) { this.hooks.error((e as Error).message); input.value = toText(value); }
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); input.blur(); }
          if (e.key === 'Escape') { input.value = toText(value); input.blur(); }
        });
        input.addEventListener('change', () => void commit());
        field.append(input);
        if (editable && value !== null && !col.notnull) {
          const nullBtn = el('button', 'icon', '∅');
          nullBtn.title = 'Set to NULL';
          nullBtn.addEventListener('click', async () => {
            try { await call('setCells', { table, keys: [key], column: col.name, value: null }); this.hooks.changed(); }
            catch (e) { this.hooks.error((e as Error).message); }
          });
          tools.prepend(nullBtn);
        }
      }
      if (fk && value !== null && depth < MAX_DEPTH) {
        const id = JSON.stringify([table, key, col.name]);
        const label = (open: boolean) => `${open ? '▾' : '▸'} ${fk.table} (${display(value).text})`;
        const toggle = el('button', 'fk-toggle', label(false));
        const slot = el('div', 'fk-slot');
        let loaded = false;
        const expand = async () => {
          const target = await call('fkTarget', { table, column: col.name, value: toWire(value) });
          slot.replaceChildren(target ? await this.form(target.table, target.key, depth + 1) : el('p', 'muted', 'Referenced row not found.'));
          loaded = true;
          slot.hidden = false;
          toggle.textContent = label(true);
        };
        toggle.addEventListener('click', async () => {
          try {
            if (!loaded) { await expand(); this.expanded.add(id); return; }
            slot.hidden = !slot.hidden;
            toggle.textContent = label(!slot.hidden);
            if (slot.hidden) this.expanded.delete(id); else this.expanded.add(id);
          } catch (e) { this.hooks.error((e as Error).message); }
        });
        field.append(toggle, slot);
        if (this.expanded.has(id)) pending.push(expand().catch(() => this.expanded.delete(id)));
      }
      wrap.append(field);
    });
    await Promise.all(pending);
    return wrap;
  }
}
