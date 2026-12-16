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
if (!fs.existsSync(path.join(root, 'dist/native'))) console.warn('dist/native missing: run `npm run build:native`');

if (argv.has('--watch')) {
  for (const b of builds) (await esbuild.context(b)).watch();
  console.log('watching…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
