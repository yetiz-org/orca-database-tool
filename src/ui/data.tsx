import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { DIALECTS, literal, numbered, prettyId } from '../shared/dialects.ts'
import type { Cell, Column, PageResult, RowChange, TableInfo } from '../shared/types.ts'
import { type ApiError, call, copyText, uuid } from './api.ts'
import { FormatPick } from './formats.tsx'
import { geoDialog, isGeo } from './geo.tsx'
import { FindBox, Grid, type GridHandle, type Range, summarize } from './grid.tsx'
import { t } from './i18n.ts'
import { Btn, Elapsed, Icon, type MenuItem, Spin, confirmBox, mac, mod, openMenu, promptBox } from './kit.tsx'
import {
  type Tab,
  failed,
  keep,
  openConsole,
  openData,
  opened,
  patchTab,
  resolveDs,
  setDirty,
  sources,
  toast,
  useCell,
  useReader
} from './store.ts'
import { exportDialog, exportSelection, importDialog } from './transfer.tsx'
import { valueDialog } from './value.tsx'

type DataTab = Extract<Tab, { kind: 'data' }>
type Val = Cell | { default: true }
interface Edits {
  changed: Map<number, Record<string, Val>>
  deleted: Set<number>
  added: Record<string, Val>[]
}
const none = (): Edits => ({ changed: new Map(), deleted: new Set(), added: [] })
const freeze = (e: Edits) => ({ changed: [...e.changed], deleted: [...e.deleted], added: e.added })
const thaw = (x: ReturnType<typeof freeze>): Edits => ({ changed: new Map(x.changed), deleted: new Set(x.deleted), added: x.added })
const count = (e: Edits) => e.added.length + e.deleted.size + [...e.changed.keys()].filter((r) => !e.deleted.has(r)).length
const REASON: Record<string, () => string> = {
  view: () => t('檢視表不能直接編輯', 'Views cannot be edited here'),
  'read-only': () => t('這個資料來源是唯讀的', 'This data source is read-only'),
  clickhouse: () => t('ClickHouse 的主鍵不唯一，只能新增資料列', 'ClickHouse keys are not unique, so rows can only be added'),
  'no-key': () => t('沒有主鍵或唯一索引，只能新增資料列', 'No primary key or unique index, so rows can only be added'),
  redis: () => t('請用主控台修改 Redis 資料', 'Use the console to change Redis data')
}

export function Data({ tab, kept }: { tab: DataTab; kept: Record<string, any> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    [page, setPage] = useState<PageResult | undefined>(kept['edits'] ? kept['page'] : undefined),
    [offset, setOffset] = useState<number>(kept['at']?.offset ?? 0),
    [limit, setLimit] = useState<number>(kept['at']?.limit ?? 1000),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [total, setTotal] = useState<number | null>(),
    /** The rows shown, if any, are not what was asked for last. */
    [halted, setHalted] = useState(false),
    /** What the database works on for this tab: its rows, or their number. */
    [reads, setReads] = useState<string[]>([]),
    reading = useRef<string[]>([])
  const [where, setWhere] = useState(tab.where ?? ''),
    [order, setOrder] = useState(tab.orderBy ?? ''),
    [edits, setEdits] = useState<Edits>(() => (kept['edits'] ? thaw(kept['edits']) : none())),
    [sel, setSel] = useState<Range | null>(null),
    [hidden, setHidden] = useState(new Set<string>()),
    [find, setFind] = useState(''),
    [flip, setFlip] = useState(false),
    taken: NonNullable<Parameters<typeof Grid>[0]['taken']> = useRef(undefined),
    undo = useRef<Edits[]>([]),
    run = useRef(0)
  /** As of now, for work that ends after the render it began in. */
  const live = useRef({ edits, sel, page, reading: 0, sending: false })
  Object.assign(live.current, { edits, sel, page })
  const n = count(edits),
    waits = useRef(!!kept['edits'])
  useEffect(() => {
    setDirty(tab.id, n ? t(`有 ${n} 個未送出的變更`, `has ${n} unsaved change(s)`) : undefined)
  }, [n])
  // The page goes along: edits name a row by its place in it.
  useEffect(() => {
    if (n) keep(tab.id, 'page', page)
  }, [!!n, page])
  useEffect(() => {
    // None left is news too, when there were some.
    if (n || waits.current) keep(tab.id, 'edits', n ? freeze(edits) : null)
    waits.current = n > 0
  }, [edits])

  /** The query ends in the database too, and not only here. */
  const stop = async () => {
      // It would only run again in a moment.
      setEvery(0)
      const runs = reading.current,
        done = await Promise.all(runs.map((run) => call('data.stop', { run })))
      if (done.every(Boolean)) return
      const sure = await confirmBox({
        title: t('停止查詢？', 'Stop the query?'),
        text: t(
          '這個連線有未提交的交易，和這個查詢在同一個工作階段。停止可能會讓交易的變更全部失效。',
          'This connection has an open transaction in the same session as this query. Stopping may lose all of its changes.'
        ),
        ok: t('仍要停止', 'Stop anyway'),
        danger: true
      })
      if (sure) await Promise.all(runs.map((run) => call('data.stop', { run, force: true })))
    },
    /** Nobody waits for these any more. */
    leaveOff = (runs: string[]) => {
      for (const run of runs) void call('data.stop', { run }).catch(() => {})
    }
  useEffect(() => () => leaveOff(reading.current), [])
  const read = async <T,>(f: (run: string) => Promise<T>): Promise<T> => {
    const run = uuid(),
      mark = (l: string[]) => setReads((reading.current = l))
    mark([...reading.current, run])
    try {
      return await f(run)
    } catch (e) {
      // After waiting too long nobody asks for the answer any more.
      leaveOff([run])
      throw e
    } finally {
      mark(reading.current.filter((x) => x !== run))
    }
  }
  const last = useRef(''),
    starts = useRef<number[]>(kept['at']?.starts ?? [])
  const load = async (o: { offset?: number; limit?: number; where?: string; orderBy?: string; fresh?: boolean; quiet?: boolean } = {}) => {
    if (!ds) return
    const q = {
        offset: o.offset ?? offset,
        limit: o.limit ?? limit,
        where: o.where ?? tab.where ?? '',
        orderBy: o.orderBy ?? tab.orderBy ?? ''
      },
      mine = ++run.current,
      before = live.current.edits
    setBusy(true)
    setError('')
    setHalted(false)
    // This one would have to wait for the end of the one before, which nobody wants any more.
    if (reading.current.includes(last.current)) leaveOff([last.current])
    try {
      const p = await read((run) => {
        last.current = run
        return call('data.page', {
          ds: ds.id,
          ref: tab.ref,
          offset: q.offset,
          limit: q.limit,
          run,
          ...(q.where ? { where: q.where } : {}),
          ...(q.orderBy ? { orderBy: q.orderBy } : {}),
          ...(o.fresh ? { fresh: true } : {})
        })
      })
      if (mine !== run.current) return
      // Edits, menus and the cell editor name a row by its place, and the new page may have another row there.
      const touching = () => live.current.reading > 0 || !!document.querySelector('.over, .menu') || !!pane.current?.querySelector('.ed')
      if (live.current.page) {
        while (touching()) {
          if (o.quiet) return
          await new Promise((r) => setTimeout(r, 150))
          if (mine !== run.current) return
        }
        if (live.current.edits !== before) {
          if (!o.quiet)
            toast(t('載入時有新的編輯，所以保留目前的頁面', 'Kept this page, as it was edited while the other one loaded'), 'warn')
          return
        }
      }
      // Same columns keep their widths; the cursor stays too while it is on the same rows.
      setPage((old) => {
        const s = live.current.sel,
          id = (x: PageResult, r: number) =>
            JSON.stringify(x.key.length ? x.key.map((k) => x.rows[r]?.[x.columns.findIndex((c) => c.name === k)]) : x.rows[r]),
          stays = !old || !s || Array.from({ length: s.r1 - s.r0 + 1 }, (_, i) => s.r0 + i).every((r) => id(old, r) === id(p, r))
        return old && JSON.stringify(old.columns) === JSON.stringify(p.columns)
          ? { ...p, columns: stays ? old.columns : [...old.columns] }
          : p
      })
      // A page of wide rows has fewer than its limit, so where those before it begin is not to be reckoned.
      starts.current = [...starts.current, offset].filter((x, i, l) => x < q.offset && l.indexOf(x) === i)
      setOffset(q.offset)
      setLimit(q.limit)
      keep(tab.id, 'at', { offset: q.offset, limit: q.limit, starts: starts.current })
      setEdits(none())
      undo.current = []
      if (q.where !== (tab.where ?? '') || q.orderBy !== (tab.orderBy ?? ''))
        patchTab(tab.id, { where: q.where, orderBy: q.orderBy } as Partial<Tab>)
    } catch (e) {
      if (mine !== run.current) return
      if ((e as ApiError).code === 'STOPPED') setHalted(true)
      else setError((e as Error).message)
    } finally {
      if (mine === run.current) setBusy(false)
    }
  }
  // A filter is SQL. One that came with a file runs only when asked to, as opening a repository must not query a database its own way.
  const first = useRef(true)
  const [held, setHeld] = useState(!opened.has(tab.id) && !!(tab.where || tab.orderBy))
  useEffect(() => {
    if (!held && !(first.current && kept['edits'])) void load()
    first.current = false
  }, [ds?.id, held])
  /** Leaving a page drops its edits, so that is asked first. */
  const go = async (o: Parameters<typeof load>[0]) => {
    if (held) {
      if (o?.where === undefined) return
      opened.add(tab.id)
      patchTab(tab.id, { where: o.where, orderBy: o.orderBy ?? '' } as Partial<Tab>)
      setHeld(false)
      return
    }
    if (
      n &&
      !(await confirmBox({
        title: t('捨棄未送出的變更？', 'Discard unsaved changes?'),
        text: t(`有 ${n} 個變更尚未送出。`, `${n} change(s) were not submitted.`),
        ok: t('捨棄', 'Discard'),
        danger: true
      }))
    )
      return
    if (o?.where !== undefined || o?.orderBy !== undefined || o?.fresh) setTotal(undefined)
    await load(o)
  }
  useReader(tab.id, () => go({ fresh: true }))
  const onEnter = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.isComposing) return
    e.stopPropagation()
    void go({ where, orderBy: order, offset: 0 })
  }
  // Skips a beat while there are edits, a hidden tab or a running load.
  const [every, setEvery] = useState(0),
    pane = useRef<HTMLDivElement>(null),
    again = useRef(() => {})
  again.current = () => {
    if (
      !n &&
      !busy &&
      !held &&
      pane.current?.offsetParent &&
      !document.hidden &&
      !document.querySelector('.over, .menu') &&
      !pane.current.querySelector('.ed')
    )
      void load({ quiet: true })
  }
  useEffect(() => {
    if (!every) return
    const id = setInterval(() => again.current(), every * 1000)
    return () => clearInterval(id)
  }, [every])
  const cols = page?.columns ?? [],
    base = page?.rows.length ?? 0,
    rows = base + edits.added.length
  const auto = useMemo(() => new Set(page?.table?.columns.filter((c) => c.generated).map((c) => c.name)), [page?.table])
  const cell = (v: Val | undefined, old: Cell): Cell => (v === undefined ? old : v !== null && typeof v === 'object' ? 'DEFAULT' : v)
  const row = useCallback(
    (r: number): Cell[] | undefined => {
      if (!page) return undefined
      if (r >= base) {
        const a = edits.added[r - base]
        return a && page.columns.map((c) => cell(a[c.name], a[c.name] === undefined ? '' : null))
      }
      const raw = page.rows[r],
        ch = edits.changed.get(r)
      return raw && ch ? raw.map((v, i) => cell(ch[page.columns[i]!.name], v)) : raw
    },
    [page, edits]
  )
  const grid = useRef<GridHandle>(null),
    seek = useRef<HTMLInputElement>(null),
    hits = useMemo(() => {
      const want = find.toLowerCase(),
        list: { r: number; c: number }[] = []
      if (want && !flip)
        for (let r = 0; r < rows; r++)
          for (const [c, v] of (row(r) ?? []).entries())
            if (v !== null && !hidden.has(cols[c]!.name) && String(v).toLowerCase().includes(want)) list.push({ r, c })
      const long = page?.cut?.length
      return {
        list,
        ...(long
          ? {
              but: t(
                `有 ${long.toLocaleString()} 個很長的值只載入了開頭，後面的部分沒有找`,
                `${long.toLocaleString()} long value(s) are loaded with their beginning only; the rest was not looked through`
              )
            }
          : {})
      }
    }, [find, row, rows, hidden, flip])
  const cut = useMemo(() => new Set(page?.cut), [page])
  const canInsert = !!ds && !ds.readOnly && page?.readOnlyReason !== 'view' && page?.readOnlyReason !== 'redis',
    canEdit = canInsert && !!page?.key.length
  const change = (f: (e: Edits) => void) => {
    if (live.current.sending) return
    undo.current.push(edits)
    if (undo.current.length > 200) undo.current.shift()
    const e: Edits = {
      changed: new Map([...edits.changed].map(([k, v]) => [k, { ...v }])),
      deleted: new Set(edits.deleted),
      added: edits.added.map((a) => ({ ...a }))
    }
    f(e)
    live.current.edits = e
    setEdits(e)
  }
  const put = (e: Edits, r: number, c: Column, v: Val) => {
    if (r >= base) {
      e.added[r - base]![c.name] = v
      return
    }
    const i = cols.indexOf(c),
      same =
        v === page!.rows[r]![i] ||
        (v !== null &&
          typeof v !== 'object' &&
          page!.rows[r]![i] !== null &&
          String(v) === String(page!.rows[r]![i]) &&
          !cut.has(`${r},${i}`)),
      now = e.changed.get(r) ?? {}
    if (same) delete now[c.name]
    else now[c.name] = v
    if (Object.keys(now).length) e.changed.set(r, now)
    else e.changed.delete(r)
  }
  const editable = (r: number, c: number) =>
    !!cols[c] && !auto.has(cols[c]!.name) && cols[c]!.name !== 'rowid' && !edits.deleted.has(r) && (r >= base ? canInsert : canEdit)
  const keyOf = (r: number) => Object.fromEntries(page!.key.map((k) => [k, page!.rows[r]![cols.findIndex((c) => c.name === k)]!]))
  const full = async (r: number, c: number): Promise<Cell> => {
    const now = row(r)?.[c] ?? null
    if (r >= base || !cut.has(`${r},${c}`) || edits.changed.get(r)?.[cols[c]!.name] !== undefined) return now
    if (!page!.key.length)
      throw new Error(
        t('內容過長且沒有主鍵，請在主控台查詢完整內容', 'This value is too long and the table has no key; query it in a console')
      )
    // The page stays until the editor or the dialog this is for has opened.
    live.current.reading++
    try {
      return await call('data.cell', { ds: ds!.id, ref: tab.ref, key: keyOf(r), column: cols[c]!.name, type: cols[c]!.type })
    } finally {
      setTimeout(() => {
        live.current.reading--
      }, 100)
    }
  }
  const changes = (edits: Edits): RowChange[] => [
    ...[...edits.deleted].map((r): RowChange => ({ type: 'delete', key: keyOf(r) })),
    ...[...edits.changed]
      .filter(([r]) => !edits.deleted.has(r))
      .map(([r, values]): RowChange => ({ type: 'update', key: keyOf(r), values })),
    ...edits.added.map((values): RowChange => ({ type: 'insert', values }))
  ]
  const submit = async () => {
    // As of now: the cell being typed in was finished by the same key.
    const { edits, page } = live.current,
      n = count(edits)
    if (!ds || !n || !page || live.current.sending) return
    const p = { ds: ds.id, ref: tab.ref, changes: changes(edits), types: Object.fromEntries(cols.map((c) => [c.name, c.type])) }
    // From here on, so that a second press sends nothing twice and nothing is typed that would not go along.
    live.current.sending = true
    try {
      const sql = await call('data.changes', { ...p, dryRun: true }),
        of = (type: RowChange['type']) => p.changes.filter((c) => c.type === type).length
      if (
        !(await confirmBox({
          title: t(`送出 ${n} 個變更到 ${tab.ref.name}？`, `Submit ${n} change(s) to ${tab.ref.name}?`),
          text: [
            of('insert') && t(`新增 ${of('insert')} 列`, `${of('insert')} row(s) added`),
            of('update') && t(`修改 ${of('update')} 列`, `${of('update')} changed`),
            of('delete') && t(`刪除 ${of('delete')} 列`, `${of('delete')} deleted`)
          ]
            .filter(Boolean)
            .join(t('、', ', ')),
          sql: sql.join(';\n'),
          ok: t('送出', 'Submit'),
          danger: edits.deleted.size > 0,
          enter: !edits.deleted.size
        }))
      ) {
        live.current.sending = false
        return
      }
      setBusy(true)
      await call('data.changes', p)
      // They are saved, whatever becomes of the next page, and are seen until it is there.
      setPage({
        ...page,
        rows: page.rows.map((r, y) => {
          const ch = edits.changed.get(y)
          return ch ? r.map((v, x) => cell(ch[page.columns[x]!.name], v)) : r
        })
      })
      live.current.edits = none()
      setEdits(live.current.edits)
      undo.current = []
      live.current.sending = false
      const open =
        ds.session?.shared &&
        (
          await call('session.state', { ds: ds.id, ...(tab.ref.catalog ? { catalog: tab.ref.catalog } : {}), session: tab.id }).catch(
            () => null
          )
        )?.inTx
      toast(
        open
          ? t(`${n} 個變更已寫入目前的交易，在主控台提交後才生效`, `${n} change(s) are in the open transaction; commit it in a console`)
          : t(`已送出 ${n} 個變更`, `Submitted ${n} change(s)`)
      )
      setTotal(undefined)
      await load()
    } catch (e) {
      live.current.sending = false
      setBusy(false)
      failed(e)
    }
  }
  const sorts = useMemo(
    () =>
      ds?.kind === 'mongodb'
        ? [...order.matchAll(/["']?([\w.$]+)["']?\s*:\s*(-?1)/g)].map((m) => ({ column: m[1]!, desc: m[2] === '-1' }))
        : cols
            .map((c) => {
              const q = prettyId(ds?.kind ?? 'postgres', c.name),
                part = order
                  .split(',')
                  .map((x) => x.trim())
                  .findIndex((x) => x === q || x === `${q} DESC`)
              return part < 0 ? undefined : { column: c.name, desc: / DESC$/.test(order.split(',')[part]!.trim()), part }
            })
            .filter((x): x is { column: string; desc: boolean; part: number } => !!x)
            .sort((a, b) => a.part - b.part),
    [order, cols]
  )
  const sort = (column: string, add: boolean) => {
    if (!ds || ds.kind === 'redis') return
    const old = sorts.find((s) => s.column === column),
      rest = add ? sorts.filter((s) => s.column !== column) : [],
      next = !old ? [...rest, { column, desc: false }] : old.desc ? rest : [...rest, { column, desc: true }]
    const text =
      ds.kind === 'mongodb'
        ? next.length
          ? `{ ${next.map((s) => `${JSON.stringify(s.column)}: ${s.desc ? -1 : 1}`).join(', ')} }`
          : ''
        : next.map((s) => `${ds.kind === 'couchbase' ? 'd.' : ''}${prettyId(ds.kind, s.column)}${s.desc ? ' DESC' : ''}`).join(', ')
    setOrder(text)
    void go({ orderBy: text, offset: 0 })
  }
  const addRow = (from?: number) =>
    change((e) => {
      const a: Record<string, Val> = {}
      if (from !== undefined)
        row(from)?.forEach((v, i) => {
          const c = cols[i]!
          if (!auto.has(c.name) && !page!.key.includes(c.name) && c.name !== 'rowid') a[c.name] = v
        })
      e.added.push(a)
    })
  const del = (s: Range) =>
    change((e) => {
      const gone: number[] = []
      for (let r = s.r0; r <= s.r1; r++)
        if (r >= base) gone.push(r - base)
        else if (canEdit) {
          if (e.deleted.has(r)) e.deleted.delete(r)
          else e.deleted.add(r)
        }
      e.added = e.added.filter((_, i) => !gone.includes(i))
    })
  const filterBy = (c: number, v: Cell, op: '=' | '<>') => {
    const col = cols[c]!,
      q = `${ds!.kind === 'couchbase' ? 'd.' : ''}${prettyId(ds!.kind, col.name)}`
    const cond =
      ds!.kind === 'mongodb'
        ? `{ ${JSON.stringify(col.name)}: ${op === '=' ? '' : '{ $ne: '}${v === null ? 'null' : col.type === 'objectId' ? `ObjectId("${v}")` : col.type === 'date' ? `ISODate("${v}")` : JSON.stringify(v)}${op === '=' ? '' : ' }'} }`
        : v === null
          ? `${q} IS ${op === '=' ? '' : 'NOT '}NULL`
          : `${q} ${op} ${literal(ds!.kind, v, col.type, col.kind)}`
    const text = where.trim() && ds!.kind !== 'mongodb' ? `(${where.trim()}) AND ${cond}` : cond
    setWhere(text)
    void go({ where: text, offset: 0 })
  }
  const menu = (s: Range): MenuItem[] => {
    const c = cols[s.c],
      v = row(s.r)?.[s.c] ?? null,
      table = page?.table,
      fk = table?.foreignKeys.filter((f) => f.columns.includes(c?.name ?? '')) ?? [],
      canCell = c && editable(s.r, s.c)
    const setAll = (x: Val) =>
      change((e) => {
        for (let r = s.r0; r <= s.r1; r++) for (let i = s.c0; i <= s.c1; i++) if (editable(r, i)) put(e, r, cols[i]!, x)
      })
    return [
      {
        label: canCell ? t('在編輯器中開啟值', 'Open in value editor') : t('檢視完整內容', 'View value'),
        icon: 'view',
        run: async () => {
          const r = await valueDialog(c!, await full(s.r, s.c), !!canCell)
          if (r) change((e) => put(e, s.r, c!, r.value))
        }
      },
      ...(c && isGeo(v)
        ? [
            {
              label: t('在圖上檢視這一欄', 'Draw this column'),
              icon: 'graph',
              run: () =>
                geoDialog(
                  c.name,
                  Array.from({ length: base }, (_, r) => ({
                    label: page!.key.length ? Object.values(keyOf(r)).join(', ') : String(offset + r + 1),
                    value: page!.rows[r]![s.c]!
                  }))
                )
            }
          ]
        : []),
      { label: t('設為 NULL', 'Set NULL'), key: 'Del', disabled: !canCell, run: () => setAll(null) },
      ...(s.r >= base ? [{ label: t('設為 DEFAULT', 'Set DEFAULT'), run: () => setAll({ default: true }) }] : []),
      { label: t('產生 UUID', 'Generate UUID'), disabled: !canCell, run: () => setAll(uuid()) },
      null,
      { label: t('複製這一列為新列', 'Clone row'), icon: 'plus', disabled: !canInsert, run: () => addRow(s.r) },
      {
        label: s.r0 === s.r1 ? t('刪除／還原這一列', 'Delete / restore row') : t('刪除／還原這些列', 'Delete / restore rows'),
        icon: 'trash',
        disabled: !(canEdit || s.r >= base),
        run: () => del(s)
      },
      null,
      ...(DIALECTS[ds!.kind].sql || ds!.kind === 'mongodb'
        ? [
            { label: t('只看相同的值', 'Filter by this value'), icon: 'filter', run: () => filterBy(s.c, v, '=') },
            { label: t('排除這個值', 'Exclude this value'), run: () => filterBy(s.c, v, '<>') }
          ]
        : []),
      ...fk.map((f) => ({
        label: `${t('前往', 'Go to')} ${f.refTable}`,
        icon: 'fk',
        disabled: f.columns.some((x) => row(s.r)![cols.findIndex((y) => y.name === x)] === null),
        run: () => {
          const vals = f.columns.map((x) => cols.findIndex((y) => y.name === x))
          openData(
            ds!,
            {
              ...(tab.ref.catalog ? { catalog: tab.ref.catalog } : {}),
              ...(f.refSchema || tab.ref.schema ? { schema: f.refSchema || tab.ref.schema! } : {}),
              name: f.refTable,
              kind: 'table'
            },
            {
              where: f.refColumns
                .map(
                  (x, i) =>
                    `${prettyId(ds!.kind, x)} = ${literal(ds!.kind, row(s.r)![vals[i]!]!, cols[vals[i]!]!.type, cols[vals[i]!]!.kind)}`
                )
                .join(' AND ')
            }
          )
        }
      })),
      ...(table?.primaryKey && DIALECTS[ds!.kind].foreignKeys && s.r < base
        ? [{ label: t('引用這一列的資料…', 'Rows that refer to this one…'), icon: 'fk', run: () => related(s.r, table) }]
        : []),
      null,
      ...(c ? [{ label: t(`隱藏欄位 ${c.name}`, `Hide column ${c.name}`), run: () => setHidden(new Set([...hidden, c.name])) }] : [])
    ]
  }
  const related = async (r: number, me: TableInfo) => {
    const model = await call('tree.model', {
      ds: ds!.id,
      ...(tab.ref.catalog ? { catalog: tab.ref.catalog } : {}),
      schema: tab.ref.schema ?? ''
    })
    const refs = model.flatMap((x) =>
      x.foreignKeys.filter((f) => f.refTable === me.name && (!f.refSchema || f.refSchema === me.schema)).map((f) => ({ x, f }))
    )
    if (!refs.length) {
      toast(t('沒有資料表引用這張表', 'No table refers to this one'))
      return
    }
    openMenu(
      { clientX: innerWidth / 3, clientY: innerHeight / 3, preventDefault() {} },
      refs.map(({ x, f }) => ({
        label: `${x.name} (${f.columns.join(', ')})`,
        icon: 'table',
        run: () =>
          openData(
            ds!,
            { ...tab.ref, name: x.name, kind: 'table' },
            {
              where: f.columns
                .map((k, i) => {
                  const j = cols.findIndex((y) => y.name === f.refColumns[i])
                  return `${prettyId(ds!.kind, k)} = ${literal(ds!.kind, page!.rows[r]![j]!, cols[j]!.type, cols[j]!.kind)}`
                })
                .join(' AND ')
            }
          )
      }))
    )
  }
  const paste = (s: Range, data: string[][]) =>
    change((e) => {
      const show = cols.map((_, i) => i).filter((i) => !hidden.has(cols[i]!.name)),
        c0 = show.indexOf(s.c0)
      const fill = data.length === 1 && data[0]!.length === 1
      if (fill) {
        for (let r = s.r0; r <= s.r1; r++) for (let i = s.c0; i <= s.c1; i++) if (editable(r, i)) put(e, r, cols[i]!, data[0]![0]!)
        return
      }
      data.forEach((line, dr) => {
        const r = s.r0 + dr
        if (r >= base + e.added.length) {
          if (!canInsert) return
          e.added.push({})
        }
        line.forEach((x, dc) => {
          const i = show[c0 + dc]
          if (i !== undefined && (r >= base ? canInsert && !auto.has(cols[i]!.name) : editable(r, i)))
            put(e, r, cols[i]!, x === 'NULL' ? null : x)
        })
      })
    })
  const onKey = (e: KeyboardEvent) => {
    const m = mac ? e.metaKey : e.ctrlKey,
      k = e.key.toLowerCase(),
      typing = (e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA'
    if (m && k === 'enter') void submit()
    else if (m && k === 'z' && !typing) {
      const u = undo.current.pop()
      if (u) setEdits(u)
    } else if (m && k === 'r' && !typing) void go({ fresh: true })
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const bring = async () => {
    if (!(await importDialog({ ds: ds!, ref: tab.ref, schema: tab.ref.schema ?? '' }))) return
    setTotal(undefined)
    await load()
  }
  const countAll = () =>
    read((run) => call('data.count', { ds: ds!.id, ref: tab.ref, run, ...(tab.where ? { where: tab.where } : {}) })).then(
      setTotal,
      (e) => {
        if (e.code !== 'STOPPED') throw e
      }
    )
  const size = async () => {
    const v = Number(await promptBox({ title: t('每頁列數', 'Rows per page'), label: '1–5000', value: String(limit), ok: 'OK' }))
    if (v >= 1 && v <= 5000) await go({ limit: Math.floor(v), offset: 0 })
  }
  if (!ds)
    return (
      <div class="empty">
        <h3>{t('找不到資料來源', 'Data source not found')}</h3>
        <p>{tab.dsName}</p>
      </div>
    )
  const mongo = ds.kind === 'mongodb',
    filterable = ds.kind !== 'redis'
  // Transposed: each field becomes a row, each record a column.
  const shown = cols.filter((c) => !hidden.has(c.name)),
    flipCols: Column[] = [
      { name: t('欄位', 'Field'), type: '', kind: 'text' },
      ...Array.from({ length: Math.min(rows, 100) }, (_, i) => ({ name: String(offset + i + 1), type: '', kind: 'text' as const }))
    ]
  return (
    <div class="col" ref={pane} onKeyDown={onKey}>
      <div class="bar">
        <Btn icon="refresh" title={`${t('重新整理', 'Refresh')} (${mod}R)`} onClick={() => go({ fresh: true })} disabled={busy || held} />
        <Btn
          icon="stop"
          kind={reads.length ? 'warn' : ''}
          title={t('停止查詢', 'Stop the query')}
          disabled={!reads.length}
          onClick={() => stop().catch(failed)}
        />
        <span class="div" />
        <Btn icon="plus" title={t('新增一列', 'Add row')} disabled={!canInsert || !page} onClick={() => addRow()} />
        <Btn
          icon="trash"
          title={t('刪除／還原選取的列', 'Delete / restore selected rows')}
          disabled={!sel || (!canEdit && sel.r0 < base)}
          onClick={() => sel && del(sel)}
        />
        <Btn
          icon="undo"
          title={`${t('復原', 'Undo')} (${mod}Z)`}
          disabled={!undo.current.length}
          onClick={() => {
            live.current.edits = undo.current.pop() ?? none()
            setEdits(live.current.edits)
          }}
        />
        {n > 0 && (
          <>
            <Btn icon="view" label={t('預覽', 'Preview')} onClick={submit} />
            <Btn
              icon="up"
              kind="go"
              label={t(`送出 ${n} 個變更`, `Submit ${n}`)}
              title={`${mod}Enter`}
              disabled={busy}
              onClick={submit}
            />
          </>
        )}
        <span class="sp" />
        {(busy || reads.length > 0) && <Spin />}
        {reads.length > 0 && <Elapsed />}
        <FormatPick
          canUpdate={!!page?.key.length}
          onExport={sel && !flip ? () => exportSelection(ds, tab.ref.name, taken, tab.ref, page?.key) : undefined}
        />
        <Btn icon="flip" title={t('行列互換', 'Transpose')} on={flip} onClick={() => setFlip(!flip)} />
        {hidden.size > 0 && (
          <Btn label={t(`顯示 ${hidden.size} 個隱藏欄位`, `Show ${hidden.size} hidden`)} onClick={() => setHidden(new Set())} />
        )}
        <span class="div" />
        <Btn
          icon="save"
          title={t('匯出…', 'Export…')}
          disabled={held}
          onClick={() =>
            void exportDialog({
              ds,
              name: tab.ref.name,
              ref: tab.ref,
              key: page?.key ?? [],
              from: {
                type: 'table',
                ref: tab.ref,
                ...(tab.where ? { where: tab.where } : {}),
                ...(tab.orderBy ? { orderBy: tab.orderBy } : {})
              }
            })
          }
        />
        <Btn icon="up" title={t('匯入檔案…', 'Import file…')} disabled={!canInsert || held} onClick={() => void bring().catch(failed)} />
        <Btn
          icon="sum"
          title={t('計算總列數', 'Count all rows')}
          disabled={held || reads.length > 0}
          onClick={() => void countAll().catch(failed)}
        />
        <Btn
          icon="term"
          title={t('在主控台開啟這個查詢', 'Open query in console')}
          disabled={!page}
          onClick={() =>
            openConsole(ds, {
              sql: page!.sql,
              ...(tab.ref.catalog ? { catalog: tab.ref.catalog } : {}),
              ...(tab.ref.schema ? { schema: tab.ref.schema } : {})
            })
          }
        />
        <Btn
          icon="copy"
          title={t('複製查詢', 'Copy query')}
          disabled={!page}
          onClick={() => {
            if (copyText(page!.sql)) toast(t('已複製', 'Copied'))
          }}
        />
        <Btn
          icon="clock"
          on={every > 0}
          title={every ? t(`自動重新整理：每 ${every} 秒`, `Refresh every ${every} s`) : t('自動重新整理…', 'Refresh automatically…')}
          onClick={(e) =>
            openMenu(
              e,
              [0, 5, 15, 60, 300].map((s) => ({
                label: s ? t(`每 ${s} 秒`, `Every ${s} s`) : t('關閉', 'Off'),
                icon: s === every ? 'check' : '',
                run: () => setEvery(s)
              })),
              e.currentTarget
            )
          }
        />
        <Btn
          icon="rows"
          title={t(`每頁列數：${limit}…`, `Rows per page: ${limit}…`)}
          disabled={busy || held}
          onClick={() => void size().catch(failed)}
        />
      </div>
      {filterable && (
        <div class="filter">
          <label>
            {mongo ? 'filter' : 'WHERE'}
            <input value={where} spellcheck={false} onInput={(e) => setWhere(e.currentTarget.value)} onKeyDown={onEnter} />
          </label>
          <label>
            {mongo ? 'sort' : 'ORDER BY'}
            <input value={order} spellcheck={false} onInput={(e) => setOrder(e.currentTarget.value)} onKeyDown={onEnter} />
          </label>
        </div>
      )}
      {error && (
        <div class="note bad-t" style={{ margin: 8 }}>
          {error}
        </div>
      )}
      {halted && (
        <div class="note" style={{ margin: 8 }}>
          {page
            ? t('查詢已停止，下面還是之前的資料。', 'The query was stopped; these are still the rows from before.')
            : t('查詢已停止。', 'The query was stopped.')}
        </div>
      )}
      {held ? (
        <div class="empty">
          <h3>{t('這個分頁帶有篩選條件', 'This tab comes with a filter')}</h3>
          <p>{t('條件來自檔案，請確認內容後再執行：', 'It was saved in the file. Check it before running:')}</p>
          <pre class="code">{[tab.where && `WHERE ${tab.where}`, tab.orderBy && `ORDER BY ${tab.orderBy}`].filter(Boolean).join('\n')}</pre>
          <Btn
            kind="go"
            icon="play"
            label={t('執行並載入', 'Run and load')}
            onClick={() => {
              opened.add(tab.id)
              setHeld(false)
            }}
          />
        </div>
      ) : !page ? (
        <div class="empty">{busy ? <Spin /> : null}</div>
      ) : flip ? (
        <Grid
          columns={flipCols}
          count={shown.length}
          row={(r) => [shown[r]!.name, ...flipCols.slice(1).map((_, i) => row(i)?.[cols.indexOf(shown[r]!)] ?? null)]}
          onOpen={(r, c) => {
            if (c) void full(c - 1, cols.indexOf(shown[r]!)).then((v) => valueDialog(shown[r]!, v, false), failed)
          }}
        />
      ) : (
        <Grid
          columns={cols}
          count={rows}
          row={row}
          hidden={hidden}
          keyColumns={page.key}
          sort={sorts}
          {...(filterable ? { onSort: sort } : {})}
          editable={editable}
          onEdit={(cells, v) =>
            change((e) => {
              for (const x of cells) put(e, x.r, cols[x.c]!, v)
            })
          }
          onPaste={paste}
          onSelect={setSel}
          menu={menu}
          full={full}
          find={find}
          onFind={() => seek.current?.select()}
          handle={grid}
          onOpen={(r, c) => void full(r, c).then((v) => valueDialog(cols[c]!, v, false), failed)}
          taken={taken}
          sql={{
            kind: ds.kind,
            ref: tab.ref,
            key: page.key,
            generated: [...auto],
            auto: page.table?.columns.filter(numbered).map((c) => c.name) ?? []
          }}
          rowNumber={(r) => (r >= base ? '+' : String(offset + r + 1))}
          rowClass={(r) => (r >= base ? 'new' : edits.deleted.has(r) ? 'del' : '')}
          cellClass={(r, c) => (r < base && edits.changed.get(r)?.[cols[c]!.name] !== undefined ? 'chg' : '')}
        />
      )}
      <div class="status">
        <Btn
          label="‹"
          title={t('上一頁', 'Previous page')}
          disabled={!offset || busy}
          onClick={() => go({ offset: starts.current.at(-1) ?? Math.max(0, offset - limit) })}
        />
        <span>
          {base ? `${(offset + 1).toLocaleString()}–${(offset + base).toLocaleString()}` : '0'}
          {total != null ? ` / ${total.toLocaleString()}` : page?.hasMore ? '+' : ''}
        </span>
        <Btn label="›" title={t('下一頁', 'Next page')} disabled={!page?.hasMore || busy} onClick={() => go({ offset: offset + base })} />
        {page && <span>{page.ms} ms</span>}
        {every > 0 && (
          <span class="chk" title={t('自動重新整理', 'Refreshing automatically')}>
            <Icon n="clock" />
            {n ? t('已暫停（有未送出的變更）', 'paused: unsaved changes') : `${every}s`}
          </span>
        )}
        {page?.readOnlyReason && (
          <span class="chk warn-t" title={REASON[page.readOnlyReason]?.()}>
            {REASON[page.readOnlyReason]?.() ?? page.readOnlyReason}
          </span>
        )}
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{summarize({ row, columns: cols }, sel)}</span>
        <FindBox text={find} set={setFind} hits={hits} at={sel} grid={grid} box={seek} disabled={flip} />
      </div>
    </div>
  )
}
