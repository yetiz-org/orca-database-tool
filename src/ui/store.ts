import { useEffect, useRef, useState } from 'preact/hooks'
import { type DataSource, type ObjRef, type Project, bareKey } from '../shared/types.ts'
import { ApiError, call, host, uuid } from './api.ts'
import { type Language, LANGUAGES, languageOf, said, speak, t, tag } from './i18n.ts'
import { NOWHERE, baseId, idAt, placeIn } from '../shared/places.ts'
import { splitStatements } from '../shared/split.ts'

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

export type Tab = {
  /** Side panel only: the project it was opened in. */ project?: string
  /** Side panel only: the place it was opened in, and goes out from. */ at?: string
} & (
  | {
      id: string
      kind: 'console'
      title: string
      ds?: string
      dsName?: string
      catalog?: string
      schema?: string
      sql: string
      /** The text can be had again: it was made here and not touched since, or saved to a file. */ safe?: true
      /** The saved query it is. */ query?: string
    }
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
/** The connections agents may read, without the place in their ids. */
export const agents = new Cell_<string[]>([])
/** The folder connections are kept in besides Orca. */
export const folder = new Cell_<{ dir: string; trouble: string; odd: number } | null>(null)
/** Projects of other computers that may be the one in view. */
export const twins = new Cell_<Project[]>([])
/** The machine what is opened now goes out from, and the SSH host that leads there: '' for none, null when nobody has chosen yet. */
export const exit = new Cell_<Awaited<ReturnType<import('../worker/service.ts').Methods['hello']>>['at']>({ place: '', by: '' })
/** The project of the workspace, when another machine has one of its name, and whether both are shown as one. */
export const joins = new Cell_<{ key: string; at: string; name: string; now: boolean } | null>(null)
/** Every key the project in view goes by. */
let also: string[] = []
export const within = (s: DataSource, p: Project): boolean => !!s.projects?.some((x) => x.key === p.key)
export const here = (s: DataSource): boolean => !s.projects || (project.value ? within(s, project.value) : !unknown.value)
/** The side panel stays while the project changes. A tab of another project is only out of sight, with its edits. */
export const inView = (x: Tab): boolean =>
  mode !== 'panel' ||
  !project.value ||
  ((!x.project || x.project === project.value.key || also.includes(x.project)) && (x.at ?? exit.value.place) === exit.value.place)
export const connected = new Cell_<string[]>([])
/** Those that may still be stopped before they are. */
export const connecting = new Cell_<string[]>([])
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
/** Each as it is used from other places: always the same object for one id. */
const elsewhere = new WeakMap<DataSource, Map<string, DataSource>>()
function from(s: DataSource, place: string): DataSource {
  const id = idAt(s.id, place)
  if (id === s.id) return s
  let m = elsewhere.get(s)
  if (!m) elsewhere.set(s, (m = new Map()))
  let x = m.get(id)
  if (!x) m.set(id, (x = { ...s, id }))
  return x
}
/** The source an id names, as used from the place in it. */
export function sourceOf(id?: string): DataSource | undefined {
  const s = id && allSources.value.find((x) => baseId(x.id) === baseId(id))
  return s ? from(s, placeIn(id)) : undefined
}

/** Tabs name their data source too, so a shared file finds the one a colleague gave the same name. A tab goes out from the place it was opened in, whatever is in view. */
export function resolveDs(tab: { ds?: string; dsName?: string; at?: string }): DataSource | undefined {
  const place = tab.at ?? exit.value.place,
    named = tab.dsName ? sources.value.find((s) => s.name === tab.dsName) : undefined
  return (tab.ds && sourceOf(idAt(tab.ds, place))) || (named && from(named, place))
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
/** A tab that has no place there yet, as the workbench of a workspace on another machine did not open, and why. */
export const stuck = new Cell_<{ tab: Tab; why: string } | null>(null)
/** Shows the workbench in the main area, with `tab` in it. On another machine its file may have to be made first. */
export function openMain(tab?: Tab | Asked, once = false): ReturnType<typeof call<'workbench.open'>> {
  const slow = setTimeout(() => toast(t('正在中間開啟工作台…', 'Opening the workbench in the main area…')), 1500)
  return call('workbench.open', { ...(tab ? { tab } : {}), ...(once ? { once } : {}) }).finally(() => clearTimeout(slow))
}
/** Sent to the main area like a tab, but the settings are shown over what is there and never get into the file. */
interface Asked {
  kind: 'settings'
  ds?: string
}
/** Settings the sidebar wants to have shown here. */
export const settingsAsked = new Cell_<Asked | null>(null)
/** Whether the main area shows the settings of `ds`, or of the first connection. */
export async function settingsInMain(ds?: DataSource): Promise<boolean> {
  if (mode !== 'panel' || !centre.value) return false
  return openMain({ kind: 'settings', ...(ds ? { ds: ds.id } : {}) }, true).then(
    (r) => r.opened,
    () => false
  )
}
export function openTab(tab: Tab): void {
  if (mode !== 'panel' || !centre.value) return openHere(tab)
  // Until there is an answer another workspace may be in view.
  const mine = ofHere(tab)
  openMain(tab).then(
    (r) => (r.opened ? stuck.set(null) : r.reason === 'remote' ? stuck.set({ tab: mine, why: r.why ? said(r.why) : '' }) : openHere(mine)),
    (e) => {
      failed(e)
      openHere(mine)
    }
  )
}
/** Says where it was opened, and so what it goes out from. */
const ofHere = (tab: Tab): Tab => ({
  ...tab,
  ...(exit.value.place === NOWHERE ? {} : { at: exit.value.place }),
  ...(project.value ? { project: project.value.key } : {})
})
/** A console is always a new one; anything else is shown once. */
const what = (x: Tab): string =>
  JSON.stringify(
    x.kind === 'data'
      ? [x.kind, connOf(x), ref(x.ref), x.where ?? '']
      : x.kind === 'ddl'
        ? [x.kind, connOf(x), ref(x.ref)]
        : x.kind === 'console'
          ? x.id
          : [x.kind, ...('ds' in x ? [connOf(x), x.catalog] : []), ...('schema' in x ? [x.schema] : []), ...('table' in x ? [x.table] : [])]
  )
const ref = (r: ObjRef) => [r.catalog, r.schema, r.name, r.kind]
export function openHere(tab: Tab): void {
  if (sqlFile.value && tab.kind === 'console') return
  opened.add(tab.id)
  if (mode === 'panel' && tab.at === undefined) tab = ofHere(tab)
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
/** Those that show this object. */
export const tabsOf = (ds: DataSource, r: ObjRef): Tab[] =>
  doc.value.tabs.filter((x) => 'ref' in x && connOf(x) === ds.id && JSON.stringify(ref(x.ref)) === JSON.stringify(ref(r)))
/** The tabs of an object that was renamed go on with it. */
export function renamed(ds: DataSource, r: ObjRef, name: string): void {
  if (name !== r.name) for (const x of tabsOf(ds, r)) patchTab(x.id, { title: name, ref: { ...r, name } } as Partial<Tab>)
}
const readers = new Map<string, () => unknown>()
/** `read`: shows a tab as it is in the database now. */
export function useReader(id: string, read: () => unknown): void {
  const now = useRef(read)
  now.current = read
  useEffect(() => {
    readers.set(id, () => now.current())
    return () => void readers.delete(id)
  }, [id])
}
/** Brings a tab to the front and reads it again; one that was not drawn yet does so by itself. */
export function readAgain(id: string): void {
  if (!doc.value.tabs.some((x) => x.id === id)) return
  setDoc((d) => ({ ...d, active: id }))
  // Drawn first, in case it has another name now.
  setTimeout(() => readers.get(id)?.())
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

const lately = (ds: DataSource, ref: ObjRef) => void call('marks.opened', { ds: ds.id, ref }).catch(() => {})
export function openData(ds: DataSource, ref: ObjRef, o: { where?: string } = {}): void {
  lately(ds, ref)
  openTab({ id: uid(), kind: 'data', title: ref.name, ds: ds.id, dsName: ds.name, ref, ...o })
}
export function openDdl(ds: DataSource, ref: ObjRef): void {
  lately(ds, ref)
  openTab({ id: uid(), kind: 'ddl', title: ref.name, ds: ds.id, dsName: ds.name, ref })
}
export function openConsole(
  ds: DataSource | undefined,
  o: { catalog?: string; schema?: string; sql?: string; title?: string; query?: string } = {}
): void {
  openTab({
    id: uid(),
    kind: 'console',
    title: o.title ?? '',
    sql: o.sql ?? '',
    ...(o.sql ? { safe: true } : {}),
    ...(ds ? { ds: ds.id, dsName: ds.name } : {}),
    ...(o.catalog ? { catalog: o.catalog } : {}),
    ...(o.schema ? { schema: o.schema } : {}),
    ...(o.query ? { query: o.query } : {})
  })
}

type ConsoleTab = Extract<Tab, { kind: 'console' }>
/** Whether it was saved. */
export async function saveSql(tab: ConsoleTab): Promise<boolean> {
  const r = await host.files!.saveAs({ suggestedName: `${tab.title}.sql`, mimeType: 'application/sql', data: tab.sql })
  if (r.status !== 'saved') return false
  // It may have been typed on meanwhile.
  setDoc((d) => ({
    ...d,
    tabs: d.tabs.map((x) => (x.id === tab.id && x.kind === 'console' && x.sql === tab.sql ? { ...x, safe: true } : x))
  }))
  return true
}
/** Those whose text would be gone with them: it is in no file, and not all of it in the history. */
export async function unsavedSql(tabs: Tab[]): Promise<ConsoleTab[]> {
  const l = tabs.filter((x): x is ConsoleTab => x.kind === 'console' && !x.safe && !!x.sql.trim())
  if (!l.length) return []
  const ran = new Set((await call('history.list').catch(() => [])).map((h) => h.sql))
  return l.filter((x) => {
    const left = splitStatements(x.sql, resolveDs(x)?.kind ?? 'postgres').reduceRight(
      (s, y) => (ran.has(y.text) ? s.slice(0, y.start) + s.slice(y.end) : s),
      x.sql
    )
    return /[^\s;]/.test(left)
  })
}

function parseDoc(text: string): Doc {
  if (!text.trim()) return { version: 1, tabs: [] }
  const d = JSON.parse(text) as Doc
  if (!Array.isArray(d.tabs)) throw new Error('tabs')
  return {
    version: 1,
    tabs: d.tabs.filter((x) => x && typeof x.id === 'string' && x.id && typeof x.kind === 'string'),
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
/** Which tab each project had in front, on each machine. */
const front = new Map<string, string>()
/** Main area only: the place this window was told first. Orca may have another workspace in focus while it is still there, also when it loads the page again. The name of a window outlives that; the text in it tells whether it still shows the same file. */
let pinned: string | undefined, pinnedText: string | undefined
function pin(text = pinnedText): void {
  pinnedText = text
  if (mode !== 'panel' && pinned !== undefined) window.name = JSON.stringify([pinned, text])
}
function recallPin(text: string): void {
  pinnedText = text
  try {
    const [place, was] = JSON.parse(window.name) as [string, string]
    if (was === text) pinned = place
  } catch {
    // Not one of ours.
  }
}
let latest: Promise<void> = Promise.resolve()
/** Done when what is shown is the newest there is, whoever asked for it. */
export function refreshSources(): Promise<void> {
  return (latest = readSources())
}
async function readSources(): Promise<void> {
  const n = ++asked,
    h = await call('hello', {
      ...(workspace === undefined ? {} : { workspaceId: workspace }),
      ...(mode !== 'panel' && doc.value.id ? { file: doc.value.id } : {}),
      ...(pinned === undefined ? {} : { place: pinned })
    })
  // A slower answer must not bring an earlier project back.
  if (n !== asked) return latest
  const scene = () => project.value && JSON.stringify([project.value.key, exit.value.place]),
    before = scene(),
    was = project.value?.key,
    now = h.project
  if (mode !== 'panel' && h.at.place !== NOWHERE) {
    pinned = h.at.place
    pin()
  }
  also = h.also
  joins.set(h.joins)
  allSources.set(h.sources)
  projects.set(h.projects)
  agents.set(h.agents)
  unknown.set(h.unknown)
  folder.set(h.folder && { ...h.folder, trouble: said(h.folder.trouble) })
  twins.set(h.twins)
  const d = doc.value
  if (was !== now?.key) project.set(now)
  if (JSON.stringify(exit.value) !== JSON.stringify(h.at)) exit.set(h.at)
  // Tabs of earlier versions go out from where they are seen first.
  if (mode === 'panel' && now && h.at.place !== NOWHERE && d.tabs.some((x) => x.at === undefined && inView(x))) {
    doc.update((o) => ({ ...o, tabs: o.tabs.map((x) => (x.at === undefined && inView(x) ? { ...x, at: h.at.place } : x)) }))
    persist(doc.value)
  }
  if (before !== scene()) {
    if (before && d.active) front.set(before, d.active)
    if (mode === 'panel') {
      const seen = doc.value.tabs.filter(inView),
        next = seen.find((x) => x.id === front.get(scene() ?? '')) ?? seen.find((x) => x.id === d.active) ?? seen[0]
      doc.set({ version: 1, tabs: doc.value.tabs, ...(next ? { active: next.id } : {}) })
      if (!next) view.set('tree')
    }
  }
  sources.set(h.sources.filter(here))
  // Orca may know a workspace before it lists it, as while another computer connects.
  const lost = h.at.place === NOWHERE
  if ((now && !lost) || workspace === null) tries = 0
  // Nothing can connect while the place is not known.
  else if (tries < 6 || lost) setTimeout(() => n === asked && void refreshSources().catch(() => {}), 500 * 2 ** Math.min(tries++, 5))
  secretsKept.set(h.secrets)
  connected.set(h.connected)
  connecting.set(h.connecting)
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
    const all = tabs as (Tab | Asked)[],
      own = all.filter((x) => x.kind !== 'settings')
    for (const x of own) openHere(x)
    // It was opened from the sidebar, which has the same tree.
    if (own.length) setDoc((d) => ({ ...d, bare: true }))
    const ask = all.findLast((x) => x.kind === 'settings')
    if (ask) settingsAsked.set(ask)
  }
  host.plugin.on('show', () => void take().catch(failed))
  document.addEventListener('visibilitychange', () => void take().catch(failed))
  await take().catch(failed)
  await recall(doc.value.tabs).catch(failed)
}
/** The language chosen for this plugin; null is the one of Orca. */
export const language = new Cell_<Language | null>(null)
function useLanguage(chosen: unknown): void {
  const own = typeof chosen === 'string' && Object.hasOwn(LANGUAGES, chosen) ? (chosen as Language) : null
  speak(own ?? languageOf(host.locale))
  document.documentElement.lang = tag()
  language.set(own)
}
export async function boot(): Promise<void> {
  // Orca tells its language before it answers anything; until then `host.locale` is the one of the system.
  useLanguage(await host.storage.get('language').catch(() => null))
  host.plugin.on('language', useLanguage)
  if (host.document) {
    // Orca names the file type of binary documents only, so each editor has a page of its own.
    const first = await host.document.get(),
      isSql = mode === 'sql'
    recallPin(first.content.text)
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
        pin(x)
        outside.update((n) => n + 1)
      })
      persist = (d) => {
        const c = d.tabs[0]
        if (c?.kind === 'console' && !s.readOnly && c.sql !== last) {
          last = c.sql
          const text = crlf ? c.sql.replace(/\n/g, '\r\n') : c.sql
          s.change(text)
          pin(text)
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
  host.plugin.on('connections', (p: { connected: string[]; connecting: string[] }) => {
    connected.set(p.connected)
    connecting.set(p.connecting)
  })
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
/** What is being saved and takes its time. */
interface Wait {
  id: number
  text: string
  /** The first try to stop it did not help, or none would: the next ends its connection. */ last: boolean
  stop: () => void
}
export const waits = new Cell_<Wait[]>([])
/** Something that saves, which can be stopped by the name it gets, or as the job it says it is: it may wait for the lock of another for as long as that lasts. */
export async function saving<T>(text: string, f: (run: string, as: (job: string) => string) => Promise<T>, last = false): Promise<T> {
  const run = uuid(),
    id = ++toastId
  let job: string | undefined
  const stop = () => {
    ;(job ? call('job.cancel', { id: job }) : call('data.stop', { run })).catch(failed)
    // Sooner, the worker would take it for the same try.
    setTimeout(() => waits.update((l) => l.map((x) => (x.id === id ? { ...x, last: true } : x))), 3100)
  }
  const shown = setTimeout(() => waits.update((l) => [...l, { id, text, last, stop }]), 1500)
  try {
    return await f(run, (id) => (job = id))
  } finally {
    clearTimeout(shown)
    waits.update((l) => l.filter((x) => x.id !== id))
  }
}
export async function stopJob(id: string): Promise<void> {
  if (!(await call('job.cancel', { id })))
    toast(t('還沒有停下來。再停止一次會中斷它的連線。', 'It has not stopped yet. Stop it again to end its connection.'), 'warn')
}
export const failed = (e: unknown): void => {
  if ((e as ApiError)?.code === 'cancelled') return
  const text = (e as Error).message ?? String(e)
  toast(e instanceof ApiError ? text : said(text), 'error')
}
