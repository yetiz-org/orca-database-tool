import type { SQLNamespace } from '@codemirror/lang-sql'
import { Fragment } from 'preact'
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { format as formatSql } from 'sql-formatter'
import { DIALECTS, isPg } from '../shared/dialects.ts'
import { classify, codeOnly, familyOf, findParams, splitStatements, stripLeading } from '../shared/split.ts'
import { aliasOf, plainSelect } from '../shared/lint.ts'
import { baseId } from '../shared/places.ts'
import type { Cell, DataSource, EditableResult, JobState, PlanNode, ResultSet, StatementResult, TableInfo } from '../shared/types.ts'
import { ApiError, call, copyText, follow, host } from './api.ts'
import { type EditorHandle, SqlEditor } from './editor.tsx'
import { FindBox, Grid, type GridHandle, type Hits, type Range, summarize } from './grid.tsx'
import { nRows, num, t, tag } from './i18n.ts'
import { Btn, Dlg, Elapsed, Icon, Spin, byName, confirmBox, drag, mac, mod, openDialog, openMenu, promptBox } from './kit.tsx'
import {
  connected,
  dirty,
  failed,
  headerSource,
  keep,
  mode,
  narrow,
  openDdl,
  outside,
  patchTab,
  readOnlyDoc,
  resolveDs,
  saveSql,
  saving,
  setDirty,
  sources,
  sqlFile,
  stopJob,
  type Tab,
  toast,
  useCell
} from './store.ts'
import { chartDialog } from './chart.tsx'
import { FormatPick } from './formats.tsx'
import { geoDialog, isGeo } from './geo.tsx'
import { type Side, resultsDialog } from './results.tsx'
import { queriesDialog, saveQuery } from './marks.tsx'
import { usagesDialog } from './tools.tsx'
import { PanelButton, RowPanel, panel, togglePanel } from './rowpanel.tsx'
import {
  type Edits,
  type Frozen,
  type Val,
  askToSubmit,
  cellOf,
  changesOf,
  copyOf,
  count,
  discard,
  freeze,
  none,
  put as putIn,
  thaw
} from './edits.ts'
import { choicesOf } from './celledit.tsx'
import { exportDialog, exportSelection } from './transfer.tsx'
import { valueDialog } from './value.tsx'
import { Exit } from './route.tsx'

type ConsoleTab = Extract<Tab, { kind: 'console' }>
/** Where a statement ran. */
type Place = { ds: string; session: string; catalog?: string; schema?: string }
type Out =
  | {
      id: string
      type: 'result'
      title: string
      sql: string
      set: ResultSet
      ms: number
      /** Stays when the next statement runs. */ pin?: boolean
      from?: Place | undefined
      /** How many rows it asked for. */ max?: number
      /** Not submitted yet. */ edits?: Frozen | undefined
      /** The session was led elsewhere since, so the same text may read another table. */ moved?: boolean
    }
  | { id: string; type: 'plan'; title: string; nodes: PlanNode[]; sql: string }
interface LogEntry {
  id: number
  at: Date
  r?: StatementResult
  note?: string
}
/** What can change the table a name stands for. */
const MOVES =
  /^(use|create\s+(or\s+replace\s+)?((global|local)\s+)?temp(orary)?|alter\s+session|reset|discard|do|call|exec|execute|declare|begin\s+\S)\b|^set\s+[^=]*\b(search_path|schema|current_schema|catalog|database|role|authorization)\b|\bset_config\s*\(/i
type Model = { ns: Record<string, SQLNamespace>; tables: TableInfo[] }
const models = new Map<string, { at: number; m: Model }>()

/** Tables and columns of a schema: at once as they were read last, and then as they are, where that was long ago. `ready`: whether the database may be asked; `missing`: it does not list the schema, so what was read before says nothing. */
async function modelOf(
  ds: DataSource,
  catalog: string | undefined,
  schema: string | undefined,
  show: (m: Model | undefined) => void,
  ready = true,
  missing = false,
  /** Whether it is still wanted. */ live: () => boolean = () => true,
  /** Told why it could not be read. */ failed?: (e: Error) => void
): Promise<void> {
  const id = JSON.stringify([ds.id, catalog, schema]),
    have = models.get(id),
    at = { ds: ds.id, ...(catalog ? { catalog } : {}), schema: schema ?? '' },
    made = (tables: TableInfo[]): Model => ({
      tables,
      ns: Object.fromEntries(tables.map((x) => [x.name, x.columns.map((c) => ({ label: c.name, type: 'property', detail: c.type }))]))
    }),
    look = () => call('tree.kept', { ...at, ...(have ? { have: have.at } : {}) }).catch(() => null),
    kept = missing ? null : await look(),
    m = kept && (kept.tables ? made(kept.tables) : have?.m)
  if (!live()) return
  if (kept && m) {
    models.set(id, { at: kept.at, m })
    show(m)
  } else {
    models.delete(id)
    show(undefined)
  }
  if (ready && (!kept || kept.old))
    try {
      const l = await call('tree.model', at)
      if (live()) show(made(l))
    } catch (e: any) {
      // Whoever disconnects knows.
      if (live() && e.code !== 'CLOSED') failed?.(e)
      // It was refused, and is forgotten then. Without a connection what was there stays.
      if (kept && live() && !(await look()) && live()) {
        models.delete(id)
        show(undefined)
      }
    }
}
interface Told {
  ds?: string
  /** '' for the one it connects to by itself. */ catalog?: string
  schema?: string
  /** All there are, after they were read again. */ schemas?: { name: string; current: boolean }[]
  /** It leads elsewhere, or nowhere; also when only the way there is another. */ gone?: boolean
}
const isFor = (p: Told, ds: string) => p.ds === ds || p.ds === baseId(ds),
  /** Without one it is about all of them. */
  isGone = (p: Told, catalog = '') => !!p.gone && (p.catalog === undefined || p.catalog === catalog)
/** Goes up when the structure of the connection was read again, or has to be; `gone` when it is that of another one. `schemas`: those that are shown. */
function useStructure(
  ds: string | undefined,
  catalog: string | undefined,
  schemas: (string | undefined)[]
): { turn: number; gone: number; era: { current: number } } {
  const [n, set] = useState({ turn: 0, gone: 0 }),
    /** Goes up at once, before anything is drawn again. */ era = useRef(0),
    shown = useRef(schemas)
  shown.current = schemas
  useEffect(() => {
    if (!ds) return
    const on = host.plugin.on('structure', (p: Told) => {
      if (!isFor(p, ds)) return
      if (p.schemas) {
        // One that is shown was dropped.
        if (p.catalog === catalog && shown.current.some((x) => x && !p.schemas!.some((y) => y.name === x)))
          set((x) => ({ ...x, turn: x.turn + 1 }))
      } else if (p.gone) {
        if (!isGone(p, catalog)) return
        era.current++
        set((x) => ({ turn: x.turn + 1, gone: x.gone + 1 }))
      } else if (p.schema === undefined || (p.catalog === catalog && shown.current.some((x) => (x ?? '') === p.schema)))
        set((x) => ({ ...x, turn: x.turn + 1 }))
    })
    return () => on.dispose()
  }, [ds, catalog])
  return { ...n, era }
}
/** What the text can name. `tables` are those of the schema at hand, `all` also those of others that the text mentions. */
function useCompletion(
  ds: DataSource | undefined,
  catalog: string | undefined,
  schema: string | undefined,
  schemas: string[],
  sql: string,
  ready: boolean,
  missing: boolean,
  failed: (schema: string | undefined, e: Error) => void
): { ns: SQLNamespace; tables: TableInfo[]; all: TableInfo[] } | undefined {
  const [own, set] = useState<Model>(),
    [others, setOthers] = useState<Record<string, Model>>({}),
    names = schemas.filter((s) => s && s !== schema),
    // Read only once it is written, with its dot.
    wanted = useMemo(
      () =>
        schema
          ? names
              .filter((s) => new RegExp(`(?<![\\w$])["\`[]?${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["\`\\]]?\\s*\\.`, 'i').test(sql))
              .slice(0, 5)
          : [],
      [sql, schema, names.join('\0')]
    ),
    { turn, gone, era } = useStructure(ds?.id, catalog, [schema, ...wanted])
  useEffect(() => set(undefined), [ds?.id, catalog, schema, gone])
  useEffect(() => {
    if (!ds || !DIALECTS[ds.kind].sql || (!schema && (!ready || DIALECTS[ds.kind].schemas))) return
    const now = era.current
    let live = true
    void modelOf(
      ds,
      catalog,
      schema,
      set,
      ready,
      missing,
      () => live && era.current === now,
      (e) => failed(schema, e)
    ).catch(() => {})
    return () => {
      live = false
    }
  }, [ds?.id, catalog, schema, ready, missing, turn])
  useEffect(() => setOthers({}), [ds?.id, catalog, gone])
  useEffect(() => {
    if (!ds || !DIALECTS[ds.kind].sql) return
    const now = era.current
    let live = true
    for (const s of wanted)
      void modelOf(
        ds,
        catalog,
        s,
        (m) => setOthers((o) => (o[s] === m ? o : { ...o, [s]: m ?? { ns: {}, tables: [] } })),
        true,
        false,
        () => live && era.current === now,
        (e) => failed(s, e)
      ).catch(() => {})
    return () => {
      live = false
    }
  }, [ds?.id, catalog, wanted.join('\0'), turn])
  return useMemo(
    () =>
      own && {
        ns: schema ? { ...Object.fromEntries(names.map((s) => [s, others[s]?.ns ?? {}])), [schema]: own.ns } : own.ns,
        tables: own.tables,
        // Not those of a schema that is gone.
        all: [...own.tables, ...names.flatMap((s) => others[s]?.tables ?? [])]
      },
    [own, others, schema, names.join('\0')]
  )
}

const NONE: { name: string; current: boolean }[] = []
const LIMITS = [100, 500, 1000, 5000, 10000, 100000]
export function Console({ tab, kept }: { tab: ConsoleTab; kept: Record<string, any> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    d = ds && DIALECTS[ds.kind],
    editor = useRef<EditorHandle>(null),
    locked = useCell(readOnlyDoc),
    rev = useCell(outside)
  const [list, setSchemas] = useState<{ name: string; current: boolean }[]>(),
    listed = !!list,
    schemas = list ?? NONE,
    [catalogs, setCatalogs] = useState<{ name: string; current: boolean }[]>([])
  const [outs, setOuts] = useState<Out[]>(kept['outs'] ?? []),
    [active, setActive] = useState<string>(kept['active'] ?? 'log'),
    [log, setLog] = useState<LogEntry[]>(() => (kept['log'] ?? []).map((x: LogEntry) => ({ ...x, at: new Date(x.at) }))),
    [run, setRun] = useState<{ job?: string; text: string; at: number } | null>(null)
  const [tx, setTx] = useState<{ mode: 'auto' | 'manual'; isolation: string; open: boolean }>({
      mode: 'auto',
      isolation: '',
      open: dirty.has(tab.id)
    }),
    [limit, setLimit] = useState<number>(kept['limit'] ?? 500),
    [top, setTop] = useState(narrow.value ? 38 : 45)
  const box = useRef<HTMLDivElement>(null),
    unread = useRef(''),
    /** The list went with the connection, or there was none to ask for it. */ lost = useRef(false),
    counter = useRef<number>(kept['counter'] ?? 0),
    live = useRef<string[]>((kept['outs'] ?? []).flatMap((o: Out) => (o.type === 'result' ? [o.id] : [])))
  const schema = tab.schema ?? schemas.find((s) => s.current)?.name ?? d?.defaultSchema,
    visible = schemas.filter((s) => !d?.systemSchemas?.test(s.name) || s.name === schema),
    ns = useCompletion(
      ds,
      tab.catalog,
      schema,
      visible.map((s) => s.name),
      tab.sql,
      listed,
      listed && !!schema && !schemas.some((s) => s.name === schema),
      (s, e) => {
        const text = t(
          '讀不到 {0} 的結構，補全可能缺少欄位：{1}',
          'The structure of {0} could not be read, so completion may lack columns: {1}',
          s || ds!.name,
          e.message
        )
        // It is asked for again and again, and says the same.
        if (text !== unread.current) note((unread.current = text))
      }
    )
  const at = ds ? { ds: ds.id, session: tab.id, ...(tab.catalog ? { catalog: tab.catalog } : {}) } : undefined
  const note = (text: string) => setLog((l) => [...l.slice(-400), { id: ++counter.current, at: new Date(), note: text }])

  /** Goes up with what the lists are about: an answer about what was before is too late. */
  const era = useRef(0),
    /** The era whose list is asked for just now. */ asking = useRef(0),
    on = () => !!ds && connected.value.includes(ds.id)
  const drop = () => {
    era.current++
    asking.current = 0
    lost.current = true
    setSchemas(undefined)
    setCatalogs([])
  }
  const load = () => {
    if (!ds) return
    const n = (asking.current = ++era.current),
      was = on()
    lost.current = false
    call('tree.schemas', { ds: ds.id, ...(tab.catalog ? { catalog: tab.catalog } : {}) }).then(
      (l) => {
        if (n !== era.current) return
        asking.current = 0
        setSchemas(l)
      },
      (e) => {
        if (n !== era.current) return
        asking.current = 0
        // Somebody else got there meanwhile.
        if (!was && on()) return load()
        // With a line it is no use to ask again with every other one.
        lost.current = !was
        note(e.message)
      }
    )
    if (d?.catalogs)
      call('tree.catalogs', { ds: ds.id }).then(
        (l) => n === era.current && setCatalogs(l),
        () => {}
      )
  }
  useEffect(() => {
    let on = true
    drop()
    if (!ds) return
    load()
    call('session.state', at!).then(
      (s) => on && setTx((x) => ({ ...x, mode: s.mode, open: s.inTx })),
      () => {}
    )
    return () => {
      on = false
      era.current++
    }
  }, [ds?.id, ds?.databases?.join('\0'), tab.catalog])
  const pulse = useCell(connected),
    there = !!ds && pulse.includes(ds.id)
  useEffect(() => {
    if (!ds) return
    const told = host.plugin.on('structure', (p: Told) => {
      if (!isFor(p, ds.id)) return
      if (p.schemas && p.catalog === tab.catalog) setSchemas(p.schemas)
      else if (isGone(p, tab.catalog)) {
        drop()
        // Nobody connects for it: without a line the lists come back with the next one.
        if (on()) load()
      }
    })
    return () => told.dispose()
  }, [ds?.id, tab.catalog])
  useEffect(() => {
    if (!there && !list && !asking.current) lost.current = true
    else if (there && lost.current) load()
  }, [pulse])
  // Nobody else sees what was changed before it is committed.
  const altered = useRef(false)
  useEffect(() => {
    if (!altered.current || run || tx.open || !ds) return
    altered.current = false
    void call('tree.changed', { ds: ds.id }).catch(() => {})
  }, [run, tx.open])
  const shared = !!ds?.session?.shared
  useEffect(() => {
    if (!shared || !at || run) return
    call('session.state', at).then(
      (s) => setTx((x) => (x.mode === s.mode && x.open === s.inTx ? x : { ...x, mode: s.mode, open: s.inTx })),
      () => {}
    )
  }, [shared, pulse, run])
  const waits = (l: Out[]) => l.reduce((n, o) => n + (o.type === 'result' && o.edits ? count(thaw(o.edits)) : 0), 0),
    unsent = waits(outs)
  useEffect(() => {
    // A shared session goes on without this tab, and so does its transaction.
    setDirty(
      tab.id,
      [
        tx.open && !shared && t('有未提交的交易', 'has an open transaction'),
        unsent && t('有 {0} 個未送出的變更', 'has {0} unsaved change(s)', unsent)
      ]
        .filter(Boolean)
        .join(t('、', ', ')) || undefined
    )
    keep(tab.id, 'edits', unsent || null)
  }, [tx.open, unsent, tag()])
  useEffect(
    () => () => {
      void call('result.drop', { ids: live.current }).catch(() => {})
    },
    []
  )

  useEffect(() => keep(tab.id, 'outs', outs), [outs])
  useEffect(() => keep(tab.id, 'active', active), [active])
  useEffect(() => keep(tab.id, 'limit', limit), [limit])
  useEffect(() => {
    keep(tab.id, 'log', log.slice(-100))
    keep(tab.id, 'counter', counter.current)
  }, [log])
  const absorb = (
    seen: { n: number; moved?: boolean; max?: number },
    s: JobState,
    from: Place | undefined,
    offsets: number[] | undefined,
    isLast: boolean
  ) => {
    // The newest entry can still grow, so it waits until the next one starts.
    const ready = isLast ? s.statements.length : Math.max(0, s.statements.length - 1)
    for (; seen.n < ready; seen.n++) {
      const r = s.statements[seen.n]!,
        i = seen.n
      setLog((l) => [...l.slice(-400), { id: ++counter.current, at: new Date(), r }])
      if (ds && MOVES.test(stripLeading(r.sql, familyOf(ds.kind)))) {
        seen.moved = true
        setOuts((l) => l.map((x) => (x.type === 'result' ? { ...x, moved: true } : x)))
      }
      if (r.result) {
        const o: Out = {
          id: r.result.id,
          type: 'result',
          title: tableOf(r.sql) ?? '',
          sql: r.sql,
          set: r.result,
          ms: r.ms,
          from,
          ...(seen.max ? { max: seen.max } : {}),
          ...(seen.moved ? { moved: true } : {})
        }
        live.current.push(r.result.id)
        setOuts((l) => {
          let title = o.title || `${t('結果', 'Result')} 1`
          for (let n = 2; l.some((x) => x.title === title); n++) title = o.title ? `${o.title} (${n})` : `${t('結果', 'Result')} ${n}`
          return [...l, { ...o, title }]
        })
        setActive(o.id)
      }
      if (r.error) {
        setActive('log')
        if (offsets && r.errorPos && offsets[i] !== undefined) editor.current?.mark({ err: offsets[i]! + r.errorPos - 1 })
      }
    }
  }
  /** What goes on in the bar meanwhile. `at`: since when. */
  const going = (job: string, x: Pick<JobState, 'current' | 'total'> | undefined, at: number) =>
    setRun({ job, at, text: x && x.total > 1 ? `${x.current + 1} / ${x.total}` : t('執行中', 'Running') })
  /** Nobody has to be told of what they saw. */
  const saw = (job: string) => {
    // A tab behind another one is not seen either.
    if (!document.hidden && document.hasFocus() && box.current?.offsetParent) void call('job.seen', { id: job }).catch(() => {})
  }
  const tell = { ok: t('查詢完成', 'Query finished'), bad: t('查詢失敗', 'Query failed') }
  const watch = async (job: string, seen: { n: number; max?: number }, at: number, from: Place | undefined, offsets?: number[]) => {
    keep(tab.id, 'job', { job, n: seen.n, at, from })
    const s = await follow(job, (x) => {
      going(job, x, at)
      absorb(seen, x, from, offsets, x.done)
      keep(tab.id, 'job', x.done ? null : { job, n: seen.n, at, from })
    })
    saw(job)
    if (s.error) {
      note(s.error)
      setActive('log')
    }
    setTx((x) => ({ ...x, open: !!s.inTransaction }))
  }
  // What was running when the page was closed ran on.
  useEffect(() => {
    const j = kept['job'] as { job: string; n: number; at?: number; from?: Place } | null | undefined
    if (!j) return
    going(j.job, undefined, j.at ?? Date.now())
    watch(j.job, { n: j.n }, j.at ?? Date.now(), j.from)
      .catch((e) => note((e as Error).message))
      .finally(() => {
        setRun(null)
        keep(tab.id, 'job', null)
      })
  }, [])
  /** From the first question to the end, so that nothing is asked or run twice at a time. */
  const busy = useRef(false)
  const execute = async (...x: Parameters<typeof carryOut>) => {
    if (busy.current) return
    busy.current = true
    try {
      await carryOut(...x)
    } finally {
      busy.current = false
    }
  }
  const carryOut = async (list: { text: string; start: number; repeat?: number }[], base: number, keepGoing = false) => {
    if (!ds || !at || run) return
    if (!list.length) {
      toast(t('沒有可執行的敘述', 'Nothing to run'), 'warn')
      return
    }
    const goes = waits(outs.filter((o) => o.type === 'result' && !o.pin))
    if (goes && !(await discard(goes))) return
    // With their values, so that what is shown is what will run.
    const statements = await fillParams(list, ds)
    if (!statements) return
    const risky = statements.map((s) => [s, classify(s.text, ds.kind).danger] as const).filter(([, x]) => x)
    if (risky.length) {
      const danger = risky.some(([, x]) => x !== 'write')
      const why = {
        drop: t('會刪除物件', 'drops an object'),
        truncate: t('會清空資料表', 'empties a table'),
        'update-all': t('沒有 WHERE，會更新所有資料列', 'has no WHERE and updates every row'),
        'delete-all': t('沒有 WHERE，會刪除所有資料列', 'has no WHERE and deletes every row'),
        flush: t('會清空整個資料庫', 'empties the database'),
        delete: t('可能會刪除資料', 'may delete data'),
        write: t('會新增或修改資料', 'inserts or updates data')
      }
      if (
        !(await confirmBox({
          title: t('在 {0} 執行？', 'Run on {0}?', ds.name),
          text: [...new Set(risky.map(([, x]) => why[x!]))].join(t('；', '; ')),
          sql: risky.map(([s]) => s.text).join(';\n'),
          ok: t('執行', 'Run'),
          danger,
          enter: !danger && !ds.careful,
          ...byName(ds, danger)
        }))
      )
        return
    }
    editor.current?.mark(list.length === 1 ? { now: [base + list[0]!.start, base + list[0]!.start + list[0]!.text.length] } : null)
    // Results of the last run make room.
    const kept = outs.filter((o) => o.type === 'result' && o.pin),
      stay = new Set(kept.map((o) => o.id)),
      old = live.current.filter((id) => !stay.has(id))
    live.current = [...stay]
    if (old.length) void call('result.drop', { ids: old }).catch(() => {})
    setOuts(kept)
    const began = Date.now(),
      seen = { n: 0, max: limit },
      from: Place = { ...at, ...(schema && (tab.schema || d?.defaultSchema !== schema) ? { schema } : {}) }
    setRun({ text: t('連線中', 'Connecting'), at: began })
    try {
      const job = await call('exec.start', {
        ...from,
        statements,
        maxRows: limit,
        keepGoing,
        tell
      })
      going(job, undefined, began)
      await watch(job, seen, began, from, list.some((y) => y.repeat) ? undefined : list.map((y) => base + y.start))
      if (list.some((x) => /^\s*(create|alter|drop|rename)\b/i.test(stripLeading(x.text, familyOf(ds.kind))))) altered.current = true
    } catch (e) {
      note((e as Error).message)
      setActive('log')
    } finally {
      setRun(null)
    }
  }
  const runCurrent = () => {
    const c = editor.current?.current()
    if (c && ds) void execute(c.selected ? splitStatements(c.text, ds.kind) : c.text ? [{ text: c.text, start: 0 }] : [], c.from)
  }
  const runAll = (keepGoing = false) => {
    if (ds) void execute(splitStatements(editor.current?.text() ?? '', ds.kind), 0, keepGoing)
  }
  const explain = async (analyze: boolean) => {
    const c = editor.current?.current()
    if (!c?.text || !ds || !at || run) return
    setRun({ text: 'EXPLAIN', at: Date.now() })
    try {
      const nodes = await call('plan', { ...at, ...(tab.schema ? { schema: tab.schema } : {}), sql: c.text.replace(/;\s*$/, ''), analyze })
      const o: Out = {
        id: `p${++counter.current}`,
        type: 'plan',
        title: analyze ? t('實際計畫', 'Actual plan') : t('執行計畫', 'Plan'),
        nodes,
        sql: c.text
      }
      setOuts((l) => [...l, o])
      setActive(o.id)
    } catch (e) {
      note((e as Error).message)
      setActive('log')
    } finally {
      setRun(null)
    }
  }
  /** Opens the structure of what a name stands for: a table, the table behind an alias or column, a view or a routine. */
  const define = async (parts: string[], sql: string) => {
    if (!ds) return
    const last = parts.at(-1)!,
      before = parts.at(-2),
      eq = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase(),
      at = { ...(tab.catalog ? { catalog: tab.catalog } : {}) }
    const find = async (name: string, where?: string) => {
      const l = await call('tree.objects', { ds: ds.id, ...at, schema: where ?? schema ?? '' }).catch(() => [])
      return l.find((o) => o.name === name) ?? l.find((o) => eq(o.name, name))
    }
    const from = before ? schemas.find((s) => eq(s.name, before))?.name : undefined
    let hit = from || !before ? await find(last, from) : undefined
    if (!hit && before) hit = await find(aliasOf(sql, before, ds.kind) ?? before)
    if (!hit && !before) {
      const x = ns?.tables.filter(
        (y) =>
          y.columns.some((c) => eq(c.name, last)) &&
          new RegExp(`(?<![\\w$])${y.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'i').test(sql)
      )
      if (x?.length === 1) hit = await find(x[0]!.name)
    }
    if (!hit && !before) {
      const t0 = aliasOf(sql, last, ds.kind)
      if (t0) hit = await find(t0)
    }
    if (!hit) {
      toast(t('找不到「{0}」的定義', 'No definition found for {0}', parts.join('.')), 'warn')
      return
    }
    openDdl(ds, {
      ...at,
      ...((from ?? schema) ? { schema: from ?? schema! } : {}),
      name: hit.name,
      kind: hit.kind,
      ...(hit.detail ? { detail: hit.detail } : {})
    })
  }
  const tidy = () => {
    const e = editor.current,
      f = d?.formatter
    if (!e || !f) return
    try {
      e.replace(formatSql(e.text(), { language: f as 'sql', keywordCase: 'preserve', tabWidth: 2 }))
    } catch (x) {
      toast((x as Error).message.split('\n')[0]!, 'warn')
    }
  }
  const setMode = async (mode: 'auto' | 'manual', isolation = tx.isolation) => {
    if (!at) return
    try {
      await call('tx.mode', { ...at, mode, ...(isolation ? { isolation } : {}) })
      setTx((x) => ({ ...x, mode, isolation }))
    } catch (e) {
      failed((e as ApiError).code === 'IN_TX' ? new Error(t('請先提交或回復目前的交易', 'Commit or roll back first')) : e)
    }
  }
  const ending = useRef(false),
    [ends, setEnds] = useState(false)
  const finish = async (how: 'commit' | 'rollback') => {
    // A second press would find nothing to end, and say that it was committed.
    if (!at || ending.current) return
    ending.current = true
    setEnds(true)
    let open = false
    try {
      await saving(
        how === 'commit' ? t('正在提交…', 'Committing…') : t('正在回復…', 'Rolling back…'),
        (run) => call('tx.finish', { ...at, how, run }),
        true
      )
      note(how === 'commit' ? t('已提交', 'Committed') : t('已回復', 'Rolled back'))
    } catch (e) {
      note((e as Error).message)
      setActive('log')
      // A commit that was refused may leave it open, to be rolled back.
      open = await call('session.state', at).then(
        (s) => s.inTx,
        () => false
      )
    }
    ending.current = false
    setEnds(false)
    setTx((x) => ({ ...x, open }))
  }
  const pickSource = async (id: string) => {
    if (unsent && !(await discard(unsent))) return
    if (tx.open) {
      toast(t('請先提交或回復目前的交易', 'Commit or roll back first'), 'warn')
      return
    }
    const s = sources.value.find((x) => x.id === id)
    await call('session.close', { session: tab.id }).catch(() => {})
    const old = live.current.splice(0)
    if (old.length) void call('result.drop', { ids: old }).catch(() => {})
    setTx({ mode: 'auto', isolation: '', open: false })
    setOuts([])
    setActive('log')
    patchTab(tab.id, { ds: id, dsName: s?.name, catalog: undefined, schema: undefined } as Partial<Tab>)
  }
  // Follows the file's first line until something has run or a source was picked, so it never moves away from open work.
  const named = sqlFile.value ? headerSource(tab.sql) : undefined,
    follows = sqlFile.value && !tab.ds && !tx.open && !run && !outs.length
  useEffect(() => {
    if (follows && named !== tab.dsName) patchTab(tab.id, { dsName: named } as Partial<Tab>)
  }, [follows, named])
  const cur = outs.find((o) => o.id === active),
    results = outs.filter((o) => o.type === 'result')
  const change = (id: string, v: { title?: string; pin?: boolean }) =>
    setOuts((l) => l.map((o) => (o.id === id ? ({ ...o, ...v } as Out) : o)))
  const shut = async (o: Out) => {
    if (waits([o]) && !(await discard(waits([o])))) return
    live.current = live.current.filter((id) => id !== o.id)
    if (o.type === 'result') void call('result.drop', { ids: [o.id] }).catch(() => {})
    setOuts((l) => l.filter((x) => x.id !== o.id))
    // The one beside it comes to the front.
    const i = outs.indexOf(o)
    if (active === o.id) setActive((outs[i + 1] ?? outs[i - 1])?.id ?? 'log')
  }
  /** Asks a query that reached its limit again, for more rows, in the place of its result. */
  const more = async (o: Extract<Out, { type: 'result' }>, maxRows: number, sent = false) => {
    if (!o.from || run || busy.current) return
    if (!sent && waits([o]) && !(await discard(waits([o])))) return
    busy.current = true
    const began = Date.now()
    setRun({ text: t('連線中', 'Connecting'), at: began })
    try {
      const job = await call('exec.start', {
        // Where it ran, whatever is chosen above by now.
        ...o.from,
        statements: [{ text: o.sql }],
        maxRows,
        tell
      })
      going(job, undefined, began)
      const s = await follow(job),
        r = s.statements.find((x) => x.result)
      saw(job)
      const id = r?.result?.id,
        bad = s.error ?? s.statements.find((x) => x.error)?.error
      if (!r?.result || !id || bad) {
        // Rows that came before an error or a stop are not all there are; those from before stay.
        if (id) void call('result.drop', { ids: [id] }).catch(() => {})
        throw new ApiError(bad ?? t('沒有結果', 'No result'))
      }
      // Closed meanwhile.
      if (!live.current.includes(o.id)) return void call('result.drop', { ids: [id] }).catch(() => {})
      live.current = [...live.current.filter((x) => x !== o.id), id]
      setOuts((l) =>
        l.map((x) => (x.id === o.id ? { ...(x as typeof o), id, set: r.result!, ms: r.ms, max: maxRows, edits: undefined } : x))
      )
      setActive((a) => (a === o.id ? id : a))
      void call('result.drop', { ids: [o.id] }).catch(() => {})
      setTx((x) => ({ ...x, open: !!s.inTransaction }))
    } catch (e) {
      failed(e)
      if (sent)
        toast(
          t(
            '變更已寫入，但重新讀取失敗，畫面上還是先前的資料',
            'The changes are saved, but reading again failed; these are still the rows from before'
          ),
          'warn'
        )
    } finally {
      busy.current = false
      setRun(null)
    }
  }
  const against = async (a: Extract<Out, { type: 'result' }>, b: Extract<Out, { type: 'result' }>) => {
    try {
      const [x, y] = await Promise.all(
        [a, b].map(async (o): Promise<Side> => {
          const r = await allRows(o.set, 20_000)
          return { title: o.title, columns: o.set.columns, rows: r.rows, cut: r.cut || o.set.truncated }
        })
      )
      await resultsDialog(x!, y!)
    } catch (e) {
      failed(e)
    }
  }
  const outMenu = (o: Out) => [
    ...(o.type === 'result'
      ? [
          {
            label: o.pin ? t('取消固定', 'Unpin') : t('固定這個結果', 'Pin this result'),
            icon: o.pin ? 'check' : '',
            run: () => change(o.id, { pin: !o.pin })
          },
          ...results
            .filter((x) => x !== o)
            .map((x) => ({ label: `${t('比較：', 'Compare with ')}${x.title}`, icon: 'diff', run: () => against(o, x) }))
        ]
      : []),
    {
      label: t('重新命名…', 'Rename…'),
      run: async () => {
        const v = await promptBox({
          title: t('重新命名', 'Rename'),
          label: t('新名稱', 'New name'),
          value: o.title,
          ok: t('套用', 'Apply')
        })
        if (v?.trim()) change(o.id, { title: v.trim() })
      }
    },
    { label: t('關閉', 'Close'), icon: 'x', run: () => shut(o) }
  ]
  return (
    <div class="col" ref={box}>
      <div class="bar">
        {run ? (
          <Btn
            icon="stop"
            kind="warn"
            label={t('停止', 'Stop')}
            title={t('停止', 'Stop')}
            onClick={() => run.job && stopJob(run.job).catch(failed)}
          />
        ) : (
          <Btn
            icon="play"
            kind="go"
            label={t('執行', 'Run')}
            disabled={!ds}
            title={`${t('執行目前敘述或選取範圍', 'Run the current statement or selection')} (${mod}Enter)`}
            onClick={runCurrent}
          />
        )}
        <Btn
          icon="more"
          title={t('更多執行方式', 'More ways to run')}
          disabled={!ds || !!run}
          onClick={(e) =>
            openMenu(
              e,
              [
                { label: t('執行全部', 'Run all'), icon: 'play', key: `${mod}⇧Enter`, run: () => runAll() },
                { label: t('執行全部，遇錯繼續', 'Run all, continue on errors'), run: () => runAll(true) },
                null,
                { label: t('執行計畫', 'Explain plan'), icon: 'plan', disabled: !d?.explain, run: () => explain(false) },
                { label: t('實際執行計畫', 'Explain analyze'), disabled: d?.explain !== 'plan+analyze', run: () => explain(true) },
                null,
                {
                  label: t('跳到定義', 'Go to definition'),
                  icon: 'braces',
                  key: `F12 / ${mod}Click`,
                  disabled: !d?.sql,
                  run: () => {
                    const x = editor.current?.name()
                    if (x?.parts.length) return define(x.parts, x.sql)
                    toast(t('請先把游標放在名稱上', 'Put the cursor on a name first'), 'warn')
                    return undefined
                  }
                },
                {
                  label: t('尋找使用處…', 'Find usages…'),
                  icon: 'search',
                  disabled: !d?.sql,
                  run: () => {
                    const x = editor.current?.name()
                    if (x?.parts.length && ds)
                      void usagesDialog(
                        ds,
                        { ...(tab.catalog ? { catalog: tab.catalog } : {}), schema: schema ?? '' },
                        ns?.tables.find((y) => y.name.toLowerCase() === x.parts.at(-1)!.toLowerCase())?.name ?? x.parts.at(-1)!
                      )
                    else toast(t('請先把游標放在名稱上', 'Put the cursor on a name first'), 'warn')
                  }
                },
                null,
                { label: t('格式化 SQL', 'Format SQL'), icon: 'braces', key: '⇧Alt+F', disabled: !d?.formatter || locked, run: tidy },
                {
                  label: t('儲存查詢…', 'Save the query…'),
                  icon: 'star',
                  disabled: !tab.sql.trim(),
                  run: () => saveQuery(tab, ds)
                },
                { label: t('已存查詢…', 'Saved queries…'), icon: 'rows', run: () => queriesDialog() },
                ...(host.files && !sqlFile.value
                  ? [
                      {
                        label: t('存成 .sql 檔…', 'Save as a .sql file…'),
                        icon: 'save',
                        disabled: !tab.sql.trim(),
                        run: () => saveSql(tab)
                      }
                    ]
                  : []),
                {
                  label: t('匯出查詢結果到檔案…', 'Export query to file…'),
                  icon: 'save',
                  disabled: !d?.sql,
                  run: async () => {
                    const c = editor.current?.current()
                    if (c?.text && ds)
                      await exportDialog({
                        ds,
                        name: 'query',
                        from: {
                          type: 'sql',
                          sql: c.text.replace(/;\s*$/, ''),
                          ...(tab.catalog ? { catalog: tab.catalog } : {}),
                          ...(schema ? { schema } : {})
                        }
                      })
                  }
                }
              ],
              e.currentTarget
            )
          }
        />
        <select
          class="sel"
          aria-label={t('資料來源', 'Data source')}
          value={ds?.id ?? ''}
          onChange={(e) => void pickSource(e.currentTarget.value)}
        >
          {!ds && <option value="">{t('選擇資料來源', 'Pick a data source')}</option>}
          {ds && !sources.value.some((s) => s.id === ds.id) && <option value={ds.id}>{ds.name}</option>}
          {sources.value.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {ds?.careful && (
          <span
            class="chip care"
            title={t(
              '正式環境：預設手動提交，刪除前要輸入連線名稱',
              'Needs care: manual commits by default, and deleting asks for the name of the connection'
            )}
          >
            {t('正式', 'care')}
          </span>
        )}
        {mode === 'sql' && <Exit />}
        {catalogs.length > 1 && (
          <select
            class="sel"
            aria-label={t('資料庫', 'Database')}
            value={tab.catalog ?? catalogs.find((c) => c.current)?.name}
            disabled={tx.open}
            onChange={(e) => patchTab(tab.id, { catalog: e.currentTarget.value, schema: undefined } as Partial<Tab>)}
          >
            {catalogs.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
        )}
        {visible.length > 0 &&
          visible[0]!.name !== '' &&
          ds?.kind !== 'sqlserver' &&
          ds?.kind !== 'dynamodb' &&
          ds?.kind !== 'couchbase' && (
            <select
              class="sel"
              aria-label="Schema"
              value={schema ?? ''}
              onChange={(e) => patchTab(tab.id, { schema: e.currentTarget.value } as Partial<Tab>)}
            >
              {!visible.some((s) => s.name === schema) && <option value="">schema</option>}
              {visible.map((s) => (
                <option key={s.name}>{s.name}</option>
              ))}
            </select>
          )}
        <span class="sp" />
        {d?.transactions && (
          <>
            <Btn
              label={tx.mode === 'auto' ? t('自動提交', 'Auto-commit') : t('手動交易', 'Manual')}
              kind={tx.mode === 'manual' ? 'on' : ''}
              title={t('交易模式', 'Transaction mode')}
              onClick={(e) =>
                openMenu(
                  e,
                  [
                    { label: t('自動提交', 'Auto-commit'), icon: tx.mode === 'auto' ? 'check' : '', run: () => setMode('auto') },
                    { label: t('手動提交', 'Manual commit'), icon: tx.mode === 'manual' ? 'check' : '', run: () => setMode('manual') },
                    null,
                    ...['', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'].map((l) => ({
                      label: l || t('預設隔離等級', 'Default isolation'),
                      icon: tx.isolation === l ? 'check' : '',
                      disabled: ds?.kind === 'sqlite' || tx.open,
                      run: () => setMode('manual', l)
                    }))
                  ],
                  e.currentTarget
                )
              }
            />
            {(tx.mode === 'manual' || tx.open) && (
              <>
                <Btn
                  icon="check"
                  kind={tx.open ? 'line' : ''}
                  label={t('提交', 'Commit')}
                  disabled={!tx.open || !!run || ends}
                  onClick={() => finish('commit')}
                />
                <Btn icon="undo" label={t('回復', 'Roll back')} disabled={!tx.open || !!run || ends} onClick={() => finish('rollback')} />
              </>
            )}
          </>
        )}
        <select
          class="sel"
          aria-label={t('最多列數', 'Row limit')}
          title={t('最多列數', 'Row limit')}
          value={limit}
          onChange={(e) => setLimit(Number(e.currentTarget.value))}
        >
          {LIMITS.map((n) => (
            <option key={n} value={n}>
              {t('{0} 列', '{0} rows', num(n))}
            </option>
          ))}
        </select>
      </div>
      <div style={{ height: `${top}%`, display: 'flex', minHeight: 60 }}>
        <SqlEditor
          value={tab.sql}
          rev={rev}
          kind={ds?.kind ?? 'postgres'}
          handle={editor}
          readOnly={locked}
          onChange={(sql) => patchTab(tab.id, { sql, safe: undefined } as Partial<Tab>)}
          onRun={runCurrent}
          onRunAll={() => runAll()}
          onFormat={tidy}
          {...(ns ? { schema: ns.ns, model: ns.tables, joins: ns.all } : {})}
          onDefine={(p, s) => void define(p, s).catch(failed)}
          {...(schema ? { defaultSchema: schema } : {})}
          hint={ds?.kind === 'mongodb' ? 'db.collection.find({ })' : ds?.kind === 'redis' ? 'GET key' : `SELECT …  (${mod}Enter)`}
        />
      </div>
      <div
        class="hsplit"
        onPointerDown={(e) => {
          const h = box.current!.clientHeight,
            from = top
          drag(e, (_, dy) => setTop(Math.max(12, Math.min(85, from + (dy / h) * 100))))
        }}
      />
      <div class="sub" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={active === 'log'}
          class={active === 'log' ? 'on' : ''}
          onClick={() => setActive('log')}
        >
          <Icon n="term" />
          {t('輸出', 'Output')}
        </button>
        {outs.map((o) => (
          <span class="rt" key={o.id}>
            <button
              type="button"
              role="tab"
              aria-selected={active === o.id}
              class={active === o.id ? 'on' : ''}
              title={o.sql}
              onClick={() => setActive(o.id)}
              onAuxClick={(e) => {
                if (e.button === 1) shut(o)
              }}
              onContextMenu={(e) => {
                setActive(o.id)
                openMenu(e, outMenu(o))
              }}
            >
              <Icon n={o.type === 'plan' ? 'plan' : 'table'} />
              {o.title}
              {o.type === 'result' && o.pin && <span class="chip">{t('固定', 'pinned')}</span>}
            </button>
            <button type="button" class="x" aria-label={t('關閉 {0}', 'Close {0}', o.title)} onClick={() => shut(o)}>
              <Icon n="x" />
            </button>
          </span>
        ))}
        {run && (
          <span class="chk dim" style={{ padding: '0 10px' }}>
            <Spin />
            {run.text}
            <Elapsed key={run.at} since={run.at} />
          </span>
        )}
      </div>
      {cur?.type === 'result' && ds ? (
        <ResultView
          key={cur.id}
          o={cur}
          ds={ds}
          {...(run ? {} : { more: (n) => void more(cur, n) })}
          onEdits={(edits) => setOuts((l) => l.map((x) => (x.id === cur.id ? { ...(x as typeof cur), edits } : x)))}
          onSent={async () => {
            const s = await call('session.state', cur.from!).catch(() => undefined)
            if (s) setTx((x) => ({ ...x, open: s.inTx }))
            // Read again, as triggers and defaults may have changed more than what was typed.
            await more(cur, cur.max ?? Math.max(limit, cur.set.rowCount), true)
          }}
        />
      ) : cur?.type === 'plan' ? (
        <PlanView key={cur.id} nodes={cur.nodes} />
      ) : (
        <Log entries={log} busy={!!run} onClear={() => setLog([])} />
      )}
      {sqlFile.value && !ds && (
        <div class="status">
          {named
            ? t('找不到名為「{0}」的資料來源', 'No data source is named “{0}”', named)
            : t(
                '在第一行加上 -- datasource: 名稱，可記住這個檔案使用的資料來源',
                'Add -- datasource: name on the first line to remember this file’s data source'
              )}
        </div>
      )}
    </div>
  )
}
/** Rows of a result, up to a number that can be drawn or compared here. */
async function allRows(set: ResultSet, max: number): Promise<{ rows: Cell[][]; cut: boolean }> {
  const rows: Cell[][] = [],
    n = Math.min(set.rowCount, max)
  while (rows.length < n) {
    const r = await call('result.page', { id: set.id, offset: rows.length, limit: Math.min(1000, n - rows.length) })
    if (!r.rows.length) break
    const at = rows.length
    rows.push(...r.rows)
    for (const c of r.cut) {
      const [y, x] = c.split(',').map(Number)
      rows[at + y!]![x!] = await call('result.cell', { id: set.id, row: at + y!, col: x! })
    }
  }
  return { rows, cut: rows.length < set.rowCount }
}
/** The table a plain query reads, as a name for its tab. */
const tableOf = (sql: string): string | undefined => /\bfrom\s+(?:[\w$."`[\]]+\.)?["`[]?([\w$ -]+?)["`\]]?(?:\s|;|$)/i.exec(sql)?.[1]

async function fillParams(
  list: { text: string; repeat?: number }[],
  ds: DataSource
): Promise<{ text: string; repeat?: number }[] | undefined> {
  // Names inside routine bodies and PL/SQL assignments are not questions for the person.
  const found = list.map((s) =>
      /^\s*(create|alter|do|declare|begin)\b/i.test(codeOnly(s.text, ds.kind)) ? [] : findParams(s.text, ds.kind)
    ),
    names = [...new Set(found.flat().map((p) => p.name))]
  const plain = list.map(({ text, repeat }) => ({ text, ...(repeat ? { repeat } : {}) }))
  if (!names.length) return plain
  const values = await openDialog<Record<string, string>>((close) => <Params names={names} close={close} />)
  if (!values) return undefined
  return plain.map((s, i) => {
    let text = s.text
    for (const p of [...found[i]!].reverse()) text = text.slice(0, p.start) + (values[p.name] || 'NULL') + text.slice(p.end)
    return { ...s, text }
  })
}
const remembered = new Map<string, string>()
function Params({ names, close }: { names: string[]; close: (v?: Record<string, string>) => void }) {
  const [v, set] = useState<Record<string, string>>(() => Object.fromEntries(names.map((n) => [n, remembered.get(n) ?? ''])))
  const ok = () => {
    for (const [k, x] of Object.entries(v)) remembered.set(k, x)
    close(v)
  }
  return (
    <Dlg
      title={t('參數', 'Parameters')}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
          <Btn kind="go" label={t('執行', 'Run')} onClick={ok} />
        </>
      }
    >
      <p class="dim" style={{ marginTop: 0 }}>
        {t('值會原樣放進 SQL，文字請自行加上引號。', 'Values go into the SQL as typed; put quotes around text.')}
      </p>
      <div class="form">
        {names.map((n) => (
          <Fragment key={n}>
            <label>{n}</label>
            <input
              class="in mono"
              value={v[n]}
              onInput={(e) => {
                const x = e.currentTarget.value
                set((o) => ({ ...o, [n]: x }))
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.isComposing) ok()
              }}
            />
          </Fragment>
        ))}
      </div>
    </Dlg>
  )
}

function Log({ entries, busy, onClear }: { entries: LogEntry[]; busy: boolean; onClear: () => void }) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [entries.length])
  if (!entries.length)
    return (
      <div class="empty">
        <p hidden={busy}>
          {t(
            '{0}Enter 執行游標所在的敘述，選取範圍則只執行選取部分。',
            '{0}Enter runs the statement at the cursor, or just the selection.',
            mod
          )}
        </p>
      </div>
    )
  return (
    <div
      class="log"
      onContextMenu={(e) =>
        openMenu(e, [
          { label: t('清除輸出', 'Clear output'), icon: 'trash', run: onClear },
          {
            label: t('複製全部', 'Copy all'),
            icon: 'copy',
            run: () => {
              copyText(entries.map((x) => (x.r ? `${x.r.sql}\n-- ${x.r.error ?? describe(x.r)}` : `-- ${x.note}`)).join('\n'))
            }
          }
        ])
      }
    >
      {entries.map((x) => (
        <div class="e" key={x.id}>
          <span class="dim">{x.at.toLocaleTimeString(tag())} </span>
          {x.r ? (
            <>
              <div class="sql">{x.r.sql}</div>
              {x.r.messages?.map((m, i) => (
                <div key={i}>{m}</div>
              ))}
              <div class={x.r.error ? 'bad-t' : 'good-t'}>{x.r.error ?? describe(x.r)}</div>
            </>
          ) : (
            x.note
          )}
        </div>
      ))}
      <div ref={end} />
    </div>
  )
}
const describe = (r: StatementResult) =>
  `${r.result ? nRows(r.result.rowCount) + (r.result.truncated ? t('（已達上限）', ' (limit reached)') : '') : r.affected !== undefined ? t('影響 {0} 列', r.affected === 1 ? '{0} row affected' : '{0} rows affected', num(r.affected)) : t('完成', 'Done')} · ${r.ms} ms`

function ResultView({
  o,
  ds,
  more,
  onEdits,
  onSent
}: {
  o: Extract<Out, { type: 'result' }>
  ds: DataSource
  more?: (rows: number) => void
  onEdits: (e: Frozen | undefined) => void
  onSent: () => Promise<void>
}) {
  const side = useCell(panel)
  const rows = useRef(new Map<number, Cell[]>()),
    cut = useRef(new Set<string>()),
    loading = useRef(new Set<number>()),
    [, tick] = useState(0),
    [sel, setSel] = useState<Range | null>(null),
    [find, setFind] = useState('')
  const [order, setOrder] = useState<{ column: string; desc: boolean }[]>([]),
    [index, setIndex] = useState<number[]>(),
    PAGE = 250
  const load = useCallback(
    async (from: number, to: number) => {
      for (let p = Math.floor(from / PAGE); p <= Math.floor(Math.max(from, to - 1) / PAGE); p++) {
        if (loading.current.has(p) || p * PAGE >= o.set.rowCount) continue
        loading.current.add(p)
        try {
          // One answer carries less than a page when its cells are long.
          for (let at = p * PAGE; at < Math.min((p + 1) * PAGE, o.set.rowCount);) {
            const r = await call('result.page', { id: o.set.id, offset: at, limit: (p + 1) * PAGE - at })
            r.rows.forEach((x, i) => rows.current.set(at + i, x))
            for (const c of r.cut) {
              const [y, x] = c.split(',').map(Number)
              cut.current.add(`${at + y!},${x}`)
            }
            at += r.rows.length
            if (!r.rows.length) break
          }
          tick((n) => n + 1)
        } catch (e) {
          loading.current.delete(p)
          failed(e)
        }
      }
    },
    [o.set.id]
  )
  const taken: NonNullable<Parameters<typeof Grid>[0]['taken']> = useRef(undefined)
  const at = (r: number) => index?.[r] ?? r
  const sort = async (column: string, add: boolean) => {
    const old = order.find((x) => x.column === column),
      rest = add ? order.filter((x) => x.column !== column) : [],
      next = !old ? [...rest, { column, desc: false }] : old.desc ? rest : [...rest, { column, desc: true }]
    setOrder(next)
    if (!next.length) {
      setIndex(undefined)
      return
    }
    await load(0, o.set.rowCount)
    const keys = next.map((k) => ({ i: o.set.columns.findIndex((c) => c.name === k.column), desc: k.desc }))
    const cmp = (a: Cell, b: Cell, num: boolean) =>
      a === b ? 0 : a === null ? 1 : b === null ? -1 : num ? Number(a) - Number(b) : String(a).localeCompare(String(b))
    setIndex(
      Array.from({ length: o.set.rowCount }, (_, i) => i).sort((a, b) => {
        for (const k of keys) {
          const c = cmp(rows.current.get(a)?.[k.i] ?? null, rows.current.get(b)?.[k.i] ?? null, o.set.columns[k.i]!.kind === 'number')
          if (c) return k.desc ? -c : c
        }
        return a - b
      })
    )
  }
  // Rows of one table that brought their key can be edited; which table that is, the session it ran in says.
  const [table, setTable] = useState<EditableResult | null>(null),
    [enums, setEnums] = useState<Record<string, string[]>>({}),
    [edits, setEdits] = useState<Edits>(() => (o.edits ? thaw(o.edits) : none())),
    undo = useRef<Edits[]>([]),
    redo = useRef<Edits[]>([]),
    now = useRef({ edits, sending: false }),
    [sending, setSending] = useState(false),
    waiting = count(edits)
  now.current.edits = edits
  useEffect(() => {
    if (!o.from || o.moved || !plainSelect(o.sql, ds.kind)) return void setTable(null)
    let live = true
    call('result.table', { ...o.from, sql: o.sql, columns: o.set.columns.map((c) => c.name) }).then(
      (x) => {
        if (!live) return
        setTable(x)
        if (x && isPg(ds.kind))
          call('data.enums', { ds: ds.id, ref: x.ref }).then(
            (l) => live && setEnums(l),
            () => {}
          )
      },
      () => {}
    )
    return () => {
      live = false
    }
  }, [o.moved])
  const take = (e: Edits) => {
      now.current.edits = e
      setEdits(e)
      onEdits(count(e) ? freeze(e) : undefined)
    },
    change = (f: (e: Edits) => void) => {
      if (now.current.sending) return
      undo.current.push(now.current.edits)
      redo.current = []
      const e = copyOf(now.current.edits)
      f(e)
      take(e)
    },
    step = (from: Edits[], to: Edits[]) => {
      const e = !now.current.sending && from.pop()
      if (!e) return
      to.push(now.current.edits)
      take(e)
    },
    /** By the place in what was read, whatever the order shown. */
    canEdit = (r: number) => !!table && !!rows.current.get(at(r)) && !table.keyAt.some((c) => cut.current.has(`${at(r)},${c}`)),
    editable = (r: number, c: number) => !!table?.columns[c] && canEdit(r) && !edits.deleted.has(at(r)),
    set = (e: Edits, r: number, c: number, v: Val) =>
      putIn(e, at(r), table!.columns[c]!, v, rows.current.get(at(r))![c]!, cut.current.has(`${at(r)},${c}`)),
    del = (s: Range) =>
      change((e) => {
        for (let r = s.r0; r <= s.r1; r++) if (canEdit(r) && !e.deleted.delete(at(r))) e.deleted.add(at(r))
      }),
    submit = async () => {
      const { edits } = now.current
      if (!table || !count(edits) || now.current.sending) return
      now.current.sending = true
      try {
        const changes = changesOf(edits, (r) => Object.fromEntries(table.key.map((k, i) => [k, rows.current.get(r)![table.keyAt[i]!]!]))),
          p = { ds: ds.id, ref: table.ref, changes, session: o.from!.session },
          sql = await call('data.changes', { ...p, dryRun: true })
        if (!(await askToSubmit(ds, table.ref.name, changes, sql))) return
        setSending(true)
        await saving(t('正在儲存變更…', 'Saving the changes…'), (run) => call('data.changes', { ...p, run }))
        take(none())
        undo.current = []
        redo.current = []
        toast(t('已送出 {0} 個變更', 'Submitted {0} change(s)', changes.length))
        await onSent()
      } catch (e) {
        failed(e)
      } finally {
        now.current.sending = false
        setSending(false)
      }
    }
  const row = useCallback(
    (r: number) => {
      const i = index?.[r] ?? r,
        x = rows.current.get(i),
        ch = edits.changed.get(i)
      return x && ch ? x.map((v, c) => cellOf(ch[table?.columns[c]?.name ?? ''], v)) : x
    },
    [index, edits, table]
  )
  // Looked for where all rows are, and all of each value.
  const grid = useRef<GridHandle>(null),
    seek = useRef<HTMLInputElement>(null),
    [found, setFound] = useState<{ text: string; at: number[]; more: boolean }>()
  useEffect(() => {
    if (!find) return
    let live = true
    const id = setTimeout(
      () =>
        call('result.find', { id: o.set.id, text: find }).then(
          (x) => live && setFound({ text: find, ...x }),
          (e) => live && failed(e)
        ),
      150
    )
    return () => {
      live = false
      clearTimeout(id)
    }
  }, [find])
  const hits = useMemo((): Hits => {
    if (!find || found?.text !== find) return { list: [], busy: !!find }
    const n = o.set.columns.length,
      place = index && new Map(index.map((r, i) => [r, i])),
      list = found.at.map((x) => ({ r: place?.get(Math.floor(x / n)) ?? Math.floor(x / n), c: x % n }))
    return { list: place ? list.sort((a, b) => a.r - b.r || a.c - b.c) : list, more: found.more }
  }, [find, found, index])
  const next = LIMITS.find((n) => n > o.set.rowCount),
    canMore = !!more && !!next && !!o.set.truncated && !!o.from && !o.moved && classify(o.sql, ds.kind).read
  const full = async (r: number, c: number): Promise<Cell> =>
    cut.current.has(`${at(r)},${c}`) && edits.changed.get(at(r))?.[table?.columns[c]?.name ?? ''] === undefined
      ? call('result.cell', { id: o.set.id, row: at(r), col: c })
      : (row(r)?.[c] ?? null)
  const open = async (r: number, c: number) => {
    try {
      const v = await valueDialog(o.set.columns[c]!, await full(r, c), editable(r, c))
      if (v) change((e) => set(e, r, c, v.value))
    } catch (e) {
      failed(e)
    }
  }
  return (
    <div
      class="col"
      onKeyDown={(e) => {
        const m = mac ? e.metaKey : e.ctrlKey,
          k = e.key.toLowerCase(),
          typing = /^(INPUT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)
        if (e.key === 'F4') togglePanel()
        else if (m && k === 'enter' && waiting) void submit()
        else if (m && !typing && ((k === 'z' && e.shiftKey) || (k === 'y' && !mac))) step(redo.current, undo.current)
        else if (m && !typing && k === 'z') step(undo.current, redo.current)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div class="beside">
        <Grid
          columns={o.set.columns}
          count={o.set.rowCount}
          row={row}
          onView={(a, b) => {
            if (!index) void load(a, b)
          }}
          sort={order}
          onSort={(c, add) => void sort(c, add)}
          onSelect={setSel}
          onOpen={open}
          full={full}
          find={find}
          onFind={() => seek.current?.select()}
          handle={grid}
          taken={taken}
          {...(table
            ? {
                editable,
                keyColumns: table.keyAt.map((c) => o.set.columns[c]!.name),
                onEdit: (cells: { r: number; c: number }[], v: Cell) =>
                  change((e) => {
                    for (const x of cells) set(e, x.r, x.c, v)
                  }),
                choices: (_: number, c: number) => choicesOf(table.columns[c]!, enums, table.columns[c]!.nullable),
                rowClass: (r: number) => (edits.deleted.has(at(r)) ? 'del' : ''),
                cellClass: (r: number, c: number) => (edits.changed.get(at(r))?.[table.columns[c]?.name ?? ''] !== undefined ? 'chg' : '')
              }
            : {})}
          sql={{ kind: ds.kind, ref: { name: tableOf(o.sql) ?? 'result', kind: 'table' }, key: [] }}
          menu={(s) => [
            {
              label: editable(s.r, s.c) ? t('在編輯器中開啟值', 'Open in value editor') : t('檢視完整內容', 'View value'),
              icon: 'view',
              ...(editable(s.r, s.c) ? {} : { key: 'Enter' }),
              run: () => open(s.r, s.c)
            },
            ...(table
              ? [
                  {
                    label: t('設為 NULL', 'Set NULL'),
                    key: 'Del',
                    disabled: !editable(s.r, s.c),
                    run: () =>
                      change((e) => {
                        for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) if (editable(r, c)) set(e, r, c, null)
                      })
                  },
                  {
                    label: t('刪除／還原選取的列', 'Delete / restore selected rows'),
                    icon: 'trash',
                    disabled: !canEdit(s.r),
                    run: () => del(s)
                  }
                ]
              : []),
            ...(isGeo(row(s.r)?.[s.c] ?? null)
              ? [
                  {
                    label: t('在圖上檢視這一欄', 'Draw this column'),
                    icon: 'graph',
                    run: async () => {
                      const n = Math.min(o.set.rowCount, 5000)
                      await load(0, n)
                      await geoDialog(
                        o.set.columns[s.c]!.name,
                        Array.from({ length: n }, (_, r) => ({ label: String(r + 1), value: rows.current.get(r)?.[s.c] ?? null }))
                      )
                    }
                  }
                ]
              : [])
          ]}
        />
        {side.on && (
          <RowPanel
            columns={o.set.columns}
            at={sel}
            row={sel ? row(sel.r) : undefined}
            full={full}
            editable={editable}
            set={(r, c, v) => change((e) => set(e, r, c, v))}
            go={(c) => sel && grid.current?.go(sel.r, c)}
          />
        )}
      </div>
      <div class="status">
        <span>
          {nRows(o.set.rowCount)}
          {o.set.truncated && (
            <b class="warn-t" title={t('排序、尋找與加總只包含這些列', 'Sorting, finding and sums cover only these rows')}>
              {' '}
              · {t('已達列數上限', 'row limit reached')}
            </b>
          )}{' '}
          · {o.ms} ms
        </span>
        {table && (
          <>
            <Btn
              icon="undo"
              title={`${t('復原', 'Undo')} (${mod}Z)`}
              disabled={!undo.current.length}
              onClick={() => step(undo.current, redo.current)}
            />
            <Btn
              icon="redo"
              title={`${t('重做', 'Redo')} (${mac ? '⌘⇧Z' : 'Ctrl+Y'})`}
              disabled={!redo.current.length}
              onClick={() => step(redo.current, undo.current)}
            />
          </>
        )}
        {waiting > 0 && (
          <Btn
            icon="up"
            kind="go"
            label={t('送出 {0} 個變更', 'Submit {0}', waiting)}
            title={`${mod}Enter`}
            disabled={sending || !table || !more}
            onClick={submit}
          />
        )}
        {canMore && (
          <button type="button" class="link" title={t('重新執行這個查詢', 'Runs this query again')} onClick={() => more(next)}>
            {t('載入到 {0} 列', 'Load up to {0} rows', num(next))}
          </button>
        )}
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{summarize({ row, columns: o.set.columns }, sel)}</span>
        <FindBox text={find} set={setFind} hits={hits} at={sel} grid={grid} box={seek} />
        <FormatPick canUpdate={false} onExport={sel ? () => exportSelection(ds, tableOf(o.sql) ?? 'result', taken) : undefined} />
        <PanelButton />
        <Btn
          icon="seq"
          title={t('畫成圖表', 'Draw a chart')}
          disabled={!o.set.rowCount}
          onClick={async () => {
            try {
              const r = await allRows(o.set, 20_000)
              await chartDialog(o.set.columns, r.rows, r.cut || o.set.truncated)
            } catch (e) {
              failed(e)
            }
          }}
        />
        <Btn
          icon="save"
          title={t('匯出', 'Export')}
          onClick={() =>
            exportDialog({
              ds,
              name: tableOf(o.sql) ?? 'result',
              from: { type: 'result', id: o.set.id, ...(index ? { rows: index } : {}) }
            })
          }
        />
      </div>
    </div>
  )
}
function PlanView({ nodes }: { nodes: PlanNode[] }) {
  const flat = (n: PlanNode): PlanNode[] => [n, ...n.children.flatMap(flat)],
    all = nodes.flatMap(flat),
    by = all.some((n) => n.time) ? ('time' as const) : all.some((n) => n.cost) ? ('cost' as const) : undefined,
    [flame, setFlame] = useState(false),
    [sel, setSel] = useState<PlanNode>()
  // Some databases give each step only its own share, so a step is at least as wide as what is under it.
  const size = useMemo(() => {
      const m = new Map<PlanNode, number>(),
        f = (n: PlanNode): number => {
          const v = Math.max(
            by ? (n[by] ?? 0) : 0,
            n.children.reduce((s, c) => s + f(c), 0)
          )
          m.set(n, v)
          return v
        }
      nodes.forEach(f)
      return m
    }, [nodes]),
    top = nodes.reduce((s, n) => s + size.get(n)!, 0)
  const own = (n: PlanNode) => size.get(n)! - n.children.reduce((s, c) => s + size.get(c)!, 0),
    show = (v: number) => (by === 'time' ? `${v.toFixed(2)} ms` : String(Number(v.toPrecision(6))))
  const Bar = ({ n, of }: { n: PlanNode; of: number }) => (
    <div class="f" style={{ width: `${of ? (size.get(n)! / of) * 100 : 100}%` }}>
      <button
        type="button"
        class={sel === n ? 'on' : ''}
        title={`${n.label}\n${show(size.get(n)!)}`}
        style={{ background: `color-mix(in srgb, var(--bad) ${Math.round(top ? (own(n) / top) * 70 : 0)}%, var(--accent))` }}
        onClick={() => setSel(n)}
      >
        {n.label}
      </button>
      {n.children.length > 0 && (
        <div class="k">
          {n.children.map((c, i) => (
            <Bar key={i} n={c} of={size.get(n)!} />
          ))}
        </div>
      )}
    </div>
  )
  return (
    <div class="doc plan">
      {by && all.length > 1 && (
        <div class="chk" style={{ marginBottom: 6 }}>
          <Btn label={t('樹狀', 'Tree')} on={!flame} onClick={() => setFlame(false)} />
          <Btn label={t('火焰圖', 'Flame graph')} on={flame} onClick={() => setFlame(true)} />
          {flame && (
            <span class="dim">
              {by === 'time'
                ? t('寬度是花費時間，顏色越深代表自身花費越多', 'Width is time; a deeper colour means more of its own')
                : t('寬度是估計成本，顏色越深代表自身成本越高', 'Width is estimated cost; a deeper colour means more of its own')}
            </span>
          )}
        </div>
      )}
      {flame ? (
        <>
          <div class="flame">
            {nodes.map((n, i) => (
              <Bar key={i} n={n} of={top} />
            ))}
          </div>
          {sel && (
            <div class="note">
              <b>{sel.label}</b> · {show(size.get(sel)!)} · {t('自身', 'own')} {show(own(sel))}
              {sel.rows !== undefined && ` · ${nRows(sel.rows)}`}
              {sel.detail && <div class="dim">{sel.detail}</div>}
            </div>
          )}
        </>
      ) : (
        nodes.map((n, i) => <Plan key={i} n={n} max={Math.max(...nodes.map((x) => x.time ?? x.cost ?? 0))} />)
      )}
    </div>
  )
}
function Plan({ n, max }: { n: PlanNode; max: number }) {
  const v = n.time ?? n.cost,
    share = v !== undefined && max ? v / max : 0
  return (
    <div>
      <div class="pn" title={n.detail}>
        <span>
          <b style={{ fontWeight: 500, color: share > 0.6 && n.children.length === 0 ? 'var(--bad)' : undefined }}>{n.label}</b>
          {n.detail && <span class="dim"> · {n.detail.length > 260 ? n.detail.slice(0, 260) + '…' : n.detail}</span>}
        </span>
        <span class="cost">
          {[
            n.time !== undefined && `${n.time.toFixed(2)} ms`,
            n.rows !== undefined && `${nRows(n.rows)}`,
            n.cost !== undefined && `cost ${Number(n.cost.toPrecision(6))}`
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {n.children.length > 0 && (
        <div class="kids">
          {n.children.map((c, i) => (
            <Plan key={i} n={c} max={max} />
          ))}
        </div>
      )}
    </div>
  )
}
