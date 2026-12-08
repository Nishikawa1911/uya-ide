/**
 * SQL ойын алаңы браузерде (sql.js, жадтағы SQLite). Серверлік runner-дегі Python харнесімен
 * (runner/languages.ts → SQL_HARNESS) бірдей шығыс пішімі: кесте, «OK, өзгерген қатарлар», қате мәтіні.
 */
const MAX_ROWS = 200;
const MAX_CELL = 200;
const SAFE_PRAGMAS = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'foreign_keys',
  'database_list', 'collation_list', 'function_list', 'compile_options', 'user_version']);

type Cell = number | string | Uint8Array | null;
interface Stmt { getSQL(): string; getColumnNames(): string[]; step(): boolean; get(): Cell[]; free(): boolean }
interface Db { iterateStatements(sql: string): Iterator<Stmt> & Iterable<Stmt>; getRowsModified(): number; close(): void; exec(sql: string): unknown }
export interface SqlJs { Database: new () => Db }

const hex = (b: Uint8Array) => Array.from(b.slice(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
function cell(v: Cell): string {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Uint8Array) return `x'${hex(v)}${v.length > 16 ? '…' : ''}'`;
  const s = String(v).replace(/\n/g, '↵');
  return s.length <= MAX_CELL ? s : s.slice(0, MAX_CELL) + '…';
}

export function renderTable(cols: string[], rows: Cell[][], truncated: boolean): string {
  const data = rows.map((r) => r.map(cell));
  const widths = cols.map((c, i) => Math.max(c.length, ...data.map((r) => r[i].length)));
  const line = (l: string, m: string, r: string) => l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
  const out = [line('┌', '┬', '┐'), '│' + cols.map((c, i) => ' ' + c.padEnd(widths[i]) + ' ').join('│') + '│', line('├', '┼', '┤')];
  for (const r of data) out.push('│' + r.map((v, i) => ' ' + v.padEnd(widths[i]) + ' ').join('│') + '│');
  out.push(line('└', '┴', '┘'));
  out.push(`(${rows.length} қатар${truncated ? ', шектелген' : ''})`);
  return out.join('\n');
}

/** Серверлік харнестегі authorizer-дің баламасы: ATTACH/DETACH, қауіпті PRAGMA, ұзартулар тыйым салынған. */
function denied(sql: string): boolean {
  const s = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').trim();
  if (/^(ATTACH|DETACH)\b/i.test(s)) return true;
  const p = /^PRAGMA\s+(?:[\w"`[\]]+\s*\.\s*)?["`[]?(\w+)/i.exec(s);
  if (p && !SAFE_PRAGMAS.has(p[1].toLowerCase())) return true;
  return /\b(load_extension|readfile|writefile|edit|fts3_tokenizer)\s*\(/i.test(s);
}

export function runSql(SQL: SqlJs, script: string, out: (s: string) => void, err: (s: string) => void): number {
  const db = new SQL.Database();
  db.exec('PRAGMA max_page_count = 20000');
  let n = 0;
  try {
    const it = db.iterateStatements(script);
    for (;;) {
      let next: IteratorResult<Stmt>;
      try { next = it.next(); } catch (e) {
        n += 1;
        const rest = (it as unknown as { getRemainingSQL(): string }).getRemainingSQL?.() ?? '';
        err(`Қате (сұраныс №${n}): ${(e as Error).message}`);
        err('  ' + (rest.trim().split('\n')[0] ?? '').slice(0, 120));
        return 1;
      }
      if (next.done) break;
      const st = next.value;
      const text = st.getSQL().trim();
      n += 1;
      if (!text.endsWith(';')) { st.free(); err('Қате: соңғы сұраныс «;» белгісімен аяқталмаған'); return 1; }
      try {
        if (denied(text)) throw new Error('not authorized');
        const cols = st.getColumnNames();
        const rows: Cell[][] = [];
        let truncated = false;
        while (st.step()) {
          if (cols.length === 0) continue;
          if (rows.length >= MAX_ROWS) { truncated = true; break; }
          rows.push(st.get());
        }
        if (cols.length) out(renderTable(cols, rows, truncated));
        else if (/^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(text.replace(/^(?:--[^\n]*\n|\s)+/, ''))) out(`OK, өзгерген қатарлар: ${db.getRowsModified()}`);
      } catch (e) {
        err(`Қате (сұраныс №${n}): ${(e as Error).message}`);
        err('  ' + text.split('\n')[0].slice(0, 120));
        return 1;
      } finally { st.free(); }
    }
  } finally { db.close(); }
  return 0;
}
