// Small UI primitives: element helper, modal dialogs, context menus.

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export interface Field {
  name: string;
  label: string;
  value?: string;
  kind?: 'text' | 'textarea' | 'select';
  options?: string[];
  placeholder?: string;
  hint?: string;
}

/** Modal form. Resolves with field values, or null when cancelled. */
export function dialog(opts: { title: string; message?: string; fields?: Field[]; ok?: string; danger?: boolean }): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const backdrop = el('div', 'modal-backdrop');
    const box = el('form', 'modal');
    box.append(el('h2', '', opts.title));
    if (opts.message) box.append(el('p', 'modal-message', opts.message));
    const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
    for (const f of opts.fields ?? []) {
      const label = el('label', 'field');
      label.append(el('span', 'field-label', f.label));
      let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      if (f.kind === 'select') {
        input = el('select');
        for (const o of f.options ?? []) { const opt = el('option', '', o); opt.value = o; input.append(opt); }
      } else if (f.kind === 'textarea') {
        input = el('textarea');
        input.rows = 6;
        input.spellcheck = false;
      } else {
        input = el('input');
        input.spellcheck = false;
      }
      input.value = f.value ?? '';
      if (f.placeholder && 'placeholder' in input) input.placeholder = f.placeholder;
      inputs.set(f.name, input);
      label.append(input);
      if (f.hint) label.append(el('span', 'field-hint', f.hint));
      box.append(label);
    }
    const bar = el('div', 'modal-buttons');
    const cancel = el('button', '', 'Cancel');
    cancel.type = 'button';
    const ok = el('button', opts.danger ? 'danger' : 'primary', opts.ok ?? 'OK');
    ok.type = 'submit';
    bar.append(cancel, ok);
    box.append(bar);
    backdrop.append(box);
    document.body.append(backdrop);
    const close = (v: Record<string, string> | null) => { backdrop.remove(); prevFocus?.focus(); resolve(v); };
    cancel.addEventListener('click', () => close(null));
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(null); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); box.requestSubmit(); }
    });
    box.addEventListener('submit', (e) => { e.preventDefault(); close(Object.fromEntries([...inputs].map(([k, v]) => [k, v.value]))); });
    (inputs.values().next().value ?? ok).focus();
    const first = inputs.values().next().value;
    if (first instanceof HTMLInputElement) first.select();
  });
}

export interface MenuItem { label: string; action: () => void; disabled?: boolean; danger?: boolean }

export function contextMenu(x: number, y: number, items: (MenuItem | '-')[]) {
  document.querySelector('.menu')?.remove();
  const menu = el('div', 'menu');
  for (const it of items) {
    if (it === '-') { menu.append(el('div', 'menu-sep')); continue; }
    const b = el('button', `menu-item${it.danger ? ' danger' : ''}`, it.label);
    b.disabled = !!it.disabled;
    b.addEventListener('click', () => { menu.remove(); it.action(); });
    menu.append(b);
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 4)}px`;
  const away = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
    if (e.target instanceof Node && menu.contains(e.target)) return;
    menu.remove();
    removeEventListener('mousedown', away, true);
    removeEventListener('keydown', away, true);
    removeEventListener('blur', away);
  };
  addEventListener('mousedown', away, true);
  addEventListener('keydown', away, true);
  addEventListener('blur', away);
}
