/**
 * Орындау worker-і (classic worker, dist/run-worker.js). Пайдаланушы коды осында, негізгі беттен бөлек орындалады:
 * DOM, кук және сессияға қолжетімділігі жоқ; орта жүктелген соң желі API-лары (fetch, XHR, WebSocket…) өшіріледі.
 * Тоқтату және уақыт шегі — негізгі ағын worker-ді terminate() арқылы жояды.
 */
import { runJs } from './jsRun';
import { runSql, type SqlJs } from './sqlHarness';
import type { RunRequest, WorkerMessage } from './protocol';

declare function importScripts(...urls: string[]): void;
const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);
const OUTPUT_LIMIT = 250_000;

const NET_APIS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker', 'SharedWorker', 'BroadcastChannel', 'importScripts', 'indexedDB', 'caches', 'Request'];
let locked = false;
/** Орта жүктелгеннен кейін пайдаланушы коды желіге (оның ішінде сайттың өз API-ына кукимен) шыға алмауы үшін. */
function lockdown() {
  if (locked) return; locked = true;
  const g = self as unknown as Record<string, unknown>;
  for (let p: object | null = Object.getPrototypeOf(self); p; p = Object.getPrototypeOf(p)) {
    for (const k of NET_APIS) if (Object.prototype.hasOwnProperty.call(p, k)) { try { delete (p as Record<string, unknown>)[k]; } catch { /* ignore */ } }
  }
  for (const k of NET_APIS) {
    try { delete g[k]; } catch { /* ignore */ }
    try { Object.defineProperty(self, k, { value: undefined, writable: false, configurable: false }); } catch { /* ignore */ }
  }
}

function makeIo(id: string) {
  let total = 0; let over = false;
  const emit = (stream: 'stdout' | 'stderr' | 'build', chunk: string) => {
    if (over || !chunk) return;
    total += chunk.length;
    if (total > OUTPUT_LIMIT) { over = true; post({ type: 'done', id, status: 'error', exitCode: null, message: 'output_limit' }); return; }
    post({ type: 'out', id, stream, chunk });
  };
  return { out: (s: string) => emit('stdout', s), err: (s: string) => emit('stderr', s), build: (s: string) => emit('build', s), get over() { return over; } };
}

// ── Python (Pyodide) ──
interface Py {
  runPython(code: string): unknown;
  setStdout(o: { write(b: Uint8Array): number }): void;
  setStderr(o: { write(b: Uint8Array): number }): void;
  setStdin(o: { stdin(): string | undefined }): void;
  FS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void };
}
let pyodide: Py | null = null;
const DRIVER = String.raw`
import os, sys, runpy, traceback, shutil
_uya_paths = []
def __uya_reset():
    for name, m in list(sys.modules.items()):
        f = getattr(m, '__file__', None) or ''
        if f.startswith('/work/'):
            del sys.modules[name]
    for p in _uya_paths:
        while p in sys.path: sys.path.remove(p)
    _uya_paths.clear()
    shutil.rmtree('/work', ignore_errors=True)
    os.makedirs('/work', exist_ok=True)
    os.chdir('/work')
def __uya_run(entry):
    d = os.path.dirname(os.path.join('/work', entry))
    for p in (d, '/work'):
        sys.path.insert(0, p); _uya_paths.append(p)
    sys.argv = [entry]
    try:
        runpy.run_path(entry, run_name='__main__')
        return 0
    except SystemExit as e:
        c = e.code
        if c is None: return 0
        if isinstance(c, int): return c
        print(c, file=sys.stderr)
        return 1
    except BaseException:
        et, ev, tb = sys.exc_info()
        fr = [f for f in traceback.extract_tb(tb) if not (f.filename.startswith('<') or '/lib/python' in f.filename)]
        sys.stderr.write('Traceback (most recent call last):\n' + ''.join(traceback.format_list(fr)) + ''.join(traceback.format_exception_only(et, ev)))
        return 1
    finally:
        try:
            sys.stdout.flush(); sys.stderr.flush()
        except Exception:
            pass
`;

async function loadPython(base: string): Promise<Py> {
  if (pyodide) return pyodide;
  importScripts(base + 'pyodide.js');
  const loader = (self as unknown as { loadPyodide(o: { indexURL: string }): Promise<Py> }).loadPyodide;
  pyodide = await loader({ indexURL: base });
  pyodide.runPython(DRIVER);
  return pyodide;
}

async function runPython(req: RunRequest, io: ReturnType<typeof makeIo>) {
  const py = await loadPython(req.pyodideBase);
  lockdown();
  post({ type: 'phase', id: req.id, phase: 'run' });
  const outDec = new TextDecoder(); const errDec = new TextDecoder();
  py.setStdout({ write: (b) => { io.out(outDec.decode(b, { stream: true })); return b.length; } });
  py.setStderr({ write: (b) => { io.err(errDec.decode(b, { stream: true })); return b.length; } });
  let given = false;
  py.setStdin({ stdin: () => { if (given || !req.stdin) return undefined; given = true; return req.stdin; } });
  py.runPython('__uya_reset()');
  for (const f of req.files) {
    const full = '/work/' + f.path;
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
    py.FS.writeFile(full, f.content);
  }
  const code = Number(py.runPython(`__uya_run(${JSON.stringify(req.entry)})`));
  return { status: code === 0 ? 'ok' as const : 'error' as const, exitCode: code };
}

// ── SQL (sql.js) ──
let sqljs: SqlJs | null = null;
async function runSqlReq(req: RunRequest, io: ReturnType<typeof makeIo>) {
  if (!sqljs) {
    importScripts(req.sqljsBase + 'sql-wasm.js');
    const init = (self as unknown as { initSqlJs(o: { locateFile(f: string): string }): Promise<SqlJs> }).initSqlJs;
    sqljs = await init({ locateFile: (f) => req.sqljsBase + f });
  }
  lockdown();
  post({ type: 'phase', id: req.id, phase: 'run' });
  const script = req.files.find((f) => f.path === req.entry)?.content ?? '';
  const code = runSql(sqljs, script, (s) => io.out(s + '\n'), (s) => io.err(s + '\n'));
  return { status: code === 0 ? 'ok' as const : 'error' as const, exitCode: code };
}

self.onmessage = async (ev: MessageEvent<RunRequest>) => {
  const req = ev.data;
  if (!req || req.type !== 'run') return;
  const io = makeIo(req.id);
  try {
    let res: { status: 'ok' | 'error' | 'compile_error'; exitCode: number };
    if (req.language === 'python') {
      if (!pyodide) post({ type: 'phase', id: req.id, phase: 'load' });
      res = await runPython(req, io);
    } else if (req.language === 'sql') {
      if (!sqljs) post({ type: 'phase', id: req.id, phase: 'load' });
      res = await runSqlReq(req, io);
    } else {
      lockdown();
      post({ type: 'phase', id: req.id, phase: req.language === 'typescript' ? 'compile' : 'run' });
      res = await runJs(req.entry, req.files, req.stdin, { out: io.out, err: io.err, build: io.build });
    }
    if (!io.over) post({ type: 'done', id: req.id, status: res.status, exitCode: res.exitCode });
  } catch (e) {
    if (!io.over) post({ type: 'done', id: req.id, status: 'internal_error', exitCode: null, message: e instanceof Error ? e.message : String(e) });
  }
};
