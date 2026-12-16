// Builds the Rust engine and copies it to dist/native/sqlite_studio.<platform>-<arch>.node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const target = process.env.NATIVE_TARGET; // e.g. aarch64-apple-darwin for cross builds
const args = ['build', '--release', '--manifest-path', path.join(root, 'native/Cargo.toml')];
if (target) args.push('--target', target);
execFileSync('cargo', args, { stdio: 'inherit' });
const outDir = path.join(root, 'native/target', target ?? '', 'release');
const lib = { darwin: 'libsqlite_studio_native.dylib', linux: 'libsqlite_studio_native.so', win32: 'sqlite_studio_native.dll' }[process.platform];
const platArch = process.env.NATIVE_PLATFORM_ARCH ?? `${process.platform}-${process.arch}`;
fs.mkdirSync(path.join(root, 'dist/native'), { recursive: true });
const dest = path.join(root, `dist/native/sqlite_studio.${platArch}.node`);
// Replace via a new inode: overwriting a loaded, code-signed dylib in place
// makes macOS kill the next process that loads it (SIGKILL, exit 137).
fs.rmSync(dest, { force: true });
fs.copyFileSync(path.join(outDir, lib), dest);
console.log(`native engine -> ${path.relative(root, dest)}`);
