import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { DIALECTS, isCql, prettyId, prettyRef, quoteId } from '../shared/dialects.ts'
import { hasAccounts, recompile, toggleTrigger, toggles } from '../shared/admin.ts'
import { createSchema, dropObject, mongoColl, renameObject, truncateTable } from '../shared/sqlgen.ts'
import type { DataSource, ObjInfo, ObjKind, ObjRef, TableInfo } from '../shared/types.ts'
import { type ApiError, call, copyText } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Icon, type MenuItem, Spin, confirmBox, mod, openMenu, promptBox } from './kit.tsx'
import { databasesDialog, detectDialog, listable, othersDialog, sourceDialog } from './sources.tsx'
import {
  allSources,
  closeTab,
  connected,
  doc,
  failed,
  project,
  mode,
  openConsole,
  openData,
  openDdl as openDdlOf,
  openTab,
  refreshSources,
  sourceOf,
  sources,
  toast,
  uid,
  useCell,
  within
} from './store.ts'
import { runSql, tableDialog } from './structure.tsx'
import { findDialog } from './find.tsx'
import { usagesDialog } from './tools.tsx'
import { toUrl } from '../shared/url.ts'
import { copyDdl, copySchemaDialog, ddlInConsole, runFileDialog, schemaDdlDialog } from './copy.tsx'
import { copyTableDialog, exportDialog, importDialog } from './transfer.tsx'

type NodeType = 'folder' | 'source' | 'catalog' | 'schema' | 'group' | 'object' | 'columns' | 'column' | 'index' | 'fk' | 'message'
interface Node {
  key: string
  type: NodeType
  name: string
  note?: string
  icon: string
  color?: string
  ds?: DataSource
  catalog?: string
  schema?: string
  kind?: ObjKind
  obj?: ObjInfo
  ref?: ObjRef
  leaf?: boolean
  depth: number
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
const BROWSE = new Set<ObjKind>(['table', 'view', 'matview', 'collection', 'key'])

export function Explorer() {
  const list = useCell(sources),
    others = useCell(allSources).length - list.length,
    at = useCell(project),
    live = useCell(connected),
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
    const at = { ds: n.ds?.id ?? '', ...(n.catalog ? { catalog: n.catalog } : {}) }
    if (!again && data.has(n.key) && !(data.get(n.key) instanceof Error)) return undefined
    const d = n.ds && DIALECTS[n.ds.kind]
    if (n.type === 'source')
      return fetch_(n.key, async () =>
        d!.catalogs && (!n.ds!.database || n.ds!.databases)
          ? { catalogs: await call('tree.catalogs', { ds: n.ds!.id }) }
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
    const sourceNode = (s: DataSource, depth: number, under = '') =>
      add({
        key: under + s.id,
        type: 'source',
        name: s.name,
        icon: 'db',
        note: [
          DIALECTS[s.kind].label,
          s.readOnly && 'RO',
          !s.projects
            ? at && t('所有專案', 'all projects')
            : at && s.projects.length > 1 && t(`${s.projects.length} 個專案`, `${s.projects.length} projects`)
        ]
          .filter(Boolean)
          .join(' · '),
        ds: s,
        depth
      })
    // With no project in view, each one's connections are under its name.
    const loose = at ? list : list.filter((s) => !s.projects)
    if (!at)
      for (const [key, name] of new Map(list.flatMap((s) => (s.projects ?? []).map((x) => [x.key, x.name])))) {
        const n: Node = { key: `project:${key}`, type: 'folder', name, icon: 'schema', depth: 0 }
        out.push(n)
        if (open.has(n.key)) for (const s of list.filter((x) => within(x, { key, name }))) sourceNode(s, 1, `${n.key}/`)
      }
    const folders = [...new Set(loose.map((s) => s.folder).filter((f): f is string => !!f))].sort()
    for (const f of folders) {
      const n: Node = { key: `folder:${f}`, type: 'folder', name: f, icon: 'schema', depth: 0 }
      out.push(n)
      if (open.has(n.key)) for (const s of loose.filter((x) => x.folder === f)) sourceNode(s, 1)
    }
    for (const s of loose.filter((x) => !x.folder)) sourceNode(s, 0)
    return out
  }, [list, open, data, loading, filter, system, at])

  const refresh = (n: Node) => {
    const root =
      n.type === 'group' || n.type === 'object' || n.type === 'column'
        ? (nodes.find((x) => x.type === 'schema' && n.key.startsWith(x.key + '/')) ?? n)
        : n
    setData((m) => new Map([...m].filter(([k]) => k !== root.key && !k.startsWith(root.key + '/'))))
    void load(root, true)
    for (const x of nodes) if (x.key.startsWith(root.key + '/') && open.has(x.key) && x.type !== 'group') void load(x, true)
  }
  /** After its settings changed: they decide what is loaded. */
  const reload = async (n: Node) => {
    await refreshSources()
    refresh({ ...n, ds: sourceOf(n.ds!.id) ?? n.ds! })
  }
  const connect = (n: Node) => {
    setOpen((o) => new Set(o).add(n.key))
    refresh(n)
  }
  const disconnect = async (n: Node) => {
    try {
      await call('ds.disconnect', { id: n.ds!.id })
    } catch (e) {
      if ((e as ApiError).code !== 'IN_TX') throw e
      if (
        !(await confirmBox({
          title: t(`中斷 ${n.ds!.name}？`, `Disconnect ${n.ds!.name}?`),
          text: t('還有未提交的交易，中斷後會全部復原。', 'A transaction is still open; its changes will be lost.'),
          ok: t('中斷並復原', 'Disconnect'),
          danger: true
        }))
      )
        return
      await call('ds.disconnect', { id: n.ds!.id, force: true })
    }
    setOpen((o) => new Set([...o].filter((k) => !k.includes(n.ds!.id))))
  }
  const edit = async (n: Node) => {
    if (await sourceDialog(n.ds)) await reload(n)
  }
  /** Those listed together with it: they are what it can be moved among. */
  const beside = (n: Node) =>
    nodes.filter(
      (x) =>
        x.type === 'source' &&
        x.depth === n.depth &&
        x.ds!.folder === n.ds!.folder &&
        x.key.slice(0, -x.ds!.id.length) === n.key.slice(0, -n.ds!.id.length)
    )
  const place = async (n: Node, to: Node, after: boolean) => {
    await call('ds.place', { id: n.ds!.id, to: to.ds!.id, after })
    await refreshSources()
  }
  const wasOpen = useRef(false)
  const [drag, setDrag] = useState<{ n: Node; to?: Node; after?: boolean }>()
  const activate = (n: Node) => {
    if (n.type === 'object' && n.ref) {
      if (BROWSE.has(n.ref.kind)) openData(n.ds!, n.ref)
      else openDdl(n)
    } else if (n.type === 'column' || n.type === 'index' || n.type === 'fk') openData(n.ds!, n.ref!)
    else expand(n)
  }
  const openDdl = (n: Node) => openDdlOf(n.ds!, n.ref!)
  const ctx = (n: Node) => ({ ...(n.catalog ? { catalog: n.catalog } : {}), ...(n.schema ? { schema: n.schema } : {}) })
  const exec = async (n: Node, sql: string[], title: string, danger = false) => {
    if (
      await runSql(n.ds!, n.catalog, sql, {
        title,
        danger,
        ...(n.schema && n.ds!.kind === 'mongodb' ? { schema: n.schema } : n.schema && n.ds!.kind === 'redis' ? { schema: n.schema } : {})
      })
    )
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
  const menu = (n: Node): MenuItem[] => {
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
    if (n.type === 'folder') return [{ label: open.has(n.key) ? t('收合', 'Collapse') : t('展開', 'Expand'), run: () => expand(n) }]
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
                await reload(n)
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
        { label: t('重新整理', 'Refresh'), icon: 'refresh', run: () => refresh(n) },
        live.includes(s!.id)
          ? { label: t('中斷連線', 'Disconnect'), icon: 'unplug', run: () => disconnect(n) }
          : { label: t('連線', 'Connect'), icon: 'plug', run: () => connect(n) },
        {
          label: t('使用者與權限', 'Users and permissions'),
          icon: 'key',
          disabled: !hasAccounts(s!.kind),
          run: () =>
            openTab(
              { id: uid(), kind: 'accounts', title: t('使用者與權限', 'Users'), ds: s!.id, dsName: s!.name },
              (x) => x.kind === 'accounts' && x.ds === s!.id && !x.catalog
            )
        },
        null,
        { label: t('設定…', 'Properties…'), icon: 'gear', run: () => edit(n) },
        {
          label: t('選擇資料庫…', 'Choose databases…'),
          icon: 'db',
          disabled: !listable(s!.kind),
          run: async () => {
            if (await databasesDialog(s!)) await reload(n)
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
                label: t(`移到專案「${at.name}」`, `Move to project ${at.name}`),
                icon: 'schema',
                run: () => call('ds.assign', { id: s!.id, projects: [at] })
              }
            ]
          : []),
        ...(at && s!.projects && s!.projects.length > 1
          ? [
              {
                label: t(`從專案「${at.name}」移除`, `Remove from project ${at.name}`),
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
        { label: t('複製一份', 'Duplicate'), icon: 'copy', run: () => call('ds.duplicate', { id: s!.id }) },
        {
          label: system ? t('隱藏系統 schema', 'Hide system schemas') : t('顯示系統 schema', 'Show system schemas'),
          run: () => setSystem(!system)
        },
        null,
        {
          label: t('移除…', 'Remove…'),
          icon: 'trash',
          danger: true,
          run: async () => {
            if (
              await confirmBox({
                title: t(`移除資料來源 ${s!.name}？`, `Remove data source ${s!.name}?`),
                text: t(
                  '只會移除連線設定與已存的密碼，資料庫本身不受影響。',
                  'Only the connection settings and saved password are removed; the database is not touched.'
                ),
                ok: t('移除', 'Remove'),
                danger: true
              })
            ) {
              for (const x of doc.value.tabs) if ('ds' in x && x.ds === s!.id && x.kind !== 'console') closeTab(x.id)
              await call('ds.delete', { id: s!.id })
            }
          }
        }
      ]
    const common: MenuItem[] = [
      { label: t('重新整理', 'Refresh'), icon: 'refresh', run: () => refresh(n) },
      {
        label: t('複製名稱', 'Copy name'),
        icon: 'copy',
        run: () => {
          if (copyText(n.ref && n.type === 'object' ? prettyRef(s!.kind, n.ref) : n.name)) toast(t('已複製', 'Copied'))
        }
      }
    ]
    const accounts = {
      label: t('使用者與權限', 'Users and permissions'),
      icon: 'key',
      disabled: !d || !hasAccounts(s!.kind),
      run: () =>
        openTab(
          {
            id: uid(),
            kind: 'accounts',
            title: t('使用者與權限', 'Users'),
            ds: s!.id,
            dsName: s!.name,
            ...(n.catalog ? { catalog: n.catalog } : {})
          },
          (x) => x.kind === 'accounts' && x.ds === s!.id && x.catalog === n.catalog
        )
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
              title: `${t('搜尋', 'Search')} ${n.schema ?? ''}`,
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
                  title: `${t('匯出', 'Dump')} ${n.schema}`,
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
                            title: `${t('匯出', 'Dump')} ${n.name}`,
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
                        run: () => importDialog({ ds: s!, ref: n.ref!, schema: n.schema ?? '' })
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
                if (i && (await tableDialog(s!, n.catalog, i))) refresh(n)
              }
            }
          ]
        : []),
      ...(n.kind === 'matview' && s!.kind !== 'clickhouse' && !isCql(s!.kind)
        ? [
            {
              label: t('重新整理實體化檢視表', 'Refresh materialized view'),
              disabled: !write,
              run: () =>
                exec(
                  n,
                  [
                    s!.kind === 'oracle'
                      ? `BEGIN DBMS_MVIEW.REFRESH('${quoteId('oracle', n.schema!)}.${quoteId('oracle', n.name)}'); END;`
                      : `REFRESH MATERIALIZED VIEW ${prettyRef(s!.kind, n.ref!)}`
                  ],
                  t('重新整理', 'Refresh')
                )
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
                  title: `${t('重新命名', 'Rename')} ${n.name}`,
                  label: t('新名稱', 'New name'),
                  value: n.name,
                  ok: t('下一步', 'Next')
                })
                if (v && v !== n.name) await exec(n, [renameObject(s!.kind, n.ref!, v)], t('重新命名', 'Rename'))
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
              run: () => exec(n, [truncateTable(s!.kind, n.ref!)], t(`清空 ${n.name} 的所有資料？`, `Delete all rows of ${n.name}?`), true)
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
                  t(`刪除 ${n.name}？此動作無法復原。`, `Drop ${n.name}? This cannot be undone.`),
                  true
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
      if (to) void place(n, to, after).catch(failed)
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
  const chosen = nodes[i],
    source = chosen?.type === 'source' ? chosen : undefined,
    linked = !!source && live.includes(source.ds!.id),
    pickedDs = chosen?.ds ?? (list.length === 1 ? list[0] : undefined)
  const seek = () => {
      if (pickedDs) void findDialog(pickedDs, chosen?.catalog)
      else toast(t('請先選擇資料來源', 'Pick a data source first'), 'warn')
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
  const tools: MenuItem[] = [
    { label: t('尋找物件…', 'Find object…'), icon: 'search', key: `${mod}⇧O`, disabled: !pickedDs, run: seek },
    { label: t('從 .env 匯入…', 'Import from .env…'), icon: 'up', run: () => detectDialog() },
    ...(others ? [{ label: t('加入其他專案的連線…', 'Add from another project…'), icon: 'schema', run: () => othersDialog() }] : []),
    {
      label: t('比較結構', 'Compare structure'),
      icon: 'diff',
      disabled: !list.length,
      run: () => openTab({ id: uid(), kind: 'compare', title: t('比較結構', 'Compare') }, (x) => x.kind === 'compare')
    },
    {
      label: t('查詢歷史', 'Query history'),
      icon: 'clock',
      run: () => openTab({ id: uid(), kind: 'history', title: t('歷史', 'History') }, (x) => x.kind === 'history')
    }
  ]
  return (
    <>
      <div class="bar">
        <Btn icon="plus" title={t('新增資料來源', 'New data source')} onClick={() => sourceDialog()} />
        <Btn
          icon="term"
          title={t('新增主控台', 'New console')}
          disabled={!list.length}
          onClick={() => openConsole(pickedDs, chosen ? ctx(chosen) : {})}
        />
        <Btn
          icon={linked ? 'unplug' : 'plug'}
          title={linked ? t('中斷連線', 'Disconnect') : t('連線', 'Connect')}
          disabled={!source || loading.has(source.key)}
          onClick={() => (linked ? void disconnect(source!).catch(failed) : connect(source!))}
        />
        <Btn icon="gear" title={t('設定', 'Properties')} disabled={!source} onClick={() => void edit(source!).catch(failed)} />
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} disabled={!chosen?.ds} onClick={() => chosen && refresh(chosen)} />
        <span class="sp" />
        {mode === 'panel' && (
          <Btn
            icon="wide"
            title={t('在編輯區開啟寬版工作台', 'Open the wide workbench in the editor')}
            onClick={async () => {
              try {
                const r = await call('workbench.open', {})
                if (!r.opened)
                  toast(
                    r.reason === 'remote'
                      ? t(
                          '目前的工作區在另一台機器上，請在分頁列按 + 選「資料庫工作台」',
                          'This workspace is on another machine: press + in the tab bar and choose Database Workbench'
                        )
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
      {at && (
        <div class="proj" title={at.name}>
          <Icon n="schema" />
          <span>{at.name}</span>
        </div>
      )}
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
          <Btn kind="go" icon="plus" label={t('新增資料來源', 'New data source')} onClick={() => sourceDialog()} />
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
                class={`node ${n.key === sel ? 'on' : ''} ${drag?.to?.key === n.key ? (drag.after ? 'after' : 'before') : ''}`}
                draggable={n.type === 'source'}
                onDragStart={(e) => {
                  e.dataTransfer!.effectAllowed = 'move'
                  e.dataTransfer!.setData('text/plain', n.name)
                  setDrag({ n })
                }}
                onDragEnd={() => setDrag(undefined)}
                onDragOver={(e) => {
                  if (!drag) return
                  if (drag.n.key === n.key || !beside(drag.n).includes(n)) {
                    if (drag.to) setDrag({ n: drag.n })
                    return
                  }
                  e.preventDefault()
                  const after = e.clientY - e.currentTarget.getBoundingClientRect().top > ROW / 2
                  if (drag.to?.key !== n.key || drag.after !== after) setDrag({ n: drag.n, to: n, after })
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (drag?.to) void place(drag.n, drag.to, !!drag.after).catch(failed)
                  setDrag(undefined)
                }}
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
                {n.type === 'source' && n.ds!.color ? (
                  <span class="tint" style={{ '--tint': n.ds!.color }}>
                    <Icon n="db" />
                  </span>
                ) : (
                  n.icon && <Icon n={n.icon} {...(n.color ? { c: n.color } : n.bad ? { c: 'var(--bad)' } : {})} />
                )}
                <span class={`nm ${n.bad ? 'bad-t' : n.type === 'message' ? 'dim' : ''}`}>{n.name}</span>
                {n.type === 'source' && live.includes(n.ds!.id) && <span class="live" title={t('已連線', 'Connected')} />}
                <span class="nt">{n.note}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
