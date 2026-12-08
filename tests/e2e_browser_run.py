"""E2E: браузер режимі (серверде runner жоқ) — код пайдаланушының браузерінде, бөлек Web Worker ішінде орындалады.
Іске қосу: npm run build && python3 tests/e2e_browser_run.py"""
import os, re, subprocess, sys, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
OUT = os.environ.get('SHOTS', '/tmp/uya-e2e-browser'); os.makedirs(OUT, exist_ok=True)
PORT = 5297
BASE = f'http://127.0.0.1:{PORT}'
tmp = tempfile.mkdtemp(prefix='uya-e2eb-')
senv = {**os.environ, 'PORT': str(PORT), 'DATABASE_PATH': f'{tmp}/e2e.sqlite', 'REGISTER_PER_HOUR': '1000', 'LOG_REQUESTS': 'false', 'NODE_ENV': 'test'}
senv.pop('RUNNER_URL', None)
srv = subprocess.Popen(['node', '--disable-warning=ExperimentalWarning', 'server/main.ts'], cwd=ROOT, env=senv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
for _ in range(50):
    try: urllib.request.urlopen(BASE + '/api/health'); break
    except Exception: time.sleep(0.2)
else: sys.exit('сервер іске қосылмады')

fails, errors = [], []
def check(name, cond):
    print(('OK   ' if cond else 'FAIL ') + name, flush=True)
    if not cond: fails.append(name)

PW = 'Uya-demo-2026'
DONE = r'/Сәтті аяқталды|Қатемен аяқталды|Компиляция қатесі|Уақыт шегі|Пайдаланушы тоқтатты|ішкі қате|Шығыс көлемі/'
def api(page, method, url, body=None):
    return page.evaluate("""async ([m, u, b]) => { const r = await fetch(u, {method: m, headers: {'content-type': 'application/json'}, body: b ? JSON.stringify(b) : undefined}); let j = null; try { j = await r.json(); } catch {} return {status: r.status, json: j}; }""", [method, url, body])
def put_file(page, pid, name, content, folder=None):
    tree = api(page, 'GET', f'/api/projects/{pid}/tree')['json']['nodes']
    n = next((x for x in tree if x['name'] == name and x['kind'] == 'file' and x.get('parentId') == folder), None)
    if not n:
        n = api(page, 'POST', f'/api/projects/{pid}/nodes', {'kind': 'file', 'name': name, 'parentId': folder})['json']['node']
    r = api(page, 'PUT', f'/api/projects/{pid}/files/{n["id"]}/content', {'content': content})
    assert r['status'] == 200, r
    return n['id']
def open_ws(page, pid):
    page.goto(BASE + f'/#/projects/{pid}'); page.wait_for_selector('[data-testid=workspace]')
    page.wait_for_selector('[data-testid=runtime-browser]', timeout=8000)
def open_file(page, name):
    page.get_by_role('treeitem', name=re.compile(re.escape(name))).first.click(); page.wait_for_selector('.fb__area'); page.wait_for_timeout(400)
def run_file_and_wait(page, timeout=60000):
    page.get_by_role('button', name='Тазалау').first.click()
    page.get_by_role('button', name='Файлды іске қосу').first.click()
    page.wait_for_function(f"document.querySelector('[data-testid=run-output]')?.innerText.match({DONE})", timeout=timeout)
    page.wait_for_timeout(200)
    return page.locator('[data-testid=run-output]').inner_text()

try:
  with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 1440, 'height': 860}); page = ctx.new_page()
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' and 'Failed to load resource' not in m.text and 'monaco' not in m.text.lower() and 'ERR_' not in m.text and 'WebSocket' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE + '/#/register'); page.wait_for_selector('#field-password')
    page.locator('input[name=displayName]').fill('Айгерім Сейтқазы'); page.locator('input[name=username]').fill('aigerim_br'); page.locator('input[name=email]').fill('aigerim.br@example.kz')
    page.locator('#field-password').fill(PW); page.locator('#field-confirm').fill(PW); page.locator('label[for=field-terms]').click()
    page.get_by_role('button', name='Тіркелу').click(); page.wait_for_url(re.compile('dashboard'))

    rt = api(page, 'GET', '/api/runtime')['json']
    check('runtime: браузер режимі (runner жоқ)', rt['available'] and rt['mode'] == 'browser')

    pid = api(page, 'POST', '/api/projects', {'name': 'Браузерде', 'description': '', 'languages': ['python', 'javascript', 'typescript', 'sql'], 'entryPoint': 'main.py', 'joinRole': 'editor', 'template': 'empty'})['json']['project']['id']
    lib = api(page, 'POST', f'/api/projects/{pid}/nodes', {'kind': 'folder', 'name': 'lib', 'parentId': None})['json']['node']['id']
    put_file(page, pid, 'helper.py', 'def greet(n):\n    return f"Сәлем, {n}!"\n', lib)
    put_file(page, pid, 'main.py', 'import sys\nsys.path.insert(0, "lib")\nfrom helper import greet\nname = input()\nk = int(input())\nprint(greet(name), k * 2)\n')
    put_file(page, pid, 'fail.py', 'import sys\nprint("stdout жолы")\nprint("stderr жолы", file=sys.stderr)\nsys.exit(3)\n')
    put_file(page, pid, 'boom.py', 'def f():\n    return 1 / 0\nf()\n')
    put_file(page, pid, 'loop.py', 'print("басталды", flush=True)\nwhile True:\n    pass\n')
    put_file(page, pid, 'util.js', 'export const add = (a, b) => a + b;\nmodule.exports.twice = (x) => x * 2;\n')
    put_file(page, pid, 'app.js', "import { add } from './util.js';\nconst readline = require('readline');\nconst rl = readline.createInterface({ input: process.stdin });\nconst lines = [];\nrl.on('line', (l) => lines.push(l));\nrl.on('close', () => { console.log('JS:', add(2, 3), { a: [1, 'b'] }); console.log('жолдар', lines); setTimeout(() => console.log('кейін'), 50); });\n")
    put_file(page, pid, 'net.js', "console.log('желі:', typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof importScripts);\nconsole.log('DOM:', typeof document, typeof window);\n")
    put_file(page, pid, 'types.ts', "interface P { name: string; age: number }\nimport { add } from './util';\nconst p: P = { name: 'Дана', age: 20 };\nconst g = <T,>(x: T): T => x;\nconsole.log(`${p.name} ${add(p.age, 1)}`, g<number>(7));\n")
    put_file(page, pid, 'bad.ts', 'const x: number = ;\n')
    put_file(page, pid, 'throw.js', "function f() { throw new TypeError('жаман мән'); }\nf();\n")
    put_file(page, pid, 'Main.java', 'class Main { public static void main(String[] a) { } }\n')
    open_ws(page, pid)
    check('интерфейсте браузер режимі жазылған', 'браузеріңізде' in page.locator('[data-testid=runtime-browser]').inner_text())

    # ── Python: көп файл + stdin ──
    page.locator('details.stdin summary').click(); page.locator('[data-testid=run-stdin]').fill('Әлем\n21\n')
    open_file(page, 'main.py'); out = run_file_and_wait(page, 120000)
    check('Python: модуль импорты, stdin және UTF-8', 'Сәлем, Әлем! 42' in out and 'Сәтті аяқталды' in out)
    check('Python: алғашқы рет орта жүктелетіні жазылды', 'жүктелуде' in out)
    page.screenshot(path=f'{OUT}/01-python.png')
    page.locator('[data-testid=run-stdin]').fill('')

    open_file(page, 'fail.py'); out = run_file_and_wait(page)
    check('Python: stdout/stderr бөлек, шығу коды 3', 'stdout жолы' in out and 'stderr жолы' in out and 'шығу коды 3' in out)
    check('Python: stderr қате түспен', page.locator('[data-testid=run-output] [data-kind=error]', has_text='stderr жолы').count() >= 1)
    open_file(page, 'boom.py'); out = run_file_and_wait(page)
    check('Python: traceback пайдаланушы файлымен', 'ZeroDivisionError' in out and 'boom.py' in out and 'runpy' not in out)

    # ── Stop және уақыт шегі ──
    open_file(page, 'loop.py'); page.get_by_role('button', name='Тазалау').first.click()
    page.get_by_role('button', name='Файлды іске қосу').first.click()
    page.wait_for_function("document.querySelector('[data-testid=run-output]')?.innerText.includes('басталды')", timeout=20000)
    page.locator('[data-testid=run-stop]').click()
    page.wait_for_function("document.querySelector('[data-testid=run-output]')?.innerText.includes('Пайдаланушы тоқтатты')", timeout=10000)
    check('Stop: шексіз цикл тоқтатылды', page.get_by_role('button', name='Файлды іске қосу').first.is_enabled())
    out = run_file_and_wait(page, 60000)
    check('Уақыт шегі: шексіз цикл 20 с кейін тоқтатылады', 'Уақыт шегі асты' in out)
    open_file(page, 'fail.py'); out = run_file_and_wait(page, 120000)
    check('тоқтатудан кейін Python қайта жұмыс істейді', 'шығу коды 3' in out)

    # ── JavaScript ──
    page.locator('[data-testid=run-stdin]').fill('бір\nекі\n')
    open_file(page, 'app.js'); out = run_file_and_wait(page)
    check('JS: import/require, readline stdin, console.log объект, setTimeout', "JS: 5 { a: [ 1, 'b' ] }" in out and "жолдар [ 'бір', 'екі' ]" in out and 'кейін' in out and 'Сәтті аяқталды' in out)
    page.locator('[data-testid=run-stdin]').fill('')
    open_file(page, 'net.js'); out = run_file_and_wait(page)
    check('JS: желі API-лары өшірулі (fetch, XHR, WebSocket)', 'желі: undefined undefined undefined undefined' in out)
    check('JS: DOM жоқ (бөлек worker)', 'DOM: undefined undefined' in out)
    open_file(page, 'throw.js'); out = run_file_and_wait(page)
    check('JS: ұсталмаған қате stderr-ге, файл мен жол нөмірімен', 'TypeError: жаман мән' in out and 'throw.js:1' in out and 'шығу коды 1' in out)
    page.screenshot(path=f'{OUT}/02-js.png')

    # ── TypeScript ──
    open_file(page, 'types.ts'); out = run_file_and_wait(page)
    check('TypeScript: типтер, generic, import', 'Дана 21 7' in out and 'Сәтті аяқталды' in out)
    open_file(page, 'bad.ts'); out = run_file_and_wait(page)
    check('TypeScript: синтаксис қатесі — компиляция қатесі', 'Компиляция қатесі' in out and page.locator('[data-testid=run-output] [data-kind=build]').count() >= 1)

    # ── Java қолжетімсіз ──
    open_file(page, 'Main.java'); page.wait_for_timeout(300)
    check('Java: «Файлды іске қосу» өшірулі', page.get_by_role('button', name='Файлды іске қосу').first.is_disabled())

    # ── Жобаны іске қосу (entryPoint = main.py) ──
    page.locator('[data-testid=run-stdin]').fill('Жоба\n1\n')
    page.get_by_role('button', name='Тазалау').first.click()
    page.get_by_role('button', name='Жобаны іске қосу').first.click()
    page.wait_for_function(f"document.querySelector('[data-testid=run-output]')?.innerText.match({DONE})", timeout=60000)
    check('Жобаны іске қосу: entryPoint орындалды', 'Сәлем, Жоба! 2' in page.locator('[data-testid=run-output]').inner_text())

    # ── SQL ──
    page.get_by_role('tab', name=re.compile('SQL')).click()
    page.locator('[data-testid=sql-input]').fill("CREATE TABLE t(name TEXT, n INT); INSERT INTO t VALUES ('Алма', 3), ('Өрік', 5); SELECT name, n FROM t ORDER BY n DESC;")
    page.locator('[data-testid=sql-run]').click()
    page.wait_for_function("document.querySelector('[data-testid=sql-output]')?.innerText.match(/Сәтті аяқталды|Қатемен аяқталды|ішкі қате/)", timeout=60000)
    sq = page.locator('[data-testid=sql-output]').inner_text()
    check('SQL: кесте (Өрік, Алма) және өзгерген қатарлар', 'Өрік' in sq and 'Алма' in sq and '(2 қатар)' in sq and 'өзгерген қатарлар: 2' in sq)
    page.screenshot(path=f'{OUT}/03-sql.png')
    page.locator('[data-testid=sql-input]').fill("ATTACH DATABASE '/tmp/x.db' AS x;")
    page.locator('[data-testid=sql-run]').click()
    page.wait_for_function("document.querySelector('[data-testid=sql-output]')?.innerText.includes('Қатемен аяқталды')", timeout=20000)
    check('SQL: ATTACH тыйым салынған', 'not authorized' in page.locator('[data-testid=sql-output]').inner_text())

    # ── Көрермен іске қоса алмайды ──
    code = api(page, 'POST', f'/api/projects/{pid}/invite/rotate')['json']['inviteCode']
    api(page, 'PATCH', f'/api/projects/{pid}/settings', {'joinRole': 'viewer'})
    ctx2 = b.new_context(viewport={'width': 1440, 'height': 860}); v = ctx2.new_page()
    v.goto(BASE + '/#/register'); v.wait_for_selector('#field-password')
    v.locator('input[name=displayName]').fill('Көрермен'); v.locator('input[name=username]').fill('viewer_br'); v.locator('input[name=email]').fill('viewer.br@example.kz')
    v.locator('#field-password').fill(PW); v.locator('#field-confirm').fill(PW); v.locator('label[for=field-terms]').click()
    v.get_by_role('button', name='Тіркелу').click(); v.wait_for_url(re.compile('dashboard'))
    check('көрермен жобаға қосылды', api(v, 'POST', '/api/projects/join', {'code': code})['status'] == 200)
    check('көрермен: bundle API 403', api(v, 'POST', f'/api/projects/{pid}/runs/bundle', {'mode': 'project'})['status'] == 403)
    ctx2.close()

    print('\nКонсоль қателері:', errors)
    check('консольде қате жоқ', not errors)
    b.close()
finally:
    srv.terminate()

print('\nНәтиже:', 'барлығы өтті' if not fails else f'{len(fails)} сәтсіз: {fails}')
sys.exit(1 if fails else 0)
