import type { SQLNamespace } from '@codemirror/lang-sql'
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { format as formatSql } from 'sql-formatter'
import { DIALECTS } from '../shared/dialects.ts'
import { classify, codeOnly, findParams, splitStatements } from '../shared/split.ts'
import { aliasOf } from '../shared/lint.ts'
import type { Cell, DataSource, JobState, PlanNode, ResultSet, StatementResult, TableInfo } from '../shared/types.ts'
import { ApiError, call, copyText, follow, host } from './api.ts'
import { type EditorHandle, SqlEditor } from './editor.tsx'
import { Grid, type Range, summarize } from './grid.tsx'
import { nRows, t } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, confirmBox, drag, mod, openDialog, openMenu, promptBox } from './kit.tsx'
import {
  type Tab,
  connected,
  dirty,
  failed,
  headerSource,
  keep,
  narrow,
  openDdl,
  outside,
  patchTab,
  readOnlyDoc,
  resolveDs,
  saveSql,
  setDirty,
  sources,
  sqlFile,
  toast,
  useCell,
  mode
} from './store.ts'
import { chartDialog } from './chart.tsx'
import { FormatPick } from './formats.tsx'
import { geoDialog, isGeo } from './geo.tsx'
import { type Side, resultsDialog } from './results.tsx'
import { usagesDialog } from './tools.tsx'
import { exportDialog, exportSelection } from './transfer.tsx'
import { valueDialog } from './value.tsx'
import { Exit } from './route.tsx'

type ConsoleTab = Extract<Tab, { kind: 'console' }>
type Out =
  | {
      id: string
      type: 'result'
      title: string
      sql: string
      set: ResultSet
      ms: number
      /** Stays when the next statement runs. */ pin?: boolean
    }
  | { id: string; type: 'plan'; title: string; nodes: PlanNode[]; sql: string }
interface LogEntry {
  id: number
  at: Date
  r?: StatementResult
  note?: string
}
type Model = { ns: SQLNamespace; tables: TableInfo[] }
const models = new Map<string, { at: number; m: Model }>()

/** Tables and columns for completion, read once per schema. */
function useCompletion(
  ds: DataSource | undefined,
  catalog: string | undefined,
  schema: string | undefined,
  ready: boolean
): Model | undefined {
  const [ns, set] = useState<Model>()
  useEffect(() => {
    set(undefined)
    if (!ds || !ready || !DIALECTS[ds.kind].sql || (!schema && DIALECTS[ds.kind].schemas)) return
    const id = JSON.stringify([ds.id, catalog, schema]),
      have = models.get(id)
    if (have && Date.now() - have.at < 5 * 60_000) {
      set(have.m)
      return
    }
    let live = true
    call('tree.model', { ds: ds.id, ...(catalog ? { catalog } : {}), schema: schema ?? '' }).then(
      (m) => {
        const v = Object.fromEntries(m.map((x) => [x.name, x.columns.map((c) => ({ label: c.name, type: 'property', detail: c.type }))]))
        const n: Model = { ns: schema ? { [schema]: v } : v, tables: m }
        models.set(id, { at: Date.now(), m: n })
        if (live) set(n)
      },
      () => {}
    )
    return () => {
      live = false
    }
  }, [ds?.id, catalog, schema, ready])
  return ns
}

const LIMITS = [100, 500, 1000, 5000, 10000, 100000]
export function Console({ tab, kept }: { tab: ConsoleTab; kept: Record<string, any> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    d = ds && DIALECTS[ds.kind],
    editor = useRef<EditorHandle>(null),
    locked = useCell(readOnlyDoc),
    rev = useCell(outside)
  const [schemas, setSchemas] = useState<{ name: string; current: boolean }[]>([]),
    [catalogs, setCatalogs] = useState<{ name: string; current: boolean }[]>([])
  const [outs, setOuts] = useState<Out[]>(kept['outs'] ?? []),
    [active, setActive] = useState<string>(kept['active'] ?? 'log'),
    [log, setLog] = useState<LogEntry[]>(() => (kept['log'] ?? []).map((x: LogEntry) => ({ ...x, at: new Date(x.at) }))),
    [run, setRun] = useState<{ job?: string; text: string } | null>(null)
  const [tx, setTx] = useState<{ mode: 'auto' | 'manual'; isolation: string; open: boolean }>({
      mode: 'auto',
      isolation: '',
      open: dirty.has(tab.id)
    }),
    [limit, setLimit] = useState<number>(kept['limit'] ?? 500),
    [top, setTop] = useState(narrow.value ? 38 : 45)
  const box = useRef<HTMLDivElement>(null),
    counter = useRef<number>(kept['counter'] ?? 0),
    live = useRef<string[]>((kept['outs'] ?? []).flatMap((o: Out) => (o.type === 'result' ? [o.id] : [])))
  const schema = tab.schema ?? schemas.find((s) => s.current)?.name ?? d?.defaultSchema,
    ns = useCompletion(ds, tab.catalog, schema, schemas.length > 0)
  const at = ds ? { ds: ds.id, session: tab.id, ...(tab.catalog ? { catalog: tab.catalog } : {}) } : undefined
  const note = (text: string) => setLog((l) => [...l.slice(-400), { id: ++counter.current, at: new Date(), note: text }])

  useEffect(() => {
    let on = true
    setSchemas([])
    setCatalogs([])
    if (!ds) return
    call('tree.schemas', { ds: ds.id, ...(tab.catalog ? { catalog: tab.catalog } : {}) }).then(
      (l) => on && setSchemas(l),
      (e) => on && note(e.message)
    )
    if (d?.catalogs)
      call('tree.catalogs', { ds: ds.id }).then(
        (l) => on && setCatalogs(l),
        () => {}
      )
    call('session.state', at!).then(
      (s) => on && setTx((x) => ({ ...x, mode: s.mode, open: s.inTx })),
      () => {}
    )
    return () => {
      on = false
    }
  }, [ds?.id, ds?.databases?.join('\0'), tab.catalog])
  const pulse = useCell(connected),
    shared = !!ds?.session?.shared
  useEffect(() => {
    if (!shared || !at || run) return
    call('session.state', at).then(
      (s) => setTx((x) => (x.mode === s.mode && x.open === s.inTx ? x : { ...x, mode: s.mode, open: s.inTx })),
      () => {}
    )
  }, [shared, pulse, run])
  useEffect(() => {
    // A shared session goes on without this tab, and so does its transaction.
    setDirty(tab.id, tx.open && !shared ? t('有未提交的交易', 'has an open transaction') : undefined)
  }, [tx.open])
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
  const absorb = (seen: { n: number }, s: JobState, titles: string[], offsets: number[] | undefined, isLast: boolean) => {
    // The newest entry can still grow, so it waits until the next one starts.
    const ready = isLast ? s.statements.length : Math.max(0, s.statements.length - 1)
    for (; seen.n < ready; seen.n++) {
      const r = s.statements[seen.n]!,
        i = seen.n
      setLog((l) => [...l.slice(-400), { id: ++counter.current, at: new Date(), r }])
      if (r.result) {
        const o: Out = {
          id: r.result.id,
          type: 'result',
          title: titles[i] ?? tableOf(r.sql) ?? `${t('結果', 'Result')} ${++counter.current}`,
          sql: r.sql,
          set: r.result,
          ms: r.ms
        }
        live.current.push(r.result.id)
        setOuts((l) => {
          let title = o.title
          for (let n = 2; l.some((x) => x.title === title); n++) title = `${o.title} (${n})`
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
  const watch = async (job: string, seen: { n: number }, offsets?: number[]) => {
    keep(tab.id, 'job', { job, n: seen.n })
    const s = await follow(job, (x) => {
      setRun({ job, text: x.total > 1 ? `${x.current + 1} / ${x.total}` : t('執行中', 'Running') })
      absorb(seen, x, [], offsets, x.done)
      keep(tab.id, 'job', x.done ? null : { job, n: seen.n })
    })
    if (s.error) {
      note(s.error)
      setActive('log')
    }
    setTx((x) => ({ ...x, open: !!s.inTransaction }))
  }
  // What was running when the page was closed ran on.
  useEffect(() => {
    const j = kept['job'] as { job: string; n: number } | null | undefined
    if (!j) return
    setRun({ job: j.job, text: '' })
    watch(j.job, { n: j.n })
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
          title: t(`在 ${ds.name} 執行？`, `Run on ${ds.name}?`),
          text: [...new Set(risky.map(([, x]) => why[x!]))].join(t('；', '; ')),
          sql: risky.map(([s]) => s.text).join(';\n'),
          ok: t('執行', 'Run'),
          danger,
          enter: !danger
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
    setRun({ text: t('連線中', 'Connecting') })
    const seen = { n: 0 }
    try {
      const job = await call('exec.start', {
        ...at,
        ...(schema && (tab.schema || d?.defaultSchema !== schema) ? { schema } : {}),
        statements,
        maxRows: limit,
        keepGoing
      })
      setRun({ job, text: '' })
      await watch(job, seen, list.some((y) => y.repeat) ? undefined : list.map((y) => base + y.start))
      if (list.some((x) => /^\s*(create|alter|drop|rename)\b/i.test(x.text))) models.clear()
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
    setRun({ text: 'EXPLAIN' })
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
      toast(t(`找不到「${parts.join('.')}」的定義`, `No definition found for ${parts.join('.')}`), 'warn')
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
  const finish = async (how: 'commit' | 'rollback') => {
    if (!at) return
    try {
      await call('tx.finish', { ...at, how })
      note(how === 'commit' ? t('已提交', 'Committed') : t('已回復', 'Rolled back'))
    } catch (e) {
      note((e as Error).message)
      setActive('log')
    }
    setTx((x) => ({ ...x, open: false }))
  }
  const pickSource = async (id: string) => {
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
  const shut = (o: Out) => {
    live.current = live.current.filter((id) => id !== o.id)
    if (o.type === 'result') void call('result.drop', { ids: [o.id] }).catch(() => {})
    setOuts((l) => l.filter((x) => x !== o))
    setActive('log')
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
  const visible = schemas.filter((s) => !d?.systemSchemas?.test(s.name) || s.name === schema)
  return (
    <div class="col" ref={box}>
      <div class="bar">
        {run ? (
          <Btn
            icon="stop"
            kind="warn"
            label={t('停止', 'Stop')}
            title={t('停止', 'Stop')}
            onClick={() => run.job && call('job.cancel', { id: run.job }).catch(failed)}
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
                  disabled={!tx.open || !!run}
                  onClick={() => finish('commit')}
                />
                <Btn icon="undo" label={t('回復', 'Roll back')} disabled={!tx.open || !!run} onClick={() => finish('rollback')} />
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
              {n.toLocaleString()} {t('列', 'rows')}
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
          {...(ns ? { schema: ns.ns, model: ns.tables } : {})}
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
          <button
            type="button"
            role="tab"
            aria-selected={active === o.id}
            key={o.id}
            class={active === o.id ? 'on' : ''}
            title={o.sql}
            onClick={() => setActive(o.id)}
            onContextMenu={(e) => {
              setActive(o.id)
              openMenu(e, outMenu(o))
            }}
          >
            <Icon n={o.type === 'plan' ? 'plan' : 'table'} />
            {o.title}
            {o.type === 'result' && o.pin && <span class="chip">{t('固定', 'pinned')}</span>}
          </button>
        ))}
        {run && (
          <span class="chk dim" style={{ padding: '0 10px' }}>
            <Spin />
            {run.text}
          </span>
        )}
      </div>
      {cur?.type === 'result' && ds ? (
        <ResultView key={cur.id} o={cur} ds={ds} />
      ) : cur?.type === 'plan' ? (
        <PlanView key={cur.id} nodes={cur.nodes} />
      ) : (
        <Log entries={log} onClear={() => setLog([])} />
      )}
      {sqlFile.value && !ds && (
        <div class="status">
          {named
            ? t(`找不到名為「${named}」的資料來源`, `No data source is named “${named}”`)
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
  const values = await openDialog<Record<string, string>>((close) => {
    const v: Record<string, string> = Object.fromEntries(names.map((n) => [n, remembered.get(n) ?? '']))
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
            <>
              <label>{n}</label>
              <input
                class="in mono"
                defaultValue={v[n]}
                onInput={(e) => {
                  v[n] = e.currentTarget.value
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.isComposing) ok()
                }}
              />
            </>
          ))}
        </div>
      </Dlg>
    )
  })
  if (!values) return undefined
  return plain.map((s, i) => {
    let text = s.text
    for (const p of [...found[i]!].reverse()) text = text.slice(0, p.start) + (values[p.name] || 'NULL') + text.slice(p.end)
    return { ...s, text }
  })
}
const remembered = new Map<string, string>()

function Log({ entries, onClear }: { entries: LogEntry[]; onClear: () => void }) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [entries.length])
  if (!entries.length)
    return (
      <div class="empty">
        <p>
          {t(
            `${mod}Enter 執行游標所在的敘述，選取範圍則只執行選取部分。`,
            `${mod}Enter runs the statement at the cursor, or just the selection.`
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
          <span class="dim">{x.at.toLocaleTimeString()} </span>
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
  `${r.result ? t(`${r.result.rowCount} 列${r.result.truncated ? '（已達上限）' : ''}`, `${nRows(r.result.rowCount)}${r.result.truncated ? ' (limit reached)' : ''}`) : r.affected !== undefined ? t(`影響 ${r.affected} 列`, `${nRows(r.affected)} affected`) : t('完成', 'Done')} · ${r.ms} ms`

function ResultView({ o, ds }: { o: Extract<Out, { type: 'result' }>; ds: DataSource }) {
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
  const row = useCallback((r: number) => rows.current.get(index?.[r] ?? r), [index])
  const full = async (r: number, c: number): Promise<Cell> =>
    cut.current.has(`${at(r)},${c}`) ? call('result.cell', { id: o.set.id, row: at(r), col: c }) : (row(r)?.[c] ?? null)
  const open = async (r: number, c: number) => {
    try {
      await valueDialog(o.set.columns[c]!, await full(r, c), false)
    } catch (e) {
      failed(e)
    }
  }
  return (
    <>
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
        taken={taken}
        sql={{ kind: ds.kind, ref: { name: tableOf(o.sql) ?? 'result', kind: 'table' }, key: [] }}
        menu={(s) => [
          { label: t('檢視完整內容', 'View value'), icon: 'view', key: 'Enter', run: () => open(s.r, s.c) },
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
      <div class="status">
        <span>
          {nRows(o.set.rowCount)}
          {o.set.truncated && <b class="warn-t"> · {t('已達列數上限', 'row limit reached')}</b>} · {o.ms} ms
        </span>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{summarize({ row, columns: o.set.columns }, sel)}</span>
        <input
          class="in"
          style={{ height: 20, width: 110 }}
          placeholder={t('尋找', 'Find')}
          aria-label={t('尋找', 'Find')}
          value={find}
          onInput={(e) => setFind(e.currentTarget.value)}
        />
        <FormatPick canUpdate={false} onExport={sel ? () => exportSelection(ds, tableOf(o.sql) ?? 'result', taken) : undefined} />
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
    </>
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
