import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { DIALECTS, isCql, prettyId, prettyRef, fromThere } from '../shared/dialects.ts'
import { hasAccounts, recompile, toggleTrigger, toggles } from '../shared/admin.ts'
import { createSchema, dropObject, mongoColl, refreshView, renameObject, truncateTable } from '../shared/sqlgen.ts'
import type { DataSource, ObjInfo, ObjKind, ObjRef, Project, TableInfo } from '../shared/types.ts'
import { call, copyText, host } from './api.ts'
import { LANGUAGES, languageOf, said, t, tag } from './i18n.ts'
import { Btn, Icon, type MenuItem, Spin, mod, openMenu, promptBox, Tinted } from './kit.tsx'
import { detectDialog, settingsClosed, sourceDialog } from './manager.tsx'
import { databasesDialog, fresh, listable, othersDialog } from './sources.tsx'
import {
  type Tab,
  allSources,
  centre,
  closeTab,
  connected,
  connecting,
  dirty,
  failed,
  language,
  project,
  mode,
  openConsole,
  openData,
  openDdl as openDdlOf,
  openMain,
  openTab,
  readAgain,
  refreshSources,
  renamed,
  resolveDs,
  settingsInMain,
  sourceOf,
  sources,
  tabsOf,
  toast,
  uid,
  useCell,
  within,
  exit,
  joins,
  agents
} from './store.ts'
import { baseId } from '../shared/places.ts'
import { marks, pinItem, queriesDialog, readMarks } from './marks.tsx'
import { FolderNotes, folderDialog } from './folder.tsx'
import { agentItem, agentsDialog, toAgents } from './agents.tsx'
import { runSql, tableDialog } from './structure.tsx'
import { findDialog } from './find.tsx'
import { usagesDialog } from './tools.tsx'
import { toUrl } from '../shared/url.ts'
import {
  type Row,
  allLive,
  connectAll,
  disconnectAll,
  groupItem,
  groupsOf,
  move as moveRows,
  removeSources,
  rowMenu,
  someOn,
  useRowDrag,
  colorOf
} from './groups.tsx'
import { copyDdl, copySchemaDialog, copyTableDialog, ddlInConsole, runFileDialog, schemaDdlDialog } from './copy.tsx'
import { exportDialog, importDialog } from './transfer.tsx'
import { Exit, RouteNote } from './route.tsx'

type NodeType = 'folder' | 'source' | 'catalog' | 'schema' | 'group' | 'object' | 'columns' | 'column' | 'index' | 'fk' | 'message'
interface Node {
  key: string
  type: NodeType
  name: string
  note?: string
  icon: string
  color?: string
  /** Behind the icon. */ tint?: string | undefined
  /** Asked for on this tab, which then shows what became of it. */ tab?: string
  ds?: DataSource
  catalog?: string
  schema?: string
  kind?: ObjKind
  obj?: ObjInfo
  ref?: ObjRef
  leaf?: boolean
  depth: number
  /** As one of the rows that can be dragged and connected. */
  row?: Row
  bad?: boolean
}
const ICON: Record<ObjKind, string> = {
  table: 'table',
  view: 'view',
  matview: 'view',
  function: 'fn',
  procedure: 'fn',
  sequence: 'seq',
  trigger: 'trig',
  type: 'type',
  synonym: 'fk',
  collection: 'table',
  key: 'key',
  package: 'braces',
  aggregate: 'fn'
}
const GROUPS: [ObjKind, () => string][] = [
  ['table', () => t('資料表', 'Tables')],
  ['collection', () => t('集合', 'Collections')],
  ['key', () => t('鍵', 'Keys')],
  ['view', () => t('檢視表', 'Views')],
  ['matview', () => t('實體化檢視表', 'Materialized views')],
  ['function', () => t('函式', 'Functions')],
  ['aggregate', () => t('彙總函式', 'Aggregates')],
  ['procedure', () => t('預存程序', 'Procedures')],
  ['package', () => t('套件', 'Packages')],
  ['sequence', () => t('序列', 'Sequences')],
  ['trigger', () => t('觸發程序', 'Triggers')],
  ['type', () => t('型別', 'Types')],
  ['synonym', () => t('同義詞', 'Synonyms')]
]
/** How the keys of all that is in the schema of `r` go on after the project and the like. */
const schemaKey = (s: DataSource, r: ObjRef) => `${s.id}${r.catalog ? `/c:${r.catalog}` : ''}/s:${r.schema ?? ''}`
const BROWSE = new Set<ObjKind>(['table', 'view', 'matview', 'collection', 'key'])

/** What the tree offers for a connection, for its tab. */
export let sourceMenu: (s: DataSource) => MenuItem[] = () => []
/** The same for the tab of a table or another object. */
export let tableMenu: (x: ObjTab) => MenuItem[] = () => []
type ObjTab = Extract<Tab, { ref: ObjRef }>
/** The project in view, where one would name an entry. */
const HEAD = '^'
export function Explorer() {
  useCell(connecting)
  const out = useCell(exit),
    via = out.by,
    joined = useCell(joins),
    list = useCell(sources),
    others = useCell(allSources).length - list.length,
    at = useCell(project),
    live = useCell(connected),
    toThem = useCell(agents),
    marked = useCell(marks),
    mid = useCell(centre),
    [open, setOpen] = useState(new Set<string>()),
    [data, setData] = useState(new Map<string, unknown>()),
    [loading, setLoading] = useState(new Set<string>()),
    [sel, setSel] = useState(''),
    [filter, setFilter] = useState(''),
    [port, setPort] = useState({ top: 0, h: 500 }),
    [system, setSystem] = useState(false),
    box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const o = new ResizeObserver(() => setPort((p) => ({ ...p, h: box.current?.clientHeight ?? 500 })))
    if (box.current) o.observe(box.current)
    return () => o.disconnect()
  }, [])

  const fetch_ = async (key: string, f: () => Promise<unknown>) => {
    setLoading((s) => new Set(s).add(key))
    try {
      const v = await f()
      setData((m) => new Map(m).set(key, v))
    } catch (e) {
      setData((m) => new Map(m).set(key, e as Error))
    } finally {
      setLoading((s) => {
        const n = new Set(s)
        n.delete(key)
        return n
      })
    }
  }
  const load = (n: Node, again = false): Promise<void> | undefined => {
    const at = { ds: n.ds?.id ?? '', ...(n.catalog ? { catalog: n.catalog } : {}), ...(again ? { fresh: true } : {}) }
    if (!again && data.has(n.key) && !(data.get(n.key) instanceof Error)) return undefined
    const d = n.ds && DIALECTS[n.ds.kind]
    if (n.type === 'source')
      return fetch_(n.key, async () =>
        d!.catalogs && (!n.ds!.database || n.ds!.databases)
          ? { catalogs: await call('tree.catalogs', { ds: at.ds, ...(again ? { fresh: true } : {}) }) }
          : { schemas: await call('tree.schemas', at) }
      )
    if (n.type === 'catalog') return fetch_(n.key, async () => ({ schemas: await call('tree.schemas', at) }))
    if (n.type === 'schema') return fetch_(n.key, () => call('tree.objects', { ...at, schema: n.schema ?? '' }))
    if (n.type === 'object' && n.ref && BROWSE.has(n.ref.kind) && n.ref.kind !== 'key')
      return fetch_(n.key, () => call('tree.table', { ds: n.ds!.id, ref: n.ref! }))
    return undefined
  }
  const expand = (n: Node, on = !open.has(n.key)) => {
    if (n.leaf) return
    setOpen((s) => {
      const x = new Set(s)
      if (on) x.add(n.key)
      else x.delete(n.key)
      return x
    })
    if (on) void load(n)
  }

  useEffect(() => void readMarks().catch(failed), [])
  const nodes = useMemo(() => {
    const out: Node[] = [],
      q = filter.trim().toLowerCase()
    const kids = (n: Node) => {
      const v = data.get(n.key),
        dep = n.depth + 1
      if (v instanceof Error) {
        out.push({ key: `${n.key}!`, type: 'message', name: v.message.split('\n')[0]!, icon: 'x', depth: dep, leaf: true, bad: true })
        return
      }
      if (v === undefined) {
        if (n.type !== 'group' && n.type !== 'folder' && n.type !== 'columns')
          out.push({
            key: `${n.key}…`,
            type: 'message',
            name: loading.has(n.key) ? t('載入中…', 'Loading…') : '',
            icon: '',
            depth: dep,
            leaf: true
          })
        return
      }
      const base = { ds: n.ds!, ...(n.catalog ? { catalog: n.catalog } : {}) },
        d = DIALECTS[n.ds!.kind]
      if (n.type === 'source' || n.type === 'catalog') {
        // Pinned ones are at hand without opening their schema.
        if (n.type === 'source')
          for (const { ref } of marked.pins.filter((p) => p.ds === baseId(n.ds!.id) && (!q || p.ref.name.toLowerCase().includes(q))))
            add({
              ...base,
              key: `${n.key}/pin:${JSON.stringify(ref)}`,
              type: 'object',
              name: ref.name,
              icon: 'star',
              color: 'var(--key)',
              obj: { name: ref.name, kind: ref.kind, ...(ref.detail ? { detail: ref.detail } : {}) },
              ref,
              ...(ref.catalog ? { catalog: ref.catalog } : {}),
              schema: ref.schema ?? '',
              kind: ref.kind,
              depth: dep,
              leaf: true,
              note: [ref.catalog, ref.schema].filter(Boolean).join('.')
            })
        const x = v as { catalogs?: { name: string; current: boolean }[]; schemas?: { name: string; current: boolean }[] }
        for (const c of x.catalogs ?? [])
          add({
            ...base,
            key: `${n.key}/c:${c.name}`,
            type: 'catalog',
            name: c.name,
            icon: 'db',
            catalog: c.name,
            depth: dep,
            ...(c.current ? { note: t('預設', 'default') } : {})
          })
        const l = (x.schemas ?? []).filter(
          (s) => system || !d.systemSchemas?.test(s.name) || s.current || n.ds!.databases?.includes(s.name)
        )
        // A database without schemas shows its objects directly.
        if (l.length === 1 && l[0]!.name === '') {
          const s: Node = { ...base, key: `${n.key}/s:`, type: 'schema', name: '', icon: 'schema', schema: '', depth: n.depth }
          if (!data.has(s.key) && !loading.has(s.key)) queueMicrotask(() => void load(s))
          kids(s)
        } else
          for (const s of l)
            add({
              ...base,
              key: `${n.key}/s:${s.name}`,
              type: 'schema',
              name: s.name,
              icon: 'schema',
              schema: s.name,
              depth: dep,
              ...(s.current ? { note: t('預設', 'default') } : {})
            })
      } else if (n.type === 'schema') {
        const all = v as ObjInfo[]
        if (!all.length) out.push({ key: `${n.key}∅`, type: 'message', name: t('（空的）', '(empty)'), icon: '', depth: dep, leaf: true })
        for (const [kind, label] of GROUPS) {
          const l = all.filter((o) => o.kind === kind && (!q || o.name.toLowerCase().includes(q)))
          if (!l.length) continue
          const g: Node = {
            ...base,
            key: `${n.key}/${kind}`,
            type: 'group',
            name: label(),
            note: String(l.length),
            icon: ICON[kind],
            schema: n.schema!,
            kind,
            depth: dep
          }
          out.push(g)
          if (open.has(g.key) || q)
            for (const o of l) {
              const ref: ObjRef = {
                ...(n.catalog ? { catalog: n.catalog } : {}),
                ...(n.schema ? { schema: n.schema } : {}),
                name: o.name,
                kind,
                ...(o.detail && (kind === 'function' || kind === 'procedure' || kind === 'trigger') ? { detail: o.detail } : {})
              }
              add({
                ...base,
                key: `${g.key}/${o.name}\0${o.detail ?? ''}`,
                type: 'object',
                name: o.name,
                icon: ICON[kind],
                obj: o,
                ref,
                schema: n.schema!,
                kind,
                depth: dep + 1,
                leaf: !BROWSE.has(kind) || kind === 'key',
                note: kind === 'function' || kind === 'procedure' ? `(${o.detail ?? ''})` : (o.comment ?? o.detail ?? '')
              })
            }
        }
      } else if (n.type === 'object') {
        const x = v as TableInfo | null
        for (const c of x?.columns ?? [])
          out.push({
            ...base,
            key: `${n.key}/${c.name}`,
            type: 'column',
            name: c.name,
            note: `${c.type}${c.nullable ? '' : ' · not null'}${c.comment ? ` · ${c.comment}` : ''}`,
            icon: x!.primaryKey?.columns.includes(c.name) ? 'key' : x!.foreignKeys.some((f) => f.columns.includes(c.name)) ? 'fk' : 'col',
            ...(x!.primaryKey?.columns.includes(c.name) ? { color: 'var(--key)' } : {}),
            ref: n.ref!,
            depth: dep,
            leaf: true
          })
        for (const i of x?.indexes ?? [])
          out.push({
            ...base,
            key: `${n.key}/i:${i.name}`,
            type: 'index',
            name: i.name,
            note: `(${i.columns.join(', ')})${i.unique ? ' unique' : ''}`,
            icon: 'idx',
            ref: n.ref!,
            depth: dep,
            leaf: true
          })
        for (const f of x?.foreignKeys ?? [])
          out.push({
            ...base,
            key: `${n.key}/f:${f.name}`,
            type: 'fk',
            name: f.name,
            note: `→ ${f.refTable} (${f.refColumns.join(', ')})`,
            icon: 'fk',
            ref: n.ref!,
            depth: dep,
            leaf: true
          })
      }
    }
    const add = (n: Node) => {
      out.push(n)
      if (!n.leaf && open.has(n.key)) kids(n)
    }
    const sourceNode = (s: DataSource, depth: number, under: string, project?: Project | null) =>
      add({
        row: { key: under + s.id, ds: s, members: [s], project },
        key: under + s.id,
        type: 'source',
        name: s.name,
        icon: 'db',
        note: [
          DIALECTS[s.kind].label,
          s.careful && t('正式', 'care'),
          s.readOnly && 'RO',
          toAgents(s) && 'agent',
          via && (s.direct || !fromThere(s.kind)) && t('從這台電腦', 'from this computer'),
          !s.projects
            ? at && t('所有專案', 'all projects')
            : at && s.projects.length > 1 && t('{0} 個專案', '{0} projects', s.projects.length)
        ]
          .filter(Boolean)
          .join(' · '),
        tint: s.color,
        ds: s,
        depth
      })
    /** Groups first, in the order of their first member, then the connections in none. */
    const section = (l: DataSource[], depth: number, under: string, project?: Project | null) => {
      for (const group of groupsOf(l)) {
        const members = l.filter((s) => s.folder === group),
          key = `${under}folder:${group}`
        out.push({
          key,
          type: 'folder',
          name: group,
          note: String(members.length),
          icon: 'schema',
          tint: colorOf({ key, group, members }),
          depth,
          row: { key, group, members, project }
        })
        if (open.has(key)) for (const s of members) sourceNode(s, depth + 1, under, project)
      }
      for (const s of l) if (!s.folder) sourceNode(s, depth, under, project)
    }
    if (at) section(list, 0, '')
    else {
      // With no project in view, each one's connections are under its name.
      for (const p of new Map(list.flatMap((s) => (s.projects ?? []).map((x) => [x.key, x]))).values()) {
        const key = `project:${p.key}`,
          members = list.filter((s) => within(s, p))
        out.push({ key, type: 'folder', name: p.name, icon: 'schema', depth: 0, row: { key, members, project: p } })
        if (open.has(key)) section(members, 1, `${key}/`, p)
      }
      section(
        list.filter((s) => !s.projects),
        0,
        '',
        null
      )
    }
    return out
  }, [list, open, data, loading, filter, system, at, toThem, marked, tag()])

  const refresh = (n: Node) => {
    if (n.tab !== undefined) {
      const at = `/${schemaKey(n.ds!, n.ref!)}/`
      renew((k) => `/${k}/`.includes(at))
      readAgain(n.tab)
      return
    }
    const root =
      n.type === 'group' || n.type === 'object' || n.type === 'column'
        ? (nodes.find((x) => x.type === 'schema' && n.key.startsWith(x.key + '/')) ?? n)
        : n
    setData((m) => new Map([...m].filter(([k]) => k !== root.key && !k.startsWith(root.key + '/'))))
    void load(root, true)
    for (const x of nodes) if (x.key.startsWith(root.key + '/') && open.has(x.key) && x.type !== 'group') void load(x, true)
  }
  /** Reads again what is about something that changed. */
  const renew = (about: (key: string) => boolean) => {
    const seen = nodes.filter((x) => about(x.key) && open.has(x.key))
    setData((m) => new Map([...m].filter(([k]) => !about(k))))
    // What is out of sight is read when it is opened.
    setOpen((o) => new Set([...o].filter((k) => !about(k) || seen.some((x) => x.key === k))))
    for (const x of seen) if (x.type !== 'group') void load({ ...x, ds: sourceOf(x.ds!.id) ?? x.ds! }, true)
  }
  /** Reads them again: after their settings changed, or once they can be reached. */
  const reload = async (ids: string[]) => {
    await refreshSources()
    renew_.current((k) => ids.some((id) => k.includes(id)))
  }
  const renew_ = useRef(renew)
  renew_.current = renew
  // Also those that were saved in the main area; of settings that are open here, once they are closed.
  useEffect(() => {
    const saved = new Set<string>(),
      on = host.plugin.on('saved', (p: { id: string }) => {
        saved.add(p.id)
        void settingsClosed()
          .then(() => {
            const l = [...saved]
            saved.clear()
            return l.length ? reload(l) : undefined
          })
          .catch(failed)
      })
    return () => on.dispose()
  }, [])
  const way = useRef(out)
  useEffect(() => {
    // The same names may lead to other servers now.
    if (way.current.place === out.place && way.current.by !== out.by) void reload(list.map((s) => s.id)).catch(failed)
    way.current = out
  }, [out])
  const connect = (n: Node) => {
    setOpen((o) => new Set(o).add(n.key))
    refresh(n)
  }
  const disconnect = async (l: DataSource[]) => {
    const off = await disconnectAll(l)
    setOpen((o) => new Set([...o].filter((k) => !off.some((s) => k.includes(s.id)))))
  }
  /** All of a group or a project, which shows that it is at work. */
  const connectRow = async (r: Row) => {
    setLoading((s) => new Set(s).add(r.key))
    await connectAll(r.members)
    // Of the connection or anything in it, also where a closed group hides it.
    const bad = r.members.filter((s) => [...data].some(([k, v]) => v instanceof Error && `/${k}/`.includes(`/${s.id}/`)))
    if (bad.length) await reload(bad.map((s) => s.id))
    setLoading((s) => new Set([...s].filter((k) => k !== r.key)))
  }
  const add = () => sourceDialog(undefined, { source: fresh('postgres') })
  const edit = async (s?: DataSource) => {
    if (!(await settingsInMain(s))) await sourceDialog(s)
  }
  /** Those listed together with it, among which the keys move it. */
  const beside = (n: Node) =>
    nodes.filter(
      (x) =>
        x.type === 'source' &&
        x.depth === n.depth &&
        x.ds!.folder === n.ds!.folder &&
        x.key.slice(0, -x.ds!.id.length) === n.key.slice(0, -n.ds!.id.length)
    )
  const wasOpen = useRef(false)
  const drag = useRowDrag()
  const activate = (n: Node) => {
    if (n.type === 'object' && n.ref) {
      if (BROWSE.has(n.ref.kind)) openData(n.ds!, n.ref)
      else openDdl(n)
    } else if (n.type === 'column' || n.type === 'index' || n.type === 'fk') openData(n.ds!, n.ref!)
    else expand(n)
  }
  const openDdl = (n: Node) => openDdlOf(n.ds!, n.ref!)
  const ctx = (n: Node) => ({ ...(n.catalog ? { catalog: n.catalog } : {}), ...(n.schema ? { schema: n.schema } : {}) })
  /** `then`: for its tabs, before they are read again. */
  const exec = async (n: Node, sql: string[], title: string, danger = false, then?: () => void) => {
    // A tab may come with a file of someone else. What tells routines apart is SQL, so only what the database itself says is taken.
    if (n.tab !== undefined && n.ref!.detail !== undefined) {
      const { kind, name, detail } = n.ref!,
        all = await call('tree.objects', { ds: n.ds!.id, ...(n.catalog ? { catalog: n.catalog } : {}), schema: n.schema ?? '' })
      if (!all.some((x) => x.kind === kind && x.name === name && (x.detail ?? '') === detail))
        throw new Error(t('資料庫裡找不到「{0}」', '{0} is not in the database', name))
    }
    if (
      !(await runSql(n.ds!, n.catalog, sql, {
        title,
        danger,
        ...(n.schema && n.ds!.kind === 'mongodb' ? { schema: n.schema } : n.schema && n.ds!.kind === 'redis' ? { schema: n.schema } : {})
      }))
    )
      return
    if (n.tab !== undefined) then?.()
    refresh(n)
  }
  const generate = async (n: Node, kind: 'select' | 'insert' | 'update' | 'delete') => {
    const k = n.ds!.kind,
      info = await call('tree.table', { ds: n.ds!.id, ref: n.ref! }),
      cols = info?.columns.filter((c) => !c.generated) ?? [],
      q = (s: string) => prettyId(k, s),
      tb = prettyRef(k, n.ref!),
      key = info?.primaryKey?.columns ?? cols.slice(0, 1).map((c) => c.name),
      where = `WHERE ${key.map((c) => `${q(c)} = :${c.replace(/\W/g, '_')}`).join(' AND ')}`
    if (k === 'mongodb') {
      openConsole(n.ds, {
        ...ctx(n),
        sql: {
          select: `${mongoColl(n.name)}.find({ }).limit(100)`,
          insert: `${mongoColl(n.name)}.insertOne({ })`,
          update: `${mongoColl(n.name)}.updateOne({ _id: ObjectId("") }, { $set: { } })`,
          delete: `${mongoColl(n.name)}.deleteOne({ _id: ObjectId("") })`
        }[kind]
      })
      return
    }
    const val = cols.filter((c) => !c.auto)
    openConsole(n.ds, {
      ...ctx(n),
      sql: {
        select: `SELECT ${cols.map((c) => q(c.name)).join(', ') || '*'}\nFROM ${tb}\n${where};`,
        insert: `INSERT INTO ${tb} (${val.map((c) => q(c.name)).join(', ')})\nVALUES (${val.map((c) => `:${c.name.replace(/\W/g, '_')}`).join(', ')});`,
        update: `UPDATE ${tb}\nSET ${cols
          .filter((c) => !key.includes(c.name))
          .map((c) => `${q(c.name)} = :${c.name.replace(/\W/g, '_')}`)
          .join(',\n    ')}\n${where};`,
        delete: `DELETE FROM ${tb}\n${where};`
      }[kind]
    })
  }
  const routine = async (n: Node) => {
    const k = n.ds!.kind,
      args = (n.ref!.detail ?? '')
        .split(',')
        .filter((x) => x.trim())
        .map((_, i) => `:arg${i + 1}`)
        .join(', '),
      tb = prettyRef(k, n.ref!)
    openConsole(n.ds, {
      ...ctx(n),
      sql:
        n.kind === 'procedure'
          ? k === 'sqlserver'
            ? `EXEC ${tb}`
            : k === 'oracle'
              ? `BEGIN ${tb}(${args}); END;`
              : `CALL ${tb}(${args})`
          : k === 'oracle'
            ? `SELECT ${tb}(${args}) FROM dual`
            : `SELECT ${tb}(${args})`
    })
  }
  const folderMenu = (r: Row): MenuItem[] =>
    rowMenu(
      r,
      r.project ? list.filter((s) => within(s, r.project!)) : r.project === null ? list.filter((s) => !s.projects) : list,
      () => connectRow(r),
      () => disconnect(r.members)
    )
  /** `tab`: for the tab of a connection, which may not be in sight in the tree. */
  const menu = (n: Node, tab = false): MenuItem[] => {
    const s = n.ds,
      d = s && DIALECTS[s.kind],
      write = !!s && !s.readOnly,
      sql = !!d?.sql
    if (n.type === 'message')
      return [
        {
          label: t('複製訊息', 'Copy message'),
          icon: 'copy',
          run: () => {
            copyText(n.name)
          }
        }
      ]
    if (n.type === 'folder') return folderMenu(n.row!)
    const runFile = {
        label: t('執行 SQL 檔…', 'Run SQL file…'),
        icon: 'play',
        disabled: !write,
        run: async () => {
          if (await runFileDialog(s!, ctx(n))) refresh(n)
        }
      },
      make: MenuItem[] = createSchema(s!.kind, 'x')
        ? [
            {
              label: d!.catalogs ? t('新增 schema…', 'New schema…') : t('新增資料庫…', 'New database…'),
              icon: 'plus',
              disabled: !write,
              run: async () => {
                const title = d!.catalogs ? t('新增 schema', 'New schema') : t('新增資料庫', 'New database'),
                  name = (await promptBox({ title, label: t('名稱', 'Name'), value: '', ok: t('下一步', 'Next') }))?.trim()
                if (!name || !(await runSql(s!, n.catalog, [createSchema(s!.kind, name)!], { title }))) return
                // Where only some databases are listed, the new one is among them.
                if (s!.databases && !d!.catalogs) await call('ds.assign', { id: s!.id, databases: [...s!.databases, name] })
                await reload([s!.id])
              }
            }
          ]
        : []
    if (n.type === 'source')
      return [
        { label: t('新增主控台', 'New console'), icon: 'term', run: () => openConsole(s) },
        { label: t('尋找物件…', 'Find object…'), icon: 'search', key: `${mod}⇧O`, run: () => findDialog(s!) },
        runFile,
        ...make,
        ...(tab ? [] : [{ label: t('重新整理', 'Refresh'), icon: 'refresh', run: () => refresh(n) }]),
        someOn([s!])
          ? { label: t('中斷連線', 'Disconnect'), icon: 'unplug', run: () => disconnect([s!]) }
          : { label: t('連線', 'Connect'), icon: 'plug', run: () => (tab ? connectRow(n.row!) : connect(n)) },
        {
          label: t('使用者與權限', 'Users and permissions'),
          icon: 'key',
          disabled: !hasAccounts(s!.kind),
          run: () => openTab({ id: uid(), kind: 'accounts', title: t('使用者與權限', 'Users'), ds: s!.id, dsName: s!.name })
        },
        null,
        { label: t('設定…', 'Properties…'), icon: 'gear', run: () => edit(s!) },
        {
          label: t('選擇資料庫…', 'Choose databases…'),
          icon: 'db',
          disabled: !listable(s!.kind),
          run: async () => {
            if (await databasesDialog(s!)) await reload([s!.id])
          }
        },
        {
          label: t('複製連線網址', 'Copy URL'),
          icon: 'copy',
          disabled: !toUrl(s!),
          run: () => {
            if (copyText(toUrl(s!))) toast(t('已複製，不含密碼', 'Copied, without the password'))
          }
        },
        ...(at && s!.projects?.length !== 1
          ? [
              {
                label: t('移到專案「{0}」', 'Move to project {0}', at.name),
                icon: 'schema',
                run: () => call('ds.assign', { id: s!.id, projects: [at] })
              }
            ]
          : []),
        ...(at && s!.projects && s!.projects.length > 1
          ? [
              {
                label: t('從專案「{0}」移除', 'Remove from project {0}', at.name),
                icon: 'schema',
                run: () => call('ds.assign', { id: s!.id, projects: s!.projects!.filter((x) => x.key !== at.key) })
              }
            ]
          : []),
        ...(s!.projects
          ? [
              {
                label: t('改為所有專案共用', 'Share with all projects'),
                icon: 'schema',
                run: () => call('ds.assign', { id: s!.id, projects: [] })
              }
            ]
          : []),
        agentItem(s!),
        groupItem([s!], n.row!.project ? list.filter((x) => within(x, n.row!.project!)) : list),
        { label: t('複製一份', 'Duplicate'), icon: 'copy', run: () => call('ds.duplicate', { id: s!.id }) },
        ...(tab
          ? []
          : [
              {
                label: system ? t('隱藏系統 schema', 'Hide system schemas') : t('顯示系統 schema', 'Show system schemas'),
                run: () => setSystem(!system)
              }
            ]),
        null,
        { label: t('移除…', 'Remove…'), icon: 'trash', danger: true, run: () => removeSources([s!]) }
      ]
    const common: MenuItem[] = [
      { label: t('重新整理', 'Refresh'), icon: 'refresh', run: () => refresh(n) },
      {
        label: t('複製名稱', 'Copy name'),
        icon: 'copy',
        run: () => {
          if (copyText(n.ref && n.type === 'object' ? prettyRef(s!.kind, n.ref) : n.name)) toast(t('已複製', 'Copied'))
        }
      },
      ...(n.type === 'object' && n.ref ? [pinItem(s!, n.ref)] : [])
    ]
    const accounts = {
      label: t('使用者與權限', 'Users and permissions'),
      icon: 'key',
      disabled: !d || !hasAccounts(s!.kind),
      run: () =>
        openTab({
          id: uid(),
          kind: 'accounts',
          title: t('使用者與權限', 'Users'),
          ds: s!.id,
          dsName: s!.name,
          ...(n.catalog ? { catalog: n.catalog } : {})
        })
    }
    if (n.type === 'catalog')
      return [
        { label: t('新增主控台', 'New console'), icon: 'term', run: () => openConsole(s, ctx(n)) },
        runFile,
        ...make,
        accounts,
        ...common
      ]
    if (n.type === 'schema' || n.type === 'group')
      return [
        { label: t('新增主控台', 'New console'), icon: 'term', run: () => openConsole(s, ctx(n)) },
        {
          label: t('新增資料表…', 'New table…'),
          icon: 'plus',
          disabled: !write || !d!.editStructure,
          run: async () => {
            if (await tableDialog(s!, n.catalog, { ...(n.schema ? { schema: n.schema } : {}) })) refresh(n)
          }
        },
        null,
        {
          label: t('關聯圖', 'Diagram'),
          icon: 'graph',
          disabled: !d!.foreignKeys && s!.kind !== 'mongodb',
          run: () =>
            openTab({
              id: uid(),
              kind: 'diagram',
              title: n.schema || s!.name,
              ds: s!.id,
              dsName: s!.name,
              ...(n.catalog ? { catalog: n.catalog } : {}),
              schema: n.schema ?? ''
            })
        },
        {
          label: t('全文搜尋…', 'Search data…'),
          icon: 'search',
          disabled: !(sql && !isCql(s!.kind) && !['dynamodb', 'couchbase'].includes(s!.kind)) && s!.kind !== 'mongodb',
          run: () =>
            openTab({
              id: uid(),
              kind: 'search',
              title: t('搜尋 {0}', 'Search {0}', n.schema ?? ''),
              ds: s!.id,
              dsName: s!.name,
              ...(n.catalog ? { catalog: n.catalog } : {}),
              schema: n.schema ?? ''
            })
        },
        {
          label: t('產生 DDL…', 'Generate DDL…'),
          icon: 'braces',
          disabled: !d!.editStructure,
          run: () => schemaDdlDialog(s!, { ...(n.catalog ? { catalog: n.catalog } : {}), schema: n.schema ?? '' })
        },
        {
          label: t('匯出與匯入', 'Move data'),
          icon: 'save',
          items: [
            {
              label: t('匯出為 SQL（dump）…', 'Dump to SQL…'),
              icon: 'save',
              disabled: !d!.editStructure,
              run: () =>
                exportDialog({
                  ds: s!,
                  name: `${n.schema || s!.name}`,
                  title: t('匯出 {0}', 'Dump {0}', n.schema),
                  from: {
                    type: 'dump',
                    schema: n.schema ?? '',
                    ddl: true,
                    data: true,
                    empty: false,
                    ...(n.catalog ? { catalog: n.catalog } : {})
                  }
                })
            },
            {
              label: t('複製到其他連線…', 'Copy to another connection…'),
              icon: 'copy',
              disabled: s!.kind === 'redis',
              run: async () => {
                const at = { ...(n.catalog ? { catalog: n.catalog } : {}), schema: n.schema ?? '' },
                  all = await call('tree.objects', { ds: s!.id, ...at }),
                  to = await copySchemaDialog(
                    s!,
                    at,
                    all.filter((x) => x.kind === 'table' || x.kind === 'collection').map((x) => x.name)
                  )
                await refreshSources()
                for (const x of to ? nodes.filter((y) => y.type === 'source' && y.ds!.id === to && open.has(y.key)) : [])
                  refresh({ ...x, ds: sourceOf(to!) ?? x.ds! })
              }
            },
            null,
            {
              label: t('匯入檔案為新資料表…', 'Import file as new table…'),
              icon: 'up',
              disabled: !write || s!.kind === 'redis',
              run: async () => {
                if (await importDialog({ ds: s!, ...(n.catalog ? { catalog: n.catalog } : {}), schema: n.schema ?? '' })) refresh(n)
              }
            },
            runFile
          ]
        },
        null,
        ...common
      ]
    if (n.type !== 'object')
      return [
        {
          label: t('複製名稱', 'Copy name'),
          icon: 'copy',
          run: () => {
            copyText(n.type === 'column' ? prettyId(s!.kind, n.name) : n.name)
          }
        },
        { label: t('開啟資料', 'Open data'), icon: 'table', run: () => openData(s!, n.ref!) },
        { label: t('開啟結構', 'Open structure'), icon: 'braces', run: () => openDdl({ ...n, name: n.ref!.name }) }
      ]
    const table = n.kind === 'table',
      data_ = BROWSE.has(n.kind!),
      coll = n.kind === 'collection'
    return [
      ...(data_ ? [{ label: t('開啟資料', 'Open data'), icon: 'table', key: 'Enter', run: () => openData(s!, n.ref!) }] : []),
      {
        label: n.kind === 'key' ? t('鍵的資訊', 'Key details') : t('結構與 DDL', 'Structure and DDL'),
        icon: 'braces',
        run: () => openDdl(n)
      },
      ...(n.kind === 'function' || n.kind === 'procedure' ? [{ label: t('執行…', 'Run…'), icon: 'play', run: () => routine(n) }] : []),
      null,
      ...(n.kind !== 'key'
        ? [
            {
              label: t('產生 SQL', 'Generate SQL'),
              icon: 'term',
              items: [
                ...(data_ && (sql || coll)
                  ? (['select', 'insert', 'update', 'delete'] as const).map((k) => ({
                      label: coll ? { select: 'find', insert: 'insertOne', update: 'updateOne', delete: 'deleteOne' }[k] : k.toUpperCase(),
                      run: () => generate(n, k)
                    }))
                  : []),
                null,
                { label: t('複製 DDL', 'Copy DDL'), icon: 'copy', run: () => copyDdl(s!, n.ref!) },
                { label: t('在主控台開啟 DDL', 'DDL in a console'), icon: 'braces', run: () => ddlInConsole(s!, n.ref!) }
              ]
            }
          ]
        : []),
      null,
      ...(table && d!.foreignKeys
        ? [
            {
              label: t('關聯圖', 'Diagram'),
              icon: 'graph',
              run: () =>
                openTab({
                  id: uid(),
                  kind: 'diagram' as const,
                  title: n.name,
                  ds: s!.id,
                  dsName: s!.name,
                  ...(n.catalog ? { catalog: n.catalog } : {}),
                  schema: n.schema ?? '',
                  table: n.name
                })
            }
          ]
        : []),
      ...(data_
        ? [
            {
              label: t('匯出與匯入', 'Move data'),
              icon: 'save',
              items: [
                ...(data_
                  ? [
                      {
                        label: t('匯出資料…', 'Export data…'),
                        icon: 'save',
                        run: () => exportDialog({ ds: s!, name: n.name, ref: n.ref!, from: { type: 'table', ref: n.ref! } })
                      }
                    ]
                  : []),
                ...(table && d!.editStructure
                  ? [
                      {
                        label: t('匯出為 SQL（dump）…', 'Dump to SQL…'),
                        run: () =>
                          exportDialog({
                            ds: s!,
                            name: n.name,
                            title: t('匯出 {0}', 'Dump {0}', n.name),
                            from: {
                              type: 'dump',
                              schema: n.schema ?? '',
                              tables: [n.name],
                              ddl: true,
                              data: true,
                              empty: false,
                              ...(n.catalog ? { catalog: n.catalog } : {})
                            }
                          })
                      }
                    ]
                  : []),
                ...(table || coll
                  ? [
                      {
                        label: t('匯入檔案…', 'Import file…'),
                        icon: 'up',
                        disabled: !write,
                        run: async () => {
                          if ((await importDialog({ ds: s!, ref: n.ref!, schema: n.schema ?? '' })) && n.tab !== undefined) refresh(n)
                        }
                      },
                      { label: t('複製到其他資料庫…', 'Copy to another database…'), icon: 'copy', run: () => copyTableDialog(s!, n.ref!) }
                    ]
                  : [])
              ]
            }
          ]
        : []),
      null,
      ...(table && d!.editStructure
        ? [
            {
              label: t('修改資料表…', 'Modify table…'),
              icon: 'edit',
              disabled: !write,
              run: async () => {
                const i = await call('tree.table', { ds: s!.id, ref: n.ref! })
                const name = i && (await tableDialog(s!, n.catalog, i))
                if (!name) return
                if (n.tab !== undefined) renamed(s!, n.ref!, name)
                refresh(n)
              }
            }
          ]
        : []),
      ...(n.kind === 'matview' && s!.kind !== 'clickhouse' && !isCql(s!.kind)
        ? [
            {
              label: t('重新整理實體化檢視表', 'Refresh materialized view'),
              disabled: !write,
              run: () => exec(n, [refreshView(s!.kind, n.ref!)], t('重新整理', 'Refresh'))
            }
          ]
        : []),
      ...(sql && n.kind !== 'key'
        ? [
            {
              label: t('尋找使用處…', 'Find usages…'),
              icon: 'search',
              run: () => usagesDialog(s!, { ...(n.catalog ? { catalog: n.catalog } : {}), schema: n.schema ?? '' }, n.name)
            }
          ]
        : []),
      ...(n.kind === 'trigger'
        ? ([false, true] as const).flatMap((on) => {
            const x = toggleTrigger(s!.kind, n.ref!, on),
              label = on ? t('啟用觸發程序', 'Enable trigger') : t('停用觸發程序', 'Disable trigger')
            return x ? [{ label, disabled: !write, run: () => exec(n, x, label) }] : []
          })
        : []),
      ...(table && ['postgres', 'greenplum', 'sqlserver', 'oracle'].includes(s!.kind)
        ? [
            {
              label: t('停用／啟用觸發程序與約束…', 'Disable / enable triggers and constraints…'),
              disabled: !write,
              run: async () => {
                const i = await call('tree.table', { ds: s!.id, ref: n.ref! }),
                  l = i ? toggles(s!.kind, i) : []
                openMenu(
                  { clientX: innerWidth / 3, clientY: innerHeight / 3, preventDefault() {} },
                  l.map((x) => {
                    const label =
                      x.what === 'triggers'
                        ? x.on
                          ? t('啟用所有觸發程序', 'Enable all triggers')
                          : t('停用所有觸發程序', 'Disable all triggers')
                        : x.on
                          ? t('啟用外鍵與檢查條件', 'Enable foreign keys and checks')
                          : t('停用外鍵與檢查條件', 'Disable foreign keys and checks')
                    return { label, run: () => exec(n, x.sql, label) }
                  })
                )
              }
            }
          ]
        : []),
      ...(recompile(s!.kind, n.ref!)
        ? [
            {
              label: t('重新編譯', 'Recompile'),
              icon: 'refresh',
              disabled: !write,
              run: () => exec(n, recompile(s!.kind, n.ref!)!, t('重新編譯', 'Recompile'))
            }
          ]
        : []),
      ...(!['function', 'aggregate', 'procedure', 'trigger', 'key', 'package', 'type'].includes(n.kind!) &&
      !isCql(s!.kind) &&
      s!.kind !== 'dynamodb' &&
      s!.kind !== 'couchbase'
        ? [
            {
              label: t('重新命名…', 'Rename…'),
              disabled: !write,
              run: async () => {
                const v = await promptBox({
                  title: t('重新命名 {0}', 'Rename {0}', n.name),
                  label: t('新名稱', 'New name'),
                  value: n.name,
                  ok: t('下一步', 'Next')
                })
                if (v && v !== n.name)
                  await exec(n, [renameObject(s!.kind, n.ref!, v)], t('重新命名', 'Rename'), false, () => renamed(s!, n.ref!, v))
              }
            }
          ]
        : []),
      null,
      ...(table && sql && s!.kind !== 'dynamodb' && s!.kind !== 'keyspaces'
        ? [
            {
              label: t('清空資料…', 'Truncate…'),
              danger: true,
              disabled: !write,
              run: () => exec(n, [truncateTable(s!.kind, n.ref!)], t('清空 {0} 的所有資料？', 'Delete all rows of {0}?', n.name), true)
            }
          ]
        : []),
      ...(s!.kind !== 'dynamodb' && s!.kind !== 'couchbase'
        ? [
            {
              label: t('刪除…', 'Drop…'),
              icon: 'trash',
              danger: true,
              disabled: !write,
              run: () =>
                exec(
                  n,
                  [dropObject(s!.kind, n.ref!)],
                  t('刪除 {0}？此動作無法復原。', 'Drop {0}? This cannot be undone.', n.name),
                  true,
                  () => {
                    // What was typed there may be the only copy now.
                    for (const x of tabsOf(s!, n.ref!)) if (!dirty.has(x.id)) closeTab(x.id)
                  }
                )
            }
          ]
        : []),
      null,
      ...common
    ]
  }
  const i = nodes.findIndex((n) => n.key === sel),
    ROW = 24,
    r0 = Math.max(0, Math.floor(port.top / ROW) - 5),
    r1 = Math.min(nodes.length, Math.ceil((port.top + port.h) / ROW) + 5)
  const move = (k: number) => {
    const n = nodes[Math.max(0, Math.min(nodes.length - 1, k))]
    if (!n) return
    setSel(n.key)
    const y = nodes.indexOf(n) * ROW,
      el = box.current!
    if (y < el.scrollTop) el.scrollTop = y
    else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight
  }
  const onKey = (e: KeyboardEvent) => {
    const n = nodes[i]
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (n?.type !== 'source') return
      const l = beside(n),
        after = e.key === 'ArrowDown',
        to = l[l.indexOf(n) + (after ? 1 : -1)]
      if (to) void moveRows({ ids: [n.ds!.id], near: { id: to.ds!.id, after } }).catch(failed)
    } else if (e.key === 'ArrowDown') move(i + 1)
    else if (e.key === 'ArrowUp') move(i < 0 ? 0 : i - 1)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(nodes.length - 1)
    else if (!n) return
    else if (e.key === 'ArrowRight') {
      if (!n.leaf && !open.has(n.key)) expand(n, true)
      else move(i + 1)
    } else if (e.key === 'ArrowLeft') {
      if (open.has(n.key)) expand(n, false)
      else {
        let p = i - 1
        while (p >= 0 && nodes[p]!.depth >= n.depth) p--
        if (p >= 0) move(p)
      }
    } else if (e.key === 'Enter') activate(n)
    else if (e.key === 'F5') refresh(n)
    else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const b = box.current!.getBoundingClientRect()
      openMenu({ clientX: b.left + 40, clientY: b.top + (i + 1) * ROW - box.current!.scrollTop, preventDefault() {} }, menu(n))
    } else return
    e.preventDefault()
  }
  sourceMenu = (s) =>
    menu(
      nodes.find((x) => x.type === 'source' && x.ds!.id === s.id) ?? {
        key: s.id,
        type: 'source',
        name: s.name,
        icon: 'db',
        ds: s,
        depth: 0,
        row: { key: s.id, ds: s, members: [s], project: at ? undefined : (s.projects?.[0] ?? null) }
      },
      true
    )
  tableMenu = (x) => {
    const { ref } = x
    return menu({
      key: '',
      type: 'object',
      name: ref.name,
      icon: ICON[ref.kind],
      ds: resolveDs(x)!,
      ref,
      kind: ref.kind,
      schema: ref.schema ?? '',
      ...(ref.catalog ? { catalog: ref.catalog } : {}),
      depth: 0,
      tab: x.id
    })
  }
  const chosen = nodes[i],
    source = chosen?.type === 'source' ? chosen : undefined,
    // The project in view is picked by its name above the list.
    row: Row | undefined = sel === HEAD ? { key: HEAD, members: list } : chosen?.row,
    linked = !!row && someOn(row.members),
    pickedDs = chosen?.ds ?? (list.length === 1 ? list[0] : undefined)
  const seek = () => {
      void findDialog(pickedDs, chosen?.catalog)
    },
    seek_ = useRef(seek)
  seek_.current = seek
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o' && !document.querySelector('.over')) {
        e.preventDefault()
        seek_.current()
      }
    }
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [])
  const own = useCell(language),
    spoken = (l: string | null, label: string): MenuItem => ({
      label,
      icon: l === own ? 'check' : '',
      on: l === own,
      run: () => call('language.set', { language: l })
    })
  const tools: MenuItem[] = [
    ...(mode === 'panel'
      ? [
          {
            label: t('分頁開在中間主視窗', 'Open tabs in the main area'),
            icon: mid ? 'check' : '',
            run: () => {
              centre.set(!mid)
              return host.storage.set('centre', !mid)
            }
          },
          null
        ]
      : []),
    { label: t('尋找物件…', 'Find object…'), icon: 'search', key: `${mod}⇧O`, disabled: !list.length, run: seek },
    { label: t('從 .env 匯入…', 'Import from .env…'), icon: 'up', run: () => detectDialog() },
    ...(others ? [{ label: t('加入其他專案的連線…', 'Add from another project…'), icon: 'schema', run: () => othersDialog() }] : []),
    { label: t('連線存放位置…', 'Where connections are kept…'), icon: 'save', run: () => folderDialog() },
    { label: t('MCP 設定…', 'MCP settings…'), icon: 'bot', disabled: !allSources.value.length, run: () => agentsDialog() },
    {
      label: t('比較結構', 'Compare structure'),
      icon: 'diff',
      disabled: !list.length,
      run: () => openTab({ id: uid(), kind: 'compare', title: t('比較結構', 'Compare') })
    },
    { label: t('已存查詢…', 'Saved queries…'), icon: 'star', run: () => queriesDialog() },
    {
      label: t('查詢歷史', 'Query history'),
      icon: 'clock',
      run: () => openTab({ id: uid(), kind: 'history', title: t('歷史', 'History') })
    },
    {
      // Whoever cannot read the language set finds it all the same.
      label: t('語言', 'Language') + (tag() === 'en' ? '' : ' (Language)'),
      icon: 'globe',
      items: [
        spoken(null, `${t('跟隨 Orca', 'Same as Orca')} · ${LANGUAGES[languageOf(host.locale)]}`),
        null,
        ...Object.entries(LANGUAGES).map(([l, name]) => spoken(l, name))
      ]
    }
  ]
  return (
    <>
      <div class="bar">
        <Btn icon="plus" title={t('新增資料來源', 'New data source')} onClick={() => add().catch(failed)} />
        <Btn
          icon="term"
          title={t('新增主控台', 'New console')}
          disabled={!list.length}
          onClick={() => openConsole(pickedDs, chosen ? ctx(chosen) : {})}
        />
        <Btn
          icon={linked ? 'unplug' : 'plug'}
          title={linked ? t('中斷連線', 'Disconnect') : t('連線', 'Connect')}
          disabled={!row?.members.length}
          onClick={(e) => {
            // The second press of a double click would undo the first.
            if (e.detail > 1) return
            if (linked) void disconnect(row!.members).catch(failed)
            else if (source) connect(source)
            else void connectRow(row!).catch(failed)
          }}
        />
        <Btn icon="gear" title={t('設定', 'Properties')} onClick={() => void edit(row?.members[0] ?? chosen?.ds).catch(failed)} />
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} disabled={!chosen?.ds} onClick={() => chosen && refresh(chosen)} />
        <span class="sp" />
        {mode === 'panel' && (
          <Btn
            icon="wide"
            title={t('在編輯區開啟寬版工作台', 'Open the wide workbench in the editor')}
            onClick={async () => {
              try {
                const r = await openMain()
                if (!r.opened)
                  toast(
                    r.reason === 'remote'
                      ? t(
                          '目前的工作區在另一台機器上，請在分頁列按 + 選「Database Workbench」',
                          'This workspace is on another machine: press + in the tab bar and choose Database Workbench'
                        ) + (r.why ? `\n${said(r.why)}` : '')
                      : t('請先開啟一個工作區', 'Open a workspace first'),
                    'warn'
                  )
              } catch (e) {
                failed(e)
              }
            }}
          />
        )}
        <Btn icon="more" title={t('更多', 'More')} onClick={(e) => openMenu(e, tools, e.currentTarget)} />
      </div>
      <FolderNotes />
      <RouteNote />
      {at && (
        <button
          type="button"
          class={`proj ${sel === HEAD ? 'on' : ''}`}
          title={at.name}
          onClick={() => setSel(HEAD)}
          onContextMenu={(e) => {
            setSel(HEAD)
            openMenu(e, [
              ...folderMenu({ key: HEAD, members: list }),
              ...(joined
                ? [
                    null,
                    {
                      label: joined.now
                        ? t('和其他主機的「{0}」分開', 'Separate from “{0}” on other machines', joined.name)
                        : t('和其他主機的「{0}」合併', 'Join with “{0}” on other machines', joined.name),
                      run: () => call('project.same', { key: joined.key, at: joined.at, yes: !joined.now })
                    }
                  ]
                : [])
            ])
          }}
        >
          {loading.has(HEAD) ? <Spin /> : <Icon n="schema" />}
          <span>{at.name}</span>
          {allLive(list, live) && <span class="live" title={t('已連線', 'Connected')} />}
        </button>
      )}
      {via !== null && <Exit />}
      {list.length > 0 && (
        <div class="filter">
          <label>
            <Icon n="search" />
            <input
              placeholder={t('篩選已載入的物件', 'Filter loaded objects')}
              aria-label={t('篩選', 'Filter')}
              value={filter}
              onInput={(e) => setFilter(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setFilter('')
                if (e.key === 'ArrowDown') {
                  box.current?.focus()
                  move(0)
                }
              }}
            />
          </label>
        </div>
      )}
      {!list.length ? (
        <div class="empty">
          <Icon n="db" />
          <h3>
            {others ? t('這個專案還沒有資料來源', 'This project has no data sources yet') : t('還沒有資料來源', 'No data sources yet')}
          </h3>
          <p>{t('新增一個連線，就能瀏覽資料表、執行查詢與編輯資料。', 'Add a connection to browse tables, run queries and edit data.')}</p>
          <Btn kind="go" icon="plus" label={t('新增資料來源', 'New data source')} onClick={() => add().catch(failed)} />
          <Btn label={t('從 .env 匯入…', 'Import from .env…')} onClick={() => detectDialog()} />
          {others > 0 && <Btn label={t('加入其他專案的連線…', 'Add from another project…')} onClick={() => othersDialog()} />}
        </div>
      ) : (
        <div
          class="tree"
          role="tree"
          aria-label={t('資料庫總管', 'Database explorer')}
          tabIndex={0}
          ref={box}
          onKeyDown={onKey}
          onScroll={(e) => setPort({ top: e.currentTarget.scrollTop, h: e.currentTarget.clientHeight })}
        >
          <div style={{ height: nodes.length * ROW, position: 'relative' }}>
            {nodes.slice(r0, r1).map((n, k) => (
              <div
                key={n.key}
                role="treeitem"
                aria-level={n.depth + 1}
                aria-selected={n.key === sel}
                aria-expanded={n.leaf ? undefined : open.has(n.key)}
                class={`node ${n.key === sel ? 'on' : ''}`}
                {...drag(n.row)}
                style={{ top: (r0 + k) * ROW, paddingLeft: 4 + n.depth * 13 }}
                title={`${n.name}${n.note ? `\n${n.note}` : ''}`}
                onClick={(e) => {
                  setSel(n.key)
                  if (e.detail < 2) wasOpen.current = open.has(n.key)
                  if (n.type === 'source' || n.type === 'folder' || n.type === 'group' || n.type === 'schema' || n.type === 'catalog') {
                    if (!open.has(n.key)) expand(n, true)
                  }
                }}
                onDblClick={() => {
                  if (n.type === 'object' || n.leaf) activate(n)
                  // The first of the two clicks opens it.
                  else if (wasOpen.current) expand(n, false)
                }}
                onContextMenu={(e) => {
                  setSel(n.key)
                  openMenu(e, menu(n))
                }}
              >
                <span
                  class={`tw ${open.has(n.key) ? 'open' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    setSel(n.key)
                    expand(n)
                  }}
                >
                  {loading.has(n.key) ? <Spin /> : !n.leaf && <Icon n="right" />}
                </span>
                {n.tint ? (
                  <Tinted n={n.icon} color={n.tint} />
                ) : (
                  n.icon && <Icon n={n.icon} {...(n.color ? { c: n.color } : n.bad ? { c: 'var(--bad)' } : {})} />
                )}
                <span class={`nm ${n.bad ? 'bad-t' : n.type === 'message' ? 'dim' : ''}`}>{n.name}</span>
                {n.row && allLive(n.row.members, live) && <span class="live" title={t('已連線', 'Connected')} />}
                <span class="nt">{n.note}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
