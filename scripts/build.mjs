import { existsSync } from 'node:fs';
// Production build: src/main.tsx -> dist/app.js + dist/app.css, public/* -> dist/*
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

export const options = {
  entryPoints: { app: path.join(root, 'src/main.tsx') },
  outdir: dist,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  charset: 'utf8', // Қазақ әріптері өзгертілмей қалуы үшін (UTF-8)
  loader: { '.woff2': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
};

/** Орындау worker-і (браузер режимі): classic worker, importScripts арқылы Pyodide мен sql.js жүктейді. */
export const workerOptions = {
  entryPoints: { 'run-worker': path.join(root, 'src/runner-browser/worker.ts') },
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'es2022',
  charset: 'utf8',
  logLevel: 'info',
};

/** Pyodide (Python) және sql.js (SQLite) файлдарын dist/ ішіне көшіреді: CDN-сыз, өз серверден беріледі. */
export async function copyRuntimes() {
  const py = path.join(root, 'node_modules/pyodide');
  if (existsSync(py)) {
    await mkdir(path.join(dist, 'pyodide'), { recursive: true });
    for (const f of ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']) await cp(path.join(py, f), path.join(dist, 'pyodide', f));
  } else console.warn('⚠ pyodide орнатылмаған: браузерде Python жұмыс істемейді (npm install)');
  const sq = path.join(root, 'node_modules/sql.js/dist');
  if (existsSync(sq)) {
    await mkdir(path.join(dist, 'sqljs'), { recursive: true });
    for (const f of ['sql-wasm.js', 'sql-wasm.wasm']) await cp(path.join(sq, f), path.join(dist, 'sqljs', f));
  } else console.warn('⚠ sql.js орнатылмаған: браузерде SQL жұмыс істемейді (npm install)');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await build({ ...options, minify: true, sourcemap: true });
  await build({ ...workerOptions, minify: true, sourcemap: true });
  await copyRuntimes();
  await cp(path.join(root, 'public'), dist, { recursive: true });
  // Monaco орнатылған болса, оны жергілікті көшіреміз (CDN-сыз жұмыс істеу үшін).
  const monacoVs = path.join(root, 'node_modules/monaco-editor/min/vs');
  if (existsSync(monacoVs)) await cp(monacoVs, path.join(dist, 'vs'), { recursive: true });
  console.log('✔ dist/ дайын');
}
