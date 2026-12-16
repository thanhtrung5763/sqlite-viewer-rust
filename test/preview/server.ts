// Dev harness: serves the webview in a normal browser, backed by the real
// DbSession over HTTP. Usage: npm run preview -- path/to/file.db [port]
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import { openNativeSession } from '../../src/core/nativeEngine';
import { createHandlers, dispatch } from '../../src/host/handlers';
import type { HostEvent } from '../../src/shared/protocol';

const file = path.resolve(process.argv[2] ?? '');
const port = Number(process.argv[3] ?? 5177);
const dist = path.resolve(__dirname, '../dist');
const session = openNativeSession(file, { distDir: dist });
const events: HostEvent[] = [];
const handlers = createHandlers(session, { fileName: path.basename(file), pageSize: () => 500, emit: (e) => events.push(e), pushEdit: () => {}, queryRowLimit: () => 10000,
  pickExportFile: async (name, format = 'csv') => ({ file: path.join(path.dirname(file), `${name}.export.${format}`), format }),
  exported: (rows, f) => console.log(`exported ${rows} rows to ${f}`),
  openText: async (content, language) => console.log(`openText(${language}): ${content.slice(0, 80)}`),
});

// Dark-theme stand-ins for the CSS variables VS Code injects into webviews.
const THEME = `--vscode-font-family:-apple-system,system-ui,sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Menlo,monospace;--vscode-editor-font-size:12px;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-sideBar-background:#252526;--vscode-panel-border:#3c3c3c;
--vscode-list-hoverBackground:#2a2d2e;--vscode-list-activeSelectionBackground:#04395e;--vscode-list-activeSelectionForeground:#fff;--vscode-list-inactiveSelectionBackground:#37373d;
--vscode-focusBorder:#007fd4;--vscode-input-background:#3c3c3c;--vscode-input-foreground:#ccc;--vscode-button-background:#0e639c;--vscode-button-foreground:#fff;--vscode-button-hoverBackground:#1177bb;
--vscode-button-secondaryBackground:#3a3d41;--vscode-button-secondaryForeground:#ccc;--vscode-button-secondaryHoverBackground:#45494e;--vscode-editorGroupHeader-tabsBackground:#252526;
--vscode-notifications-background:#252526;--vscode-notifications-foreground:#ccc;--vscode-widget-shadow:rgba(0,0,0,.36);--vscode-notificationsInfoIcon-foreground:#3794ff;`;

const SHIM = `
window.acquireVsCodeApi = () => ({
  getState: () => JSON.parse(sessionStorage.getItem('state') || 'null') ?? undefined,
  setState: (s) => sessionStorage.setItem('state', JSON.stringify(s)),
  postMessage: async (m) => {
    const r = await fetch('/rpc', { method: 'POST', body: JSON.stringify(m) });
    const type = r.headers.get('content-type');
    const body = type === 'application/octet-stream'
      ? { type: 'res', id: m.id, result: new Uint8Array(await r.arrayBuffer()) }
      : JSON.parse(await r.text(), (k, v) => (v && v.$u8 !== undefined ? Uint8Array.from(atob(v.$u8), (c) => c.charCodeAt(0)) : v));
    window.postMessage(body, '*');
    for (const event of (await (await fetch('/events')).json())) window.postMessage({ type: 'event', event }, '*');
  },
});`;

http.createServer(async (req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html');
    res.end(`<!DOCTYPE html><html><head><link rel="stylesheet" href="/webview.css"><style>:root{${THEME}}</style></head>
<body><div id="app"></div><script>${SHIM}</script><script src="/webview.js"></script></body></html>`);
  } else if (req.url === '/webview.js' || req.url === '/webview.css') {
    res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
    res.end(fs.readFileSync(path.join(dist, req.url)));
  } else if (req.url === '/events') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(events.splice(0)));
  } else if (req.url === '/rpc') {
    let body = '';
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    try {
      const result = await dispatch(handlers, m.method, m.args);
      if (result instanceof Uint8Array) { res.setHeader('content-type', 'application/octet-stream'); res.end(result); }
      else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ type: 'res', id: m.id, result }, (_k, v) => (v instanceof Uint8Array ? { $u8: Buffer.from(v).toString('base64') } : v)));
      }
    } catch (e) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ type: 'res', id: m.id, error: (e as Error).message }));
    }
  } else { res.statusCode = 404; res.end(); }
}).listen(port, '127.0.0.1', () => console.log(`preview: http://127.0.0.1:${port}  (${file})`));
