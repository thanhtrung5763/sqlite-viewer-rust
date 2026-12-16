// Bundles the extension host code, the webview and the tests with esbuild.
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const argv = new Set(process.argv.slice(2));
const prod = argv.has('--production');
const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'warning', absWorkingDir: root };

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
  { ...common, entryPoints: ['src/webview/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022' },
  // VS Code for the Web runs extensions in a web worker (CommonJS, no Node APIs).
  // sql.js only touches fs/path/crypto when it detects Node, so stub them out.
  { ...common, entryPoints: ['src/web/extension.ts'], outfile: 'dist/web/extension.js', platform: 'browser', format: 'cjs', target: 'es2022', external: ['vscode'],
    alias: { fs: './scripts/empty.js', path: './scripts/empty.js', crypto: './scripts/empty.js' } },
];
if (argv.has('--tests')) {
  const tests = fs.readdirSync(path.join(root, 'test/unit')).filter((f) => f.endsWith('.test.ts'));
  builds.push({ ...common, entryPoints: tests.map((t) => `test/unit/${t}`), outdir: 'dist-test', platform: 'node', format: 'cjs', target: 'node20' });
}
if (!argv.has('--tests')) {
  builds.push({ ...common, entryPoints: [{ in: 'test/vscode/runTests.ts', out: 'runTests' }, { in: 'test/vscode/suite.ts', out: 'suite' }, { in: 'test/preview/server.ts', out: 'server' }], outdir: 'dist-test-vscode', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode', '@vscode/test-electron'] });
}

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.copyFileSync(path.join(root, 'src/webview/style.css'), path.join(root, 'dist/webview.css'));
// sql.js loads its WebAssembly binary from next to the bundle that includes it.
const wasm = path.join(root, 'node_modules/sql.js/dist/sql-wasm.wasm');
fs.copyFileSync(wasm, path.join(root, 'dist/sql-wasm.wasm'));
if (argv.has('--tests')) { fs.mkdirSync(path.join(root, 'dist-test'), { recursive: true }); fs.copyFileSync(wasm, path.join(root, 'dist-test/sql-wasm.wasm')); }
if (!fs.existsSync(path.join(root, 'dist/native'))) console.warn('dist/native missing: run `npm run build:native`');

if (argv.has('--watch')) {
  for (const b of builds) (await esbuild.context(b)).watch();
  console.log('watching…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
