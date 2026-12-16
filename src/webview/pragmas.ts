// Pragma editor modal: settings with inline editing, plus maintenance actions.
import { decodeBatch } from '../shared/columnar';
import { toText } from './format';
import { call } from './rpc';
import { el } from './ui';

const KIND_HELP = {
  connection: 'applies now, this session only',
  persistent: 'saved in the file (undoable)',
  idle: 'needs no unsaved changes',
  info: 'read-only',
};

export async function openPragmaEditor(onError: (m: string) => void) {
  const backdrop = el('div', 'modal-backdrop');
  const box = el('div', 'modal wide');
  const filter = el('input', 'pragma-filter');
  filter.placeholder = 'Filter pragmas…';
  const table = el('div', 'pragma-table');
  const output = el('pre', 'pragma-output');
  const actions = el('div', 'pragma-actions');
  for (const a of ['integrity_check', 'quick_check', 'foreign_key_check', 'optimize', 'analyze', 'vacuum']) {
    const b = el('button', '', a.replaceAll('_', ' '));
    b.addEventListener('click', async () => {
      output.textContent = `Running ${a}…`;
      try {
        const { columns, rows } = decodeBatch(await call('pragmaAction', { action: a }));
        output.textContent = rows.length
          ? [columns.map((c) => c.name).join('\t'), ...rows.slice(0, 500).map((r) => r.map((v) => toText(v)).join('\t'))].join('\n')
          : `${a}: no problems found`;
        await render();
      } catch (e) { output.textContent = (e as Error).message; }
    });
    actions.append(b);
  }
  const close = el('button', 'primary', 'Close');
  close.addEventListener('click', () => backdrop.remove());
  const bar = el('div', 'modal-buttons');
  bar.append(close);
  box.append(el('h2', '', 'Pragmas'), filter, table, el('div', 'section-label', 'Maintenance'), actions, output, bar);
  backdrop.append(box);
  document.body.append(backdrop);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) backdrop.remove(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') backdrop.remove(); });

  async function render() {
    const rows = await call('pragmas');
    const q = filter.value.trim().toLowerCase();
    table.replaceChildren();
    for (const p of rows.filter((r) => !q || r.name.includes(q))) {
      const row = el('div', 'pragma-row');
      const name = el('div', 'pragma-name', p.name);
      name.title = `${p.help}\n(${KIND_HELP[p.kind]})`;
      let input: HTMLInputElement | HTMLSelectElement;
      if (p.options) {
        input = el('select');
        for (const o of p.options) { const opt = el('option', '', o); opt.value = o; input.append(opt); }
        input.value = String(p.value).toLowerCase();
      } else {
        input = el('input');
        input.value = p.value === null ? '' : String(p.value);
      }
      input.disabled = p.kind === 'info';
      input.addEventListener('change', async () => {
        try { await call('setPragma', { name: p.name, value: input.value }); }
        catch (e) { onError((e as Error).message); }
        await render();
      });
      row.append(name, input, el('div', 'pragma-kind', KIND_HELP[p.kind]));
      table.append(row);
    }
  }
  filter.addEventListener('input', () => void render());
  try { await render(); } catch (e) { onError((e as Error).message); }
  filter.focus();
}
