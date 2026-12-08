/** Негізгі ағын ↔ орындау worker-і арасындағы хабарламалар. */
export interface RunFile { path: string; content: string }
export type BrowserLang = 'python' | 'javascript' | 'typescript' | 'sql';

export interface RunRequest {
  type: 'run';
  id: string;
  language: BrowserLang;
  entry: string;
  files: RunFile[];
  stdin: string;
  /** Python (Pyodide) және SQL (sql.js) файлдарының мекенжайлары, «/» белгісімен аяқталады. */
  pyodideBase: string;
  sqljsBase: string;
}

export type WorkerStatus = 'ok' | 'error' | 'compile_error' | 'internal_error';

export type WorkerMessage =
  | { type: 'phase'; id: string; phase: 'load' | 'compile' | 'run' }
  | { type: 'out'; id: string; stream: 'stdout' | 'stderr' | 'build'; chunk: string }
  | { type: 'done'; id: string; status: WorkerStatus; exitCode: number | null; message?: string };
