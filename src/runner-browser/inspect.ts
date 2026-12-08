/** console.log үшін Node.js-ке ұқсас мәнді мәтінге айналдыру (util.format / util.inspect жеңілдетілген нұсқасы). */
const isIdent = (k: string) => /^[A-Za-z_$][\w$]*$/.test(k);

export function inspect(v: unknown, depth = 2, seen: Set<unknown> = new Set(), top = true): string {
  switch (typeof v) {
    case 'string': return top ? v : `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
    case 'number': return Object.is(v, -0) ? '-0' : String(v);
    case 'bigint': return `${v}n`;
    case 'boolean': case 'undefined': return String(v);
    case 'symbol': return v.toString();
    case 'function': {
      const src = Function.prototype.toString.call(v);
      if (/^class\b/.test(src)) return `[class ${v.name || '(anonymous)'}]`;
      return `[Function: ${v.name || '(anonymous)'}]`;
    }
  }
  if (v === null) return 'null';
  const o = v as object;
  if (seen.has(o)) return '[Circular *1]';
  if (o instanceof Error) return o.stack && o.stack.includes(o.message) ? cleanStack(o) : `${o.name}: ${o.message}`;
  if (o instanceof Date) return isNaN(o.getTime()) ? 'Invalid Date' : o.toISOString();
  if (o instanceof RegExp) return String(o);
  if (o instanceof Promise) return 'Promise { <pending> }';
  if (depth < 0) return Array.isArray(o) ? '[Array]' : '[Object]';
  seen.add(o);
  try {
    const sub = (x: unknown) => inspect(x, depth - 1, seen, false);
    if (Array.isArray(o)) {
      if (!o.length) return '[]';
      const items = o.slice(0, 100).map(sub);
      if (o.length > 100) items.push(`... ${o.length - 100} more items`);
      return wrap('[', items, ']');
    }
    if (ArrayBuffer.isView(o) && !(o instanceof DataView)) {
      const a = Array.from(o as unknown as ArrayLike<number>).slice(0, 100).map(String);
      return `${o.constructor.name}(${(o as unknown as ArrayLike<number>).length}) ` + wrap('[', a, ']');
    }
    if (o instanceof Map) return `Map(${o.size}) ` + (o.size ? wrap('{', [...o].map(([k, x]) => `${sub(k)} => ${sub(x)}`), '}') : '{}');
    if (o instanceof Set) return `Set(${o.size}) ` + (o.size ? wrap('{', [...o].map(sub), '}') : '{}');
    const proto = Object.getPrototypeOf(o);
    const name = proto && proto !== Object.prototype && proto.constructor?.name ? proto.constructor.name + ' ' : proto === null ? '[Object: null prototype] ' : '';
    const keys = Object.keys(o);
    if (!keys.length) return `${name}{}`;
    return name + wrap('{', keys.map((k) => `${isIdent(k) ? k : `'${k}'`}: ${sub((o as Record<string, unknown>)[k])}`), '}');
  } finally { seen.delete(o); }
}

function wrap(open: string, items: string[], close: string): string {
  const one = `${open} ${items.join(', ')} ${close}`;
  if (one.length <= 72 && !one.includes('\n')) return one;
  return `${open}\n${items.map((i) => '  ' + i.replace(/\n/g, '\n  ')).join(',\n')}\n${close}`;
}

/** Қате стегінен тек пайдаланушы файлдарын қалдырады (uya:///жол:жол:баған → жол:жол:баған). */
export function cleanStack(e: Error): string {
  const lines = String(e.stack ?? '').split('\n');
  const head = `${e.name}: ${e.message}`;
  const frames = lines.filter((l) => l.includes('uya:///')).map((l) => l.replace(/uya:\/\/\//g, '').replace(/\(?eval at [^)]*\)?,?\s*/g, '').replace(/^\s*/, '    '));
  return [head, ...frames].join('\n');
}

export function format(args: unknown[]): string {
  if (typeof args[0] !== 'string' || !/%[sdifjoOc%]/.test(args[0])) return args.map((a) => inspect(a)).join(' ');
  let i = 1;
  const fmt = (args[0] as string).replace(/%([sdifjoOc%])/g, (m, c) => {
    if (c === '%') return '%';
    if (i >= args.length) return m;
    const a = args[i++];
    switch (c) {
      case 's': return typeof a === 'string' ? a : inspect(a, 1, new Set(), false);
      case 'd': case 'i': return typeof a === 'object' ? 'NaN' : String(c === 'i' ? Math.trunc(Number(a)) : Number(a));
      case 'f': return String(parseFloat(String(a)));
      case 'j': try { return JSON.stringify(a); } catch { return '[Circular]'; }
      case 'c': return '';
      default: return inspect(a, 2, new Set(), false);
    }
  });
  return [fmt, ...args.slice(i).map((a) => inspect(a))].join(' ');
}
