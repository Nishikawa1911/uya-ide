/**
 * Браузер режимі (серверде runner жоқ): код пайдаланушының өз браузерінде, бөлек Web Worker ішінде орындалады.
 * Серверлік API-мен бірдей пішін (RunView + оқиғалар), сондықтан терминал мен күй жолағы өзгеріссіз жұмыс істейді.
 * Тоқтату, уақыт шегі және шығыс шегі — worker-ді жою (terminate) арқылы.
 */
import type { RunEventOut, RunStatus, RunView } from '../api/types';
import type { BrowserLang, RunFile, RunRequest, WorkerMessage } from './protocol';

export interface RunBundle { mode: 'file' | 'project' | 'sql'; entry: string; language: string; files: RunFile[]; stdin?: string }

const TIMEOUT_SEC: Record<BrowserLang, number> = { python: 20, javascript: 10, typescript: 10, sql: 10 };
const OUTPUT_LIMIT = 200_000;
const FINAL = new Set<RunStatus>(['ok', 'error', 'compile_error', 'timeout', 'killed', 'memory_limit', 'output_limit', 'internal_error']);

interface Live { view: RunView; events: RunEventOut[]; size: number; worker: Worker; kind: 'js' | 'py' | 'sql'; timer: number | null; started: number }

const cfg = () => (window as unknown as { __UYA_CONFIG__?: { pyodideBase?: string; sqljsBase?: string; runWorker?: string } }).__UYA_CONFIG__ ?? {};
const abs = (u: string) => new URL(u.endsWith('/') ? u : u + '/', location.href).href;

class BrowserRunner {
  private warm: { py: Worker | null; sql: Worker | null } = { py: null, sql: null };
  private live = new Map<string, Live>();
  private seq = 0;

  private spawn(): Worker { return new Worker(cfg().runWorker ?? '/run-worker.js'); }

  private workerFor(kind: Live['kind']): Worker {
    if (kind === 'js') return this.spawn(); // JS әр іске қосуда таза worker-де (ғаламдық күй қалмайды)
    return (this.warm[kind] ??= this.spawn());
  }

  start(projectId: string, b: RunBundle): RunView {
    const id = `b${Date.now().toString(36)}${(++this.seq).toString(36)}`;
    const lang = b.language as BrowserLang;
    const kind: Live['kind'] = lang === 'python' ? 'py' : lang === 'sql' ? 'sql' : 'js';
    const now = new Date().toISOString();
    const view: RunView = {
      id, projectId, userId: null, mode: b.mode, entryPath: b.entry, language: b.language, status: 'running', phase: null,
      exitCode: null, signal: null, durationMs: null, truncated: false, message: null, createdAt: now, startedAt: now, finishedAt: null,
    };
    const worker = this.workerFor(kind);
    const l: Live = { view, events: [], size: 0, worker, kind, timer: null, started: performance.now() };
    this.live.set(id, l);

    worker.onmessage = (ev: MessageEvent<WorkerMessage>) => {
      const m = ev.data;
      if (!m || m.id !== id || FINAL.has(l.view.status)) return;
      if (m.type === 'phase') {
        l.view = { ...l.view, phase: m.phase };
        if (m.phase !== 'load' && l.timer == null) {
          l.started = performance.now();
          l.timer = window.setTimeout(() => this.finish(l, 'timeout', null, `${TIMEOUT_SEC[lang]} с`, true), TIMEOUT_SEC[lang] * 1000);
        }
      } else if (m.type === 'out') {
        l.size += m.chunk.length;
        if (l.size > OUTPUT_LIMIT) { this.finish(l, 'output_limit', null, null, true); return; }
        l.events.push({ n: l.events.length + 1, stream: m.stream, chunk: m.chunk });
      } else if (m.type === 'done') {
        if (m.message === 'output_limit') { this.finish(l, 'output_limit', null, null, true); return; }
        if (m.status === 'internal_error' && m.message) l.events.push({ n: l.events.length + 1, stream: 'stderr', chunk: m.message + '\n' });
        this.finish(l, m.status, m.exitCode, m.status === 'internal_error' ? 'browser_error' : null, kind === 'js');
      }
    };
    worker.onerror = (ev) => {
      ev.preventDefault();
      l.events.push({ n: l.events.length + 1, stream: 'stderr', chunk: (ev.message || 'Орындау ортасы жүктелмеді') + '\n' });
      this.finish(l, 'internal_error', null, 'browser_error', true);
    };

    const req: RunRequest = {
      type: 'run', id, language: lang, entry: b.entry, files: b.files, stdin: b.stdin ?? '',
      pyodideBase: abs(cfg().pyodideBase ?? '/pyodide/'), sqljsBase: abs(cfg().sqljsBase ?? '/sqljs/'),
    };
    worker.postMessage(req);
    return { ...view };
  }

  private finish(l: Live, status: RunStatus, exitCode: number | null, message: string | null, kill: boolean) {
    if (FINAL.has(l.view.status)) return;
    if (l.timer != null) window.clearTimeout(l.timer);
    if (kill) {
      l.worker.terminate();
      if (l.kind !== 'js' && this.warm[l.kind] === l.worker) this.warm[l.kind] = null;
    }
    const now = new Date().toISOString();
    l.view = {
      ...l.view, status, exitCode, message, finishedAt: now, truncated: status === 'output_limit',
      durationMs: Math.round(performance.now() - l.started),
    };
  }

  poll(id: string, after: number): { run: RunView; events: RunEventOut[]; next: number } {
    const l = this.live.get(id);
    if (!l) throw new Error('run.not_found');
    const events = l.events.filter((e) => e.n > after);
    const res = { run: { ...l.view }, events, next: l.events.length };
    if (FINAL.has(l.view.status)) window.setTimeout(() => this.live.delete(id), 60_000);
    return res;
  }

  cancel(id: string): void {
    const l = this.live.get(id);
    if (l) this.finish(l, 'killed', null, null, true);
  }
}

export const browserRunner = new BrowserRunner();
