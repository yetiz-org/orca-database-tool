import { useEffect, useState } from 'preact/hooks'
import { type DataSource, type ObjRef, type Project, bareKey } from '../shared/types.ts'
import { ApiError, call, host, uuid } from './api.ts'
import { t } from './i18n.ts'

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

/** The data source a .sql file names in its first lines. */
export const headerSource = (sql: string): string | undefined =>
  /^[ \t]*--[ \t]*datasource:[ \t]*(\S.*?)[ \t]*$/im.exec(sql.slice(0, 500))?.[1]

/** Tabs opened here by the person. Others came with the file, which may be someone else's. */
export const opened = new Set<string>()
let persist: (d: Doc) => void = () => {}
export function setDoc(f: (d: Doc) => Doc): void {
  doc.update(f)
  persist(doc.value)
}
export function openTab(tab: Tab, same?: (x: Tab) => boolean): void {
  if (sqlFile.value && tab.kind === 'console') return
  opened.add(tab.id)
  if (mode === 'panel' && project.value) tab = { ...tab, project: project.value.key }
  setDoc((d) => {
    const have = same && d.tabs.find((x) => inView(x) && same(x))
    return have ? { ...d, active: have.id } : { ...d, tabs: [...d.tabs, tab], active: tab.id }
  })
  view.set('tabs')
}
export function patchTab(id: string, patch: Partial<Tab>): void {
  setDoc((d) => ({ ...d, tabs: d.tabs.map((x) => (x.id === id ? ({ ...x, ...patch } as Tab) : x)) }))
}
export function closeTab(id: string): void {
  setDoc((d) => {
    const seen = d.tabs.filter(inView),
      i = seen.findIndex((x) => x.id === id),
      tabs = d.tabs.filter((x) => x.id !== id),
      rest = seen.filter((x) => x.id !== id)
    const next = d.active === id ? rest[Math.min(i, rest.length - 1)]?.id : d.active
    return { version: 1, tabs, ...(next ? { active: next } : {}) }
  })
  dirty.delete(id)
  void call('session.close', { session: id }).catch(() => {})
  if (!doc.value.tabs.some(inView)) view.set('tree')
}
/** Tabs holding edits that were not submitted, or an open transaction. */
export const dirty = new Map<string, string>()

const sameRef = (a: ObjRef, b: ObjRef) => a.name === b.name && a.schema === b.schema && a.catalog === b.catalog && a.kind === b.kind
export function openData(ds: DataSource, ref: ObjRef, o: { where?: string } = {}): void {
  openTab(
    { id: uid(), kind: 'data', title: ref.name, ds: ds.id, dsName: ds.name, ref, ...o },
    (x) => x.kind === 'data' && x.ds === ds.id && sameRef(x.ref, ref) && (x.where ?? '') === (o.where ?? '')
  )
}
export function openDdl(ds: DataSource, ref: ObjRef): void {
  openTab(
    { id: uid(), kind: 'ddl', title: ref.name, ds: ds.id, dsName: ds.name, ref },
    (x) => x.kind === 'ddl' && x.ds === ds.id && sameRef(x.ref, ref)
  )
}
export function openConsole(ds: DataSource | undefined, o: { catalog?: string; schema?: string; sql?: string; title?: string } = {}): void {
  const n = doc.value.tabs.filter((x) => x.kind === 'console' && inView(x)).length + 1
  openTab({
    id: uid(),
    kind: 'console',
    title: o.title ?? `${ds?.name ?? t('主控台', 'console')} ${n}`,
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
    ...(d.active ? { active: d.active } : {})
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
      const s = await host.document.session<string>({ decode: (c) => c.text, encode: (text) => ({ kind: 'text', text }) })
      const show = (text: string) => {
        try {
          doc.set(parseDoc(text))
          badFile.set('')
        } catch (e) {
          badFile.set((e as Error).message)
        }
      }
      show(s.value)
      s.onReplace((x) => {
        show(x)
        outside.update((n) => n + 1)
      })
      // A file that could not be read is never written over.
      persist = (d) => {
        if (!s.readOnly && !badFile.value) s.change(JSON.stringify(d, null, 2) + '\n')
      }
      if (!doc.value.tabs.length) view.set('tree')
    }
  } else {
    const saved = await host.storage.get('panel').catch(() => null)
    if (saved) {
      const d = parseDoc(JSON.stringify(saved))
      doc.set({ ...d, tabs: d.tabs.map((x) => (x.project ? { ...x, project: bareKey(x.project) } : x)) })
      for (const x of doc.value.tabs) opened.add(x.id)
    }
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
