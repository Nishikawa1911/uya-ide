/**
 * JavaScript / TypeScript браузерде (бөлек worker ішінде, әр іске қосуға жаңа worker).
 * Жоба файлдары CommonJS модульдері ретінде жүктеледі: import/export және TypeScript типтері sucrase арқылы алынады.
 * Node.js-тің бір бөлігі ғана бар: console, process, fs.readFileSync(0) (stdin), readline, path, util.
 */
import { transform } from 'sucrase';
import { cleanStack, format, inspect } from './inspect';
import type { RunFile } from './protocol';

export interface JsIo { out(s: string): void; err(s: string): void; build(s: string): void }
export interface JsResult { status: 'ok' | 'error' | 'compile_error'; exitCode: number }

class ExitSignal { constructor(readonly code: number) {} }

const norm = (p: string): string => {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
};
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export async function runJs(entry: string, files: RunFile[], stdin: string, io: JsIo): Promise<JsResult> {
  const fs = new Map(files.map((f) => [norm(f.path), f.content]));
  const isTs = (p: string) => /\.(ts|mts|cts)$/i.test(p);
  const compile = (path: string): string => transform(fs.get(path)!, {
    transforms: isTs(path) ? ['typescript', 'imports'] : ['imports'], filePath: path, production: true,
  }).code;

  // Кіру файлын алдын ала түрлендіреміз: синтаксис қатесі — «компиляция қатесі», код іске қосылмайды.
  let entryCode: string;
  try { entryCode = compile(entry); } catch (e) {
    io.build(`${entry}: ${(e as Error).message}\n`);
    return { status: 'compile_error', exitCode: 1 };
  }
  if (isTs(entry)) io.build('TypeScript: типтер тексерілмейді (браузер режимі), код тек JavaScript-ке түрлендіріледі.\n');

  // ── stdin ──
  const stdinLines = stdin.length ? stdin.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
  let lineIdx = 0;
  const nextLine = (): string | null => (lineIdx < stdinLines.length ? stdinLines[lineIdx++] : null);

  // ── таймерлер: оқиғалар циклі бос болғанда бағдарлама аяқталады (Node.js сияқты) ──
  const realSetTimeout = self.setTimeout.bind(self);
  const realClearTimeout = self.clearTimeout.bind(self);
  const pending = new Set<number>();
  let finished: { code: number } | null = null;
  let failure: unknown = null;
  const fail = (e: unknown) => {
    if (finished) return;
    if (e instanceof ExitSignal) { finished = { code: e.code }; return; }
    failure = e; finished = { code: 1 };
  };
  const guard = (fn: () => unknown) => {
    if (finished) return;
    try { const r = fn(); if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(undefined, fail); } catch (e) { fail(e); }
  };
  const setTimeout_ = (fn: (...a: unknown[]) => unknown, ms = 0, ...args: unknown[]) => {
    const id = realSetTimeout(() => { pending.delete(id); guard(() => fn(...args)); }, ms);
    pending.add(id); return id;
  };
  const clearTimeout_ = (id: number) => { pending.delete(id); realClearTimeout(id); };
  const realSetInterval = self.setInterval.bind(self);
  const realClearInterval = self.clearInterval.bind(self);
  const setInterval_ = (fn: (...a: unknown[]) => unknown, ms = 0, ...args: unknown[]) => {
    const id = realSetInterval(() => guard(() => fn(...args)), Math.max(ms, 1));
    pending.add(id); return id;
  };
  const clearInterval_ = (id: number) => { pending.delete(id); realClearInterval(id); };

  // ── console / process ──
  const write = (s: string) => io.out(s);
  const writeErr = (s: string) => io.err(s);
  const counts = new Map<string, number>();
  const timers = new Map<string, number>();
  const console_ = {
    log: (...a: unknown[]) => write(format(a) + '\n'), info: (...a: unknown[]) => write(format(a) + '\n'), debug: (...a: unknown[]) => write(format(a) + '\n'),
    error: (...a: unknown[]) => writeErr(format(a) + '\n'), warn: (...a: unknown[]) => writeErr(format(a) + '\n'), trace: (...a: unknown[]) => writeErr('Trace: ' + format(a) + '\n'),
    dir: (o: unknown) => write(inspect(o, 2, new Set(), false) + '\n'), table: (o: unknown) => write(inspect(o, 2, new Set(), false) + '\n'),
    assert: (c: unknown, ...a: unknown[]) => { if (!c) writeErr('Assertion failed' + (a.length ? ': ' + format(a) : '') + '\n'); },
    count: (l = 'default') => { const n = (counts.get(l) ?? 0) + 1; counts.set(l, n); write(`${l}: ${n}\n`); },
    time: (l = 'default') => { timers.set(l, performance.now()); },
    timeEnd: (l = 'default') => { const s = timers.get(l); if (s != null) write(`${l}: ${(performance.now() - s).toFixed(3)}ms\n`); timers.delete(l); },
    group: () => {}, groupEnd: () => {},
  };
  const stdinListeners: Record<string, Array<(x?: string) => void>> = {};
  const process_ = {
    argv: ['node', '/work/' + entry], env: {} as Record<string, string>, platform: 'browser', version: 'v22', versions: {},
    exitCode: undefined as number | undefined,
    exit(code?: number) { throw new ExitSignal(code ?? process_.exitCode ?? 0); },
    cwd: () => '/work', hrtime: Object.assign(() => [0, 0], { bigint: () => BigInt(Math.round(performance.now() * 1e6)) }),
    nextTick: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => queueMicrotask(() => guard(() => fn(...a))),
    stdout: { write: (s: unknown) => { write(String(s)); return true; }, isTTY: false },
    stderr: { write: (s: unknown) => { writeErr(String(s)); return true; }, isTTY: false },
    stdin: {
      setEncoding() {}, resume() {}, pause() {},
      on(ev: string, cb: (x?: string) => void) {
        (stdinListeners[ev] ??= []).push(cb);
        if (ev === 'data' || ev === 'end') setTimeout_(() => {
          if (ev === 'data' && lineIdx === 0 && stdin.length) { lineIdx = stdinLines.length; cb(stdin); }
          if (ev === 'end') cb();
        });
        return process_.stdin;
      },
    },
    on() { return process_; },
  };

  // ── кірістірілген модульдер ──
  const readFileSync = (p: unknown, enc?: unknown) => {
    if (p === 0 || p === '/dev/stdin') { lineIdx = stdinLines.length; return stdin; }
    const key = norm(String(p).replace(/^\/work\//, ''));
    const c = fs.get(key);
    if (c == null) { const e = new Error(`ENOENT: no such file or directory, open '${String(p)}'`); (e as Error & { code: string }).code = 'ENOENT'; throw e; }
    void enc; return c;
  };
  const createInterface = () => {
    const listeners: Record<string, Array<(x?: string) => void>> = {};
    let closed = false; let started = false;
    const emitAll = () => {
      if (started) return; started = true;
      setTimeout_(() => {
        let l: string | null;
        while (!closed && !finished && (l = nextLine()) !== null) for (const cb of listeners.line ?? []) cb(l);
        if (!closed) { closed = true; for (const cb of listeners.close ?? []) cb(); }
      });
    };
    const rl = {
      on(ev: string, cb: (x?: string) => void) { (listeners[ev] ??= []).push(cb); if (ev === 'line') emitAll(); return rl; },
      once(ev: string, cb: (x?: string) => void) { return rl.on(ev, cb); },
      question(q: string, cb: (a: string) => void) { write(q); setTimeout_(() => cb(nextLine() ?? '')); },
      close() { if (!closed) { closed = true; for (const cb of listeners.close ?? []) cb(); } },
      setPrompt() {}, prompt() {},
      async *[Symbol.asyncIterator]() { let l: string | null; while ((l = nextLine()) !== null) yield l; },
    };
    return rl;
  };
  const pathMod = {
    sep: '/', join: (...p: string[]) => norm(p.join('/')), dirname: (p: string) => dirOf(p) || '.',
    basename: (p: string, ext?: string) => { const b = p.split('/').pop() ?? ''; return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b; },
    extname: (p: string) => /\.[^./]*$/.exec(p)?.[0] ?? '', resolve: (...p: string[]) => '/' + norm(['work', ...p].join('/')), normalize: norm,
  };
  const builtins: Record<string, unknown> = {
    fs: { readFileSync, existsSync: (p: string) => fs.has(norm(String(p).replace(/^\/work\//, ''))) },
    readline: { createInterface }, path: pathMod, util: { format: (...a: unknown[]) => format(a), inspect: (o: unknown) => inspect(o, 2, new Set(), false) },
    process: process_,
  };

  // ── модульдер жүйесі ──
  interface Mod { exports: unknown; loaded: boolean }
  const cache = new Map<string, Mod>();
  const resolve = (from: string, spec: string): string | null => {
    const base = spec.startsWith('/') ? norm(spec.replace(/^\/work\//, '')) : norm((dirOf(from) ? dirOf(from) + '/' : '') + spec);
    const cand = [base, base + '.ts', base + '.js', base + '.mjs', base + '.cjs', base + '.json', base + '/index.ts', base + '/index.js'];
    if (/\.js$/.test(base)) cand.push(base.replace(/\.js$/, '.ts'));
    return cand.find((c) => fs.has(c)) ?? null;
  };
  const makeRequire = (from: string) => (spec: string): unknown => {
    const bare = spec.replace(/^node:/, '');
    if (!spec.startsWith('.') && !spec.startsWith('/')) {
      if (bare in builtins) return builtins[bare];
      throw new Error(`Cannot find module '${spec}': браузер режимінде тек жоба файлдары және fs, readline, path, util модульдері бар`);
    }
    const path = resolve(from, spec);
    if (!path) throw new Error(`Cannot find module '${spec}' (${from} файлынан)`);
    return load(path);
  };
  const wrap = (path: string, code: string, async = false) =>
    (0, eval)(`(${async ? 'async ' : ''}function (exports, require, module, __filename, __dirname, console, process, setTimeout, setInterval, clearTimeout, clearInterval, setImmediate, prompt) {${code}\n})\n//# sourceURL=uya:///${path}`);
  const globalsFor = (path: string, mod: Mod) => [mod.exports, makeRequire(path), mod, '/work/' + path, '/work/' + (dirOf(path) || ''), console_, process_,
    setTimeout_, setInterval_, clearTimeout_, clearInterval_, (fn: () => unknown) => setTimeout_(fn, 0), prompt_];
  const load = (path: string): unknown => {
    const hit = cache.get(path);
    if (hit) return hit.exports;
    const mod: Mod = { exports: {}, loaded: false };
    cache.set(path, mod);
    if (path.endsWith('.json')) { mod.exports = JSON.parse(fs.get(path)!); return mod.exports; }
    const fn = wrap(path, compile(path));
    fn.apply(undefined, globalsFor(path, mod));
    mod.loaded = true;
    return mod.exports;
  };
  const prompt_ = (msg?: string) => { if (msg) write(String(msg)); return nextLine(); };

  // Ғаламдық console/process/таймерлер де біздікі (worker әр іске қосудан кейін жойылады).
  Object.assign(self, { console: console_, process: process_, setTimeout: setTimeout_, setInterval: setInterval_, clearTimeout: clearTimeout_, clearInterval: clearInterval_, prompt: prompt_ });
  self.addEventListener('unhandledrejection', (ev) => { ev.preventDefault(); fail(ev.reason); });
  self.addEventListener('error', (ev) => { ev.preventDefault(); fail(ev.error ?? new Error(ev.message)); });

  try {
    const mod: Mod = { exports: {}, loaded: false };
    cache.set(entry, mod);
    const fn = wrap(entry, entryCode, true);
    await fn.apply(undefined, globalsFor(entry, mod));
  } catch (e) { fail(e); }

  // Оқиғалар циклі: күтілетін таймерлер біткенше немесе process.exit шақырылғанша
  while (!finished && pending.size > 0) await new Promise((r) => realSetTimeout(r, 5));
  await new Promise((r) => realSetTimeout(r, 0));

  if (failure != null) {
    writeErr((failure instanceof Error ? cleanStack(failure) : 'Uncaught ' + inspect(failure, 2, new Set(), false)) + '\n');
    return { status: 'error', exitCode: 1 };
  }
  const code = finished ? (finished as { code: number }).code : (process_.exitCode ?? 0);
  return { status: code === 0 ? 'ok' : 'error', exitCode: code };
}
