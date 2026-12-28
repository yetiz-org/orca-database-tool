import http from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Browser, type Page, chromium } from 'playwright-core'
import { fakeHost } from '../host.ts'

const root = process.env['ODBT_ROOT']!
/** Orca's documented policy for isolated plugin frames, sent the same way. */
const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"

const LIGHT = {
  background: '#fdfdfd',
  foreground: '#1a1a1e',
  card: '#f8f8fa',
  popover: '#ffffff',
  'popover-foreground': '#1a1a1e',
  muted: '#f1f1f4',
  'muted-foreground': '#666671',
  accent: '#e9e9ee',
  'accent-foreground': '#1a1a1e',
  border: '#dadae0',
  input: '#d2d2d9',
  primary: '#26262b',
  'primary-foreground': '#fafafa',
  destructive: '#c62f3c',
  ring: '#7a8cff'
}
const DARK = {
  background: '#17171a',
  foreground: '#e8e8ec',
  card: '#1d1d21',
  popover: '#232328',
  'popover-foreground': '#e8e8ec',
  muted: '#29292f',
  'muted-foreground': '#9a9aa6',
  accent: '#2f2f37',
  'accent-foreground': '#fff',
  border: '#33333b',
  input: '#3b3b45',
  primary: '#e8e8ec',
  'primary-foreground': '#17171a',
  destructive: '#e5636d',
  ring: '#8ea0ff'
}
/** The frame API, over HTTP to the built worker. `setTheme` changes the variables and the class in place, as Orca does. Dialogs and the clipboard are off, as in Orca. */
const shim = (o: { locale: string; dark: boolean; doc?: { text: string } }) => `
window.__name = (f) => f; // esbuild wraps the functions tests send here
window.setTheme = (dark) => {
  const e = document.documentElement, l = dark ? ${JSON.stringify(DARK)} : ${JSON.stringify(LIGHT)};
  for (const k in l) e.style.setProperty('--orca-' + k, l[k]);
  e.classList.remove('light', 'dark'); e.classList.add(dark ? 'dark' : 'light');
};
setTheme(${o.dark});
window.alert = window.confirm = window.prompt = () => undefined;
Object.defineProperty(navigator, 'clipboard', { value: undefined });
window.saved = []; window.docText = ${JSON.stringify(o.doc?.text ?? '')};
(() => {
  const on = {}; let seq = __SEQ__;
  // As in Orca, the locale is the one of the system until Orca has said its own, which it does before any answer.
  let locale = navigator.language;
  const post = async (path, body) => { const r = await fetch(path, { method: 'POST', body: JSON.stringify(body) }); const j = await r.json(); locale = ${JSON.stringify(o.locale)}; if (j.error) throw Object.assign(new Error(j.error.message), j.error); return j.output };
  const poll = async () => { for (;;) { try { const l = await post('/events', { after: seq }); for (const e of l) { seq = e.n; for (const f of on[e.event] ?? []) f(e.payload) } } catch {} await new Promise((r) => setTimeout(r, 100)) } }; poll();
  const replace = [];
  window.orca = Object.freeze({ get locale() { return locale }, api: { major: 1, minor: 10 }, plugin: { request: (name, input) => post('/request', { name, input }), on: (e, f) => { (on[e] ??= []).push(f); return { dispose() { on[e] = on[e].filter((x) => x !== f) } } } },
    on: (e, f) => { if (e === 'workspace.changed') (window.watch ??= []).push(f); return { dispose() {} } },
    storage: { get: (k) => post('/storage', { get: k }), set: (k, v) => post('/storage', { set: k, value: v }) },
    files: { saveAs: async (x) => { if (!navigator.userActivation.isActive) throw Object.assign(new Error('needs a press'), { code: 'not_permitted' }); window.saved.push({ name: x.suggestedName, size: x.data.byteLength ?? x.data.length, text: typeof x.data === 'string' ? x.data : new TextDecoder().decode(x.data).slice(0, 5000) }); return { status: 'saved' } } },
    ${o.doc ? `document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: window.docText } }), session: async (s) => ({ value: s.decode({ kind: 'text', text: window.docText }), readOnly: false, change(v) { window.docText = s.encode(v).text; this.value = v }, flush: async () => {}, onReplace: (f) => { replace.push(f); window.outside = (t) => { window.docText = t; for (const g of replace) g(s.decode({ kind: 'text', text: t })) } } }) },` : ''}
  });
})();`

/** `paths`: folders of workspaces that are really there. */
export async function open(paths: Record<string, string> = {}) {
  // Test files run at the same time, and agents reach a plugin by a file in the home.
  process.env['ODBT_HOME'] = await mkdtemp(join(process.env['ODBT_HOME']!, 'h-'))
  const host = fakeHost(),
    handlers = new Map<string, (i: unknown) => Promise<unknown>>(),
    commands = new Map<string, () => unknown>(),
    events: { n: number; event: string; payload: unknown }[] = [],
    logs: string[] = []
  const main = (await import(pathToFileURL(join(root, 'dist/worker.mjs')).href)) as {
    default: (o: unknown) => Promise<void>
    deactivate: () => Promise<void>
  }
  let focused: string | null = null,
    nameless = false,
    paired = false,
    failing = 0
  const spaces = [
    ['w1', 'shop', 'p1', 'main'],
    ['w2', 'shop', 'p1', 'feature'],
    ['w3', 'blog', 'p2', 'main']
  ].map(([id, project, projectId, branch]) => ({
    id,
    kind: 'worktree',
    name: `${project} ${branch}`,
    project,
    projectId,
    path: paths[id!] ?? `/nowhere/${id}`,
    branch,
    hostId: 'local'
  }))
  // Copies of shop on two paired servers, which Orca never lists.
  const elsewhere = ['far', 'other'].map((x) => ({ id: x, projectId: `shop-${x}`, path: '/srv/shop' }))
  // Any other folder is one by itself, as the home of a bot is.
  for (const [id, path] of Object.entries(paths))
    if (!spaces.some((x) => x.id === id))
      spaces.push({ id, kind: 'folder', name: 'Bot', project: undefined, projectId: undefined, path, branch: undefined, hostId: 'local' })
  const api = {
    storage: host.storage,
    secrets: host.secrets,
    log: (m: string) => logs.push(m),
    commands: { register: (id: string, f: () => unknown) => commands.set(id, f) },
    panels: {
      handle: (n: string, f: (i: unknown) => Promise<unknown>) => handlers.set(n, f),
      post: (event: string, payload: unknown) => {
        events.push({ n: events.length + 1, event, payload })
      }
    },
    host: {
      call: async (m: string) =>
        m === 'secrets.protection'
          ? { status: 'os-keyring' }
          : m === 'workspace.list'
            ? failing-- > 0
              ? Promise.reject(new Error('host not reachable'))
              : { workspaces: !focused ? [] : paired ? spaces.filter((x) => x.projectId !== 'p2') : spaces }
            : m === 'project.list'
              ? { projects: [] }
              : m === 'workspace.readContext'
                ? focused
                  ? {
                      displayName: focused,
                      workspaceId: nameless
                        ? [...spaces, ...elsewhere].filter((x) => x.id === focused).map((x) => `${x.projectId}::${x.path}`)[0]
                        : focused
                    }
                  : null
                : {}
    }
  }
  await main.default(api)
  /** The limits Orca puts on an answer: 1 MiB, 10,000 objects, 100 levels. */
  const limits = (v: unknown) => {
    const s = JSON.stringify(v)
    let n = 0
    const walk = (x: unknown, d: number) => {
      if (x && typeof x === 'object') {
        n++
        if (d > 100) throw new Error('too deep')
        for (const y of Object.values(x)) walk(y, d + 1)
      }
    }
    walk(v, 0)
    if (Buffer.byteLength(s) > 1048576 || n > 10000) throw new Error(`answer over the limit: ${s.length} bytes, ${n} objects`)
  }
  const pages = new Map<string, string>()
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'POST') {
        let body = ''
        for await (const c of req) body += c
        const p = JSON.parse(body),
          send = (output: unknown) => {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ output: output ?? null }))
          }
        if (req.url === '/events') return send(events.filter((e) => e.n > p.after))
        if (req.url === '/storage') return send(p.get ? await host.storage.get(p.get) : await host.storage.set(p.set, p.value))
        const out = await handlers.get(p.name)!(p.input)
        limits(out)
        return send(out)
      }
      const html = pages.get(req.url!)
      if (!html) {
        res.statusCode = 404
        return res.end()
      }
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('content-security-policy', CSP)
      // Orca tells a page what happens from then on, and nothing of before.
      res.end(html.replace('__SEQ__', String(events.length)))
    } catch (e: any) {
      res.end(JSON.stringify({ error: { message: e.message, code: 'action_failed' } }))
    }
  })
  await new Promise<void>((ok) => server.listen(Number(process.env['ODBT_UI_PORT'] ?? 0), '0.0.0.0', ok))
  const port = (server.address() as { port: number }).port,
    browser: Browser = process.env['ODBT_BROWSER'] ? await chromium.connect(process.env['ODBT_BROWSER']) : await chromium.launch()
  const problems: string[] = []
  return {
    /** Starts the worker again, on what is stored. */
    async reload() {
      await main.deactivate()
      handlers.clear()
      await main.default(api)
    },
    /** Shows another workspace, the way Orca does: the worker can ask, and every frame is told, but not the id of one that has none but its path. `down`: how often Orca fails to list them first. `paired`: blog is on a paired server, and Orca never lists it. */
    async show(p: Page, id: string | null, o: { nameless?: boolean; down?: number; paired?: boolean } = {}) {
      focused = id
      nameless = !!o.nameless
      paired = !!o.paired
      failing = o.down ?? 0
      await p.evaluate(
        ([x, hide]) => {
          for (const f of (window as any).watch ?? [])
            f({ context: x === null ? null : { ...(hide ? {} : { workspaceId: x }), branch: 'main', displayName: x, terminals: [] } })
        },
        [id, nameless] as const
      )
    },
    host,
    commands,
    logs,
    problems,
    events,
    async page(
      name: 'panel' | 'workbench' | 'sql',
      o: { width?: number; height?: number; locale?: string; dark?: boolean; doc?: { text: string } } = {}
    ): Promise<Page> {
      const path = `/${name}-${pages.size}.html`,
        html = await readFile(join(root, `dist/${name}.html`), 'utf8')
      pages.set(
        path,
        html.replace(
          '<head>',
          `<head><script>${shim({ locale: o.locale ?? 'zh-TW', dark: !!o.dark, ...(o.doc ? { doc: o.doc } : {}) })}</script>`
        )
      )
      const page = await (await browser.newContext({ viewport: { width: o.width ?? 1280, height: o.height ?? 800 } })).newPage()
      // A database waits for its disk, and on a busy computer that took 17 seconds.
      page.setDefaultTimeout(40_000)
      page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text())
      })
      page.on('pageerror', (e) => problems.push(String(e.stack ?? e)))
      await page.goto(`http://${process.env['ODBT_UI_HOST'] ?? '127.0.0.1'}:${port}${path}`)
      return page
    },
    async close() {
      await browser.close()
      server.close()
      await main.deactivate()
    }
  }
}
