import { useEffect, useState } from 'preact/hooks'
import { type DataSource, type ObjRef, type Project, bareKey } from '../shared/types.ts'
import { ApiError, call, host, uuid } from './api.ts'
import { said, t } from './i18n.ts'

/** A value components can watch. */
export class Cell_<T> {
  private readonly subs = new Set<() => void>()
  constructor(public value: T) {}
  set(v: T): void {
    if (v === this.value) return
    this.value = v
    for (const f of [...this.subs]) f()
  }
  update(f: (v: T) => T): void {
    this.set(f(this.value))
  }
  on(f: () => void): () => void {
    this.subs.add(f)
    return () => {
      this.subs.delete(f)
    }
  }
}
export function useCell<T>(c: Cell_<T>): T {
  const [, tick] = useState(0)
  useEffect(() => {
    tick((n) => n + 1)
    return c.on(() => tick((n) => n + 1))
  }, [c])
  return c.value
}

export type Tab = { /** Side panel only: the project it was opened in. */ project?: string } & (
  | { id: string; kind: 'console'; title: string; ds?: string; dsName?: string; catalog?: string; schema?: string; sql: string }
  | { id: string; kind: 'data'; title: string; ds: string; dsName?: string; ref: ObjRef; where?: string; orderBy?: string }
  | { id: string; kind: 'ddl'; title: string; ds: string; dsName?: string; ref: ObjRef }
  | { id: string; kind: 'diagram'; title: string; ds: string; dsName?: string; catalog?: string; schema: string; table?: string }
  | { id: string; kind: 'compare'; title: string }
  | { id: string; kind: 'search'; title: string; ds: string; dsName?: string; catalog?: string; schema: string }
  | { id: string; kind: 'history'; title: string }
  | { id: string; kind: 'accounts'; title: string; ds: string; dsName?: string; catalog?: string }
)

interface Doc {
  version: 1
  tabs: Tab[]
  active?: string
  /** Tells workbenches apart: a page cannot learn which file or workspace it is in. */
  id?: string
  /** The tab in front of each connection. */
  last?: string[]
  /** The tree beside them is put away. */
  bare?: boolean
}
export const mode = (document.body.dataset['mode'] ?? 'panel') as 'panel' | 'workbench' | 'sql'

/** Every saved source, and those that belong here: the project this window shows, plus the ones for all projects. */
export const allSources = new Cell_<DataSource[]>([])
export const sources = new Cell_<DataSource[]>([])
/** Null while Orca shows no workspace; then every source is listed. */
export const project = new Cell_<Project | null>(null)
/** Orca shows a workspace, but not whose it is: then only what all projects share is listed. */
export const unknown = new Cell_(false)
/** Every project Orca has open. */
export const projects = new Cell_<Project[]>([])
/** The folder connections are kept in besides Orca. */
export const folder = new Cell_<{ dir: string; trouble: string; odd: number } | null>(null)
/** Projects of other computers that may be the one in view. */
export const twins = new Cell_<Project[]>([])
export const within = (s: DataSource, p: Project): boolean => !!s.projects?.some((x) => x.key === p.key)
export const here = (s: DataSource): boolean => !s.projects || (project.value ? within(s, project.value) : !unknown.value)
/** The side panel stays while the project changes. A tab of another project is only out of sight, with its edits. */
export const inView = (x: Tab): boolean => mode !== 'panel' || !project.value || !x.project || x.project === project.value.key
export const connected = new Cell_<string[]>([])
export const secretsKept = new Cell_(true)
export const doc = new Cell_<Doc>({ version: 1, tabs: [] })
/** The open file is a plain .sql script: one console, whose text is the file. */
export const sqlFile = new Cell_(false)
export const readOnlyDoc = new Cell_(false)
export const narrow = new Cell_(window.innerWidth < 700)
export const view = new Cell_<'tree' | 'tabs'>('tree')
const epoch = new Cell_('')
window.addEventListener('resize', () => narrow.set(window.innerWidth < 700))

export const uid = () => uuid().slice(0, 8)
export const sourceOf = (id?: string): DataSource | undefined => allSources.value.find((s) => s.id === id)

/** Tabs name their data source too, so a shared file finds the one a colleague gave the same name. */
export function resolveDs(tab: { ds?: string; dsName?: string }): DataSource | undefined {
  return sourceOf(tab.ds) ?? (tab.dsName ? sources.value.find((s) => s.name === tab.dsName) : undefined)
}

/** The connection a tab is for; empty for one that is for none. */
export const connOf = (x: Tab): string => ('ds' in x && x.ds ? (resolveDs(x)?.id ?? x.ds) : '')

/** The data source a .sql file names in its first lines. */
export const headerSource = (sql: string): string | undefined =>
  /^[ \t]*--[ \t]*datasource:[ \t]*(\S.*?)[ \t]*$/im.exec(sql.slice(0, 500))?.[1]

/** Tabs opened here by the person. Others came with the file, which may be someone else's. */
export const opened = new Set<string>()
let persist: (d: Doc) => void = () => {}
export function setDoc(f: (d: Doc) => Doc): void {
  doc.update((old) => {
    const d = f(old),
      now = d.tabs.find((x) => x.id === d.active),
      others = d.tabs.filter((x) => now && d.last?.includes(x.id) && connOf(x) !== connOf(now))
    return now ? { ...d, last: [now, ...others].map((x) => x.id) } : d
  })
  persist(doc.value)
}
/** Whether the sidebar opens tabs in the main area. */
export const centre = new Cell_(true)
/** A tab that has no place there yet: Orca lets no plugin make a file on another machine. */
export const stuck = new Cell_<Tab | null>(null)
export function openTab(tab: Tab): void {
  if (mode !== 'panel' || !centre.value) return openHere(tab)
  call('workbench.open', { tab }).then(
    (r) => (r.opened ? stuck.set(null) : r.reason === 'remote' ? stuck.set(tab) : openHere(tab)),
    (e) => {
      failed(e)
      openHere(tab)
    }
  )
}
/** A console is always a new one; anything else is shown once. */
const what = (x: Tab): string =>
  JSON.stringify(
    x.kind === 'data'
      ? [x.kind, x.ds, ref(x.ref), x.where ?? '']
      : x.kind === 'ddl'
        ? [x.kind, x.ds, ref(x.ref)]
        : x.kind === 'console'
          ? x.id
          : [x.kind, ...('ds' in x ? [x.ds, x.catalog] : []), ...('schema' in x ? [x.schema] : []), ...('table' in x ? [x.table] : [])]
  )
const ref = (r: ObjRef) => [r.catalog, r.schema, r.name, r.kind]
export function openHere(tab: Tab): void {
  if (sqlFile.value && tab.kind === 'console') return
  opened.add(tab.id)
  if (mode === 'panel' && project.value) tab = { ...tab, project: project.value.key }
  if (tab.kind === 'console' && !tab.title) {
    const n = doc.value.tabs.filter((x) => x.kind === 'console' && inView(x)).length + 1
    tab = { ...tab, title: `${tab.dsName ?? t('主控台', 'console')} ${n}` }
  }
  setDoc((d) => {
    const have = d.tabs.find((x) => inView(x) && what(x) === what(tab))
    return have ? { ...d, active: have.id } : { ...d, tabs: [...d.tabs, tab], active: tab.id }
  })
  view.set('tabs')
}
export function patchTab(id: string, patch: Partial<Tab>): void {
  setDoc((d) => ({ ...d, tabs: d.tabs.map((x) => (x.id === id ? ({ ...x, ...patch } as Tab) : x)) }))
}
export function closeTab(id: string): void {
  setDoc((d) => {
    const tabs = d.tabs.filter((x) => x.id !== id),
      gone = d.tabs.find((x) => x.id === id),
      all = d.tabs.filter(inView),
      beside = all.filter((x) => gone && connOf(x) === connOf(gone)),
      rest = beside.filter((x) => x !== gone),
      others = all.filter((x) => x !== gone),
      front = d.last?.find((l) => others.some((x) => x.id === l))
    // Another one of the same connection, while there is one; then the one last seen.
    const next = d.active === id ? (rest[Math.min(beside.indexOf(gone!), rest.length - 1)]?.id ?? front ?? others[0]?.id) : d.active
    const { active: _, ...more } = d
    return { ...more, tabs, ...(next ? { active: next } : {}) }
  })
  setDirty(id)
  void call('session.close', { session: id }).catch(() => {})
  if (!doc.value.tabs.some(inView)) view.set('tree')
}
/** Orca closes the page of an editor tab that is out of sight. What is not in the file waits in the worker until it is back. */
export function keep(id: string, part: string, value: unknown): void {
  if (mode === 'workbench') void call('kept.set', { id, part, value, n: performance.timeOrigin + performance.now() }).catch(() => {})
}
/** Undefined until the worker has answered. */
export function useKept(id: string): Record<string, any> | undefined {
  const [v, set] = useState<Record<string, any> | undefined>(mode === 'workbench' ? undefined : {})
  useEffect(() => {
    if (v) return void drawn.add(id)
    call('kept.get', { id }).then(
      (x) => {
        if (Object.keys(x).length) opened.add(id)
        set(x)
        drawn.add(id)
      },
      () => set({})
    )
  }, [])
  return v
}
/** Tabs holding edits that were not submitted, or an open transaction. */
export const dirty = new Map<string, string>()
export function setDirty(id: string, why?: string): void {
  if (why) dirty.set(id, why)
  else if (!dirty.delete(id)) return
  // Orca asks before it closes a file that is not saved, and knows of nothing else.
  if (mode === 'workbench') persist(doc.value)
}
/** Those that tell themselves what they hold. */
const drawn = new Set<string>()
/** Asks the worker for the others: after the page was loaded again, a tab is not drawn until it is in front. */
export async function recall(tabs: Tab[]): Promise<void> {
  const held = await call('tabs.held', { ids: tabs.map((x) => x.id) })
  for (const { id } of tabs)
    if (!held[id]) drawn.has(id) || setDirty(id)
    else if (!dirty.has(id))
      setDirty(id, held[id] === 'tx' ? t('有未提交的交易', 'has an open transaction') : t('有未送出的變更', 'has unsaved changes'))
}

export function openData(ds: DataSource, ref: ObjRef, o: { where?: string } = {}): void {
  openTab({ id: uid(), kind: 'data', title: ref.name, ds: ds.id, dsName: ds.name, ref, ...o })
}
export function openDdl(ds: DataSource, ref: ObjRef): void {
  openTab({ id: uid(), kind: 'ddl', title: ref.name, ds: ds.id, dsName: ds.name, ref })
}
export function openConsole(ds: DataSource | undefined, o: { catalog?: string; schema?: string; sql?: string; title?: string } = {}): void {
  openTab({
    id: uid(),
    kind: 'console',
    title: o.title ?? '',
    sql: o.sql ?? '',
    ...(ds ? { ds: ds.id, dsName: ds.name } : {}),
    ...(o.catalog ? { catalog: o.catalog } : {}),
    ...(o.schema ? { schema: o.schema } : {})
  })
}

function parseDoc(text: string): Doc {
  if (!text.trim()) return { version: 1, tabs: [] }
  const d = JSON.parse(text) as Doc
  if (!Array.isArray(d.tabs)) throw new Error('tabs')
  return {
    version: 1,
    tabs: d.tabs.filter((x) => x && typeof x.id === 'string' && typeof x.kind === 'string'),
    ...(d.active ? { active: d.active } : {}),
    ...(typeof d.id === 'string' ? { id: d.id } : {}),
    ...(Array.isArray(d.last) ? { last: d.last } : {}),
    ...(d.bare === true ? { bare: true } : {})
  }
}
export const badFile = new Cell_('')
/** Times the open file was replaced from outside. */
export const outside = new Cell_(0)

/** Null when Orca shows none; undefined when it does not say which, and the worker has to ask. */
let workspace: string | null | undefined,
  asked = 0,
  tries = 0
/** Which tab each project had in front. */
const front = new Map<string, string>()
let latest: Promise<void> = Promise.resolve()
/** Done when what is shown is the newest there is, whoever asked for it. */
export function refreshSources(): Promise<void> {
  return (latest = readSources())
}
async function readSources(): Promise<void> {
  const n = ++asked,
    h = await call('hello', workspace === undefined ? {} : { workspaceId: workspace })
  // A slower answer must not bring an earlier project back.
  if (n !== asked) return latest
  const was = project.value?.key,
    now = h.project
  allSources.set(h.sources)
  projects.set(h.projects)
  unknown.set(h.unknown)
  folder.set(h.folder && { ...h.folder, trouble: said(h.folder.trouble) })
  twins.set(h.twins)
  if (was !== now?.key) {
    const d = doc.value
    if (was && d.active) front.set(was, d.active)
    project.set(now)
    if (mode === 'panel') {
      const seen = d.tabs.filter(inView),
        next = seen.find((x) => x.id === (now && front.get(now.key))) ?? seen.find((x) => x.id === d.active) ?? seen[0]
      doc.set({ version: 1, tabs: d.tabs, ...(next ? { active: next.id } : {}) })
      if (!next) view.set('tree')
    }
  }
  sources.set(h.sources.filter(here))
  // Orca may know a workspace before it lists it, as while another computer connects.
  if (now || workspace === null) tries = 0
  else if (tries < 6) setTimeout(() => n === asked && void refreshSources().catch(() => {}), 500 * 2 ** tries++)
  secretsKept.set(h.secrets)
  connected.set(h.connected)
  // Sessions live in the worker, so a new worker means none of the old ones exist.
  if (epoch.value && epoch.value !== h.epoch)
    toast(
      t(
        '資料庫程序已重新啟動，先前的連線與未提交的交易已失效',
        'The database worker restarted; earlier sessions and uncommitted transactions are gone'
      ),
      'warn'
    )
  epoch.set(h.epoch)
}
async function bootWorkbench(file: NonNullable<typeof host.document>, first: string): Promise<void> {
  const show = (text: string) => {
    try {
      const d = parseDoc(text)
      doc.set({ ...d, ...((d.id ?? doc.value.id) ? { id: d.id ?? doc.value.id! } : {}) })
      badFile.set('')
    } catch (e) {
      badFile.set((e as Error).message)
    }
  }
  show(first)
  const own = async () => (doc.value.id ? await call('workbench.file', { id: doc.value.id }) : null)
  /** What is on disk, when it is the file the plugin made. */
  let disk = await own().catch(() => null)
  const s = await file.session<string>({
    decode: (c) => c.text,
    encode: (text) => ({ kind: 'text', text }),
    ...(disk === null ? {} : { merge: (_, now, mine) => ((disk = now), mine) })
  })
  let want = disk,
    last = disk,
    busy = false
  const wrote = new Set<string>()
  // Orca asks before it closes a tab with changes it has not saved. It has some only while there are edits to submit: the rest is written here.
  const write = async (text: string) => {
    want = text
    if (busy) return
    busy = true
    try {
      // Edited again meanwhile, it has to stay unsaved.
      while (!dirty.size) {
        if (s.value !== disk) {
          last = disk = await own()
          if (dirty.size) return
          if (disk !== null) s.change(disk)
          await s.flush()
        }
        if (want === last) return
        wrote.add((last = want!))
        if (!(await call('workbench.write', { id: doc.value.id!, text: last }))) {
          // It was deleted or moved: Orca has the only copy.
          disk = null
          s.change(want!)
          return
        }
        // Orca reads the file each time, and typing would have it do so at every key.
        await new Promise((ok) => setTimeout(ok, 300))
      }
    } finally {
      busy = false
    }
  }
  s.onReplace((x) => {
    if (disk !== null) disk = x
    if (wrote.has(x)) {
      if (x === last) wrote.clear()
      return
    }
    last = x
    show(x)
    outside.update((n) => n + 1)
  })
  // A file that could not be read is never written over.
  persist = (d) => {
    if (s.readOnly || badFile.value) return
    const text = JSON.stringify(dirty.size ? { ...d, unsent: true } : d, null, 2) + '\n'
    if (disk === null || dirty.size) s.change(text)
    else void write(text).catch(failed)
  }
  if (!doc.value.tabs.length) view.set('tree')
  // It goes into the file with the first tab; a new file stays untouched until then.
  doc.update((d) => ({ ...d, id: d.id ?? uuid() }))
  const take = async () => {
    if (document.hidden) return
    const tabs = await call('workbench.take', { id: doc.value.id! })
    if (!tabs.length) return
    for (const x of tabs as Tab[]) openHere(x)
    // It was opened from the sidebar, which has the same tree.
    setDoc((d) => ({ ...d, bare: true }))
  }
  host.plugin.on('show', () => void take().catch(failed))
  document.addEventListener('visibilitychange', () => void take().catch(failed))
  await take().catch(failed)
  await recall(doc.value.tabs).catch(failed)
}
export async function boot(): Promise<void> {
  if (host.document) {
    // Orca names the file type of binary documents only, so each editor has a page of its own.
    const first = await host.document.get(),
      isSql = mode === 'sql'
    sqlFile.set(isSql)
    readOnlyDoc.set(first.readOnly)
    view.set('tabs')
    if (isSql) {
      const s = await host.document.session<string>({ decode: (c) => c.text, encode: (text) => ({ kind: 'text', text }) })
      // The editor works with \n; the file keeps the line ends it has.
      let crlf = false,
        last = ''
      const show = (file: string) => {
        crlf = /^[^\n]*\r\n/.test(file)
        const sql = file.replace(/\r\n/g, '\n'),
          name = headerSource(sql)
        last = sql
        doc.update((d) => ({
          version: 1,
          active: 'file',
          tabs: [
            {
              ...(d.tabs[0] ?? {}),
              id: 'file',
              kind: 'console',
              title: 'SQL',
              sql,
              ...(name && !(d.tabs[0] as any)?.ds ? { dsName: name } : {})
            } as Tab
          ]
        }))
      }
      show(s.value)
      s.onReplace((x) => {
        show(x)
        outside.update((n) => n + 1)
      })
      persist = (d) => {
        const c = d.tabs[0]
        if (c?.kind === 'console' && !s.readOnly && c.sql !== last) {
          last = c.sql
          s.change(crlf ? c.sql.replace(/\n/g, '\r\n') : c.sql)
        }
      }
    } else {
      await bootWorkbench(host.document, first.content.text)
    }
  } else {
    const saved = await host.storage.get('panel').catch(() => null)
    if (saved) {
      const d = parseDoc(JSON.stringify(saved))
      doc.set({ ...d, tabs: d.tabs.map((x) => (x.project ? { ...x, project: bareKey(x.project) } : x)) })
      for (const x of doc.value.tabs) opened.add(x.id)
      await recall(doc.value.tabs).catch(failed)
    }
    centre.set((await host.storage.get('centre').catch(() => null)) !== false)
    host.plugin.on('shown', () => stuck.set(null))
    let timer: ReturnType<typeof setTimeout> | undefined
    persist = (d) => {
      clearTimeout(timer)
      timer = setTimeout(() => void host.storage.set('panel', d).catch(() => {}), 400)
    }
  }
  host.plugin.on('sources', () => void refreshSources())
  host.plugin.on('connections', (p: { connected: string[] }) => connected.set(p.connected))
  let known: string | null | undefined
  // Also told of every terminal that opens or closes; only another workspace matters.
  host.on?.('workspace.changed', (p) => {
    const id = p.context && p.context.workspaceId
    if (id !== undefined && id === known) return
    known = workspace = id
    tries = 0
    void refreshSources().catch(failed)
  })
  await refreshSources()
}

// ---- messages ------------------------------------------------------------
interface Toast {
  id: number
  text: string
  tone: 'info' | 'warn' | 'error'
}
export const toasts = new Cell_<Toast[]>([])
let toastId = 0
export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = ++toastId
  toasts.update((l) => [...l.slice(-3), { id, text, tone }])
  setTimeout(() => toasts.update((l) => l.filter((x) => x.id !== id)), tone === 'info' ? 3500 : 9000)
}
export const failed = (e: unknown): void => {
  if ((e as ApiError)?.code === 'cancelled') return
  toast((e as Error).message ?? String(e), 'error')
}
