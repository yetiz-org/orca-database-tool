import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { DIALECTS, isPg, literal, numbered, prettyId } from '../shared/dialects.ts'
import { type Op, both, condition, countedBy, opsOf } from '../shared/filters.ts'
import type { Cell, Column, PageResult, TableInfo, TableLook } from '../shared/types.ts'
import { type ApiError, call, copyText, uuid } from './api.ts'
import { type Choices, choicesOf } from './celledit.tsx'
import { filterDialog, opName } from './filter.tsx'
import { type Edits, type Val, askToSubmit, cellOf, changesOf, copyOf, count, discard, freeze, none, put as putIn, thaw } from './edits.ts'
import { FormatPick } from './formats.tsx'
import { geoDialog, isGeo } from './geo.tsx'
import { FindBox, Grid, type GridHandle, type Range, summarize } from './grid.tsx'
import { num, t, tag } from './i18n.ts'
import { Btn, Elapsed, Icon, type MenuItem, Spin, confirmBox, mac, mod, openMenu, promptBox } from './kit.tsx'
import { failed, keep, openConsole, openData, opened, patchTab, resolveDs, saving, setDirty, sources, type Tab, toast, useCell, useReader } from './store.ts'
import { PanelButton, RowPanel, panel, togglePanel } from './rowpanel.tsx'
import { QueryLine } from './suggest.tsx'
import { exportDialog, exportSelection, importDialog } from './transfer.tsx'
import { valueDialog } from './value.tsx'

type DataTab = Extract<Tab, { kind: 'data' }>
const REASON: Record<string, () => string> = {
  view: () => t('檢視表不能直接編輯', 'Views cannot be edited here'),
  'read-only': () => t('這個資料來源是唯讀的', 'This data source is read-only'),
  clickhouse: () => t('ClickHouse 的主鍵不唯一，只能新增資料列', 'ClickHouse keys are not unique, so rows can only be added'),
  'no-key': () => t('沒有主鍵或唯一索引，只能新增資料列', 'No primary key or unique index, so rows can only be added'),
  redis: () => t('請用主控台修改 Redis 資料', 'Use the console to change Redis data')
}

export function Data({ tab, kept }: { tab: DataTab; kept: Record<string, any> }) {
  useCell(sources)
  const side = useCell(panel)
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
    [look, setLook] = useState<TableLook>({}),
    [enums, setEnums] = useState<Record<string, string[]>>({}),
    hidden = useMemo(() => new Set(look.hidden), [look.hidden]),
    [find, setFind] = useState(''),
    [flip, setFlip] = useState(false),
    taken: NonNullable<Parameters<typeof Grid>[0]['taken']> = useRef(undefined),
    undo = useRef<Edits[]>([]),
    redo = useRef<Edits[]>([]),
    run = useRef(0)
  /** As of now, for work that ends after the render it began in. */
  const live = useRef({ edits, sel, page, reading: 0, sending: false })
  Object.assign(live.current, { edits, sel, page })
  const n = count(edits),
    waits = useRef(!!kept['edits'])
  useEffect(() => {
    setDirty(tab.id, n ? t('有 {0} 個未送出的變更', 'has {0} unsaved change(s)', n) : undefined)
  }, [n, tag()])
  // The page goes along: edits name a row by its place in it.
  useEffect(() => {
    if (n) keep(tab.id, 'page', page)
  }, [!!n, page])
  useEffect(() => {
    // None left is news too, when there were some.
    if (n || waits.current) keep(tab.id, 'edits', n ? freeze(edits) : null)
    waits.current = n > 0
  }, [edits])

  /** Shown at once, and kept a little later: a width changes with every move of the pointer. */
  const lookNow = useRef<TableLook>({}),
    later = useRef<{ id?: ReturnType<typeof setTimeout>; part: TableLook }>({ part: {} }),
    keepLook = () => {
      clearTimeout(later.current.id)
      const { part } = later.current
      later.current = { part: {} }
      if (ds && Object.keys(part).length) void call('look.set', { ds: ds.id, ref: tab.ref, look: part }).catch(() => {})
    },
    relook = (part: TableLook) => {
      setLook((lookNow.current = { ...lookNow.current, ...part }))
      clearTimeout(later.current.id)
      later.current = { part: { ...later.current.part, ...part }, id: setTimeout(keepLook, 400) }
    },
    setHidden = (l: Iterable<string>) => relook({ hidden: [...l] }),
    atEnd = useRef(keepLook)
  atEnd.current = keepLook
  useEffect(() => {
    if (!ds) return
    let live = true
    call('look.get', { ds: ds.id, ref: tab.ref }).then(
      // What was changed meanwhile stays.
      (l) => live && setLook((lookNow.current = { ...l, ...later.current.part })),
      () => {}
    )
    return () => {
      live = false
    }
  }, [ds?.id])
  useEffect(() => () => atEnd.current(), [])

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
      redo.current = []
      const used = q.where.trim()
      // Not the way of a foreign key, which nobody wrote.
      if (used && o.where !== undefined && lookNow.current.past?.[0] !== used)
        relook({ past: [used, ...(lookNow.current.past ?? []).filter((x) => x !== used)].slice(0, 20) })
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
      !(await discard(n))
    )
      return
    if (o?.where !== undefined || o?.orderBy !== undefined || o?.fresh) setTotal(undefined)
    await load(o)
  }
  useReader(tab.id, () => go({ fresh: true }))
  // What a type allows is asked for once there is a column of a type somebody made.
  const typed = !!ds && isPg(ds.kind) && !!page?.columns.some((c) => c.kind === 'text' && !/^(text|varchar|character|char|bpchar|uuid|name|citext|inet|cidr|interval|time)/i.test(c.type))
  useEffect(() => {
    if (!typed) return
    let on = true
    call('data.enums', { ds: ds!.id, ref: tab.ref }).then(
      (l) => on && setEnums(l),
      () => {}
    )
    return () => {
      on = false
    }
  }, [typed, ds?.id])
  const apply = () => void go({ where, orderBy: order, offset: 0 }),
    // Some are not among the rows, such as those a table leaves out of `SELECT *`.
    names = useMemo(() => [...new Set([...(page?.columns ?? []), ...(page?.table?.columns ?? [])].map((c) => c.name))], [page])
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
  const row = useCallback(
    (r: number): Cell[] | undefined => {
      if (!page) return undefined
      if (r >= base) {
        const a = edits.added[r - base]
        return a && page.columns.map((c) => cellOf(a[c.name], a[c.name] === undefined ? '' : null))
      }
      const raw = page.rows[r],
        ch = edits.changed.get(r)
      return raw && ch ? raw.map((v, i) => cellOf(ch[page.columns[i]!.name], v)) : raw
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
                '有 {0} 個很長的值只載入了開頭，後面的部分沒有找',
                '{0} long value(s) are loaded with their beginning only; the rest was not looked through',
                num(long)
              )
            }
          : {})
      }
    }, [find, row, rows, hidden, flip, tag()])
  const cut = useMemo(() => new Set(page?.cut), [page])
  const canInsert = !!ds && !ds.readOnly && page?.readOnlyReason !== 'view' && page?.readOnlyReason !== 'redis',
    canEdit = canInsert && !!page?.key.length
  const change = (f: (e: Edits) => void) => {
    if (live.current.sending) return
    undo.current.push(live.current.edits)
    if (undo.current.length > 200) undo.current.shift()
    redo.current = []
    const e = copyOf(live.current.edits)
    f(e)
    live.current.edits = e
    setEdits(e)
  }
  const step = (from: Edits[], to: Edits[]) => {
    if (live.current.sending) return
    const e = from.pop()
    if (!e) return
    to.push(live.current.edits)
    live.current.edits = e
    setEdits(e)
  }
  const put = (e: Edits, r: number, c: Column, v: Val) => {
    if (r >= base) {
      e.added[r - base]![c.name] = v
      return
    }
    const i = cols.indexOf(c)
    putIn(e, r, c, v, page!.rows[r]![i]!, cut.has(`${r},${i}`))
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
  const submit = async () => {
    // As of now: the cell being typed in was finished by the same key.
    const { edits, page } = live.current,
      n = count(edits)
    if (!ds || !n || !page || live.current.sending) return
    const p = { ds: ds.id, ref: tab.ref, changes: changesOf(edits, keyOf), types: Object.fromEntries(cols.map((c) => [c.name, c.type])) }
    // From here on, so that a second press sends nothing twice and nothing is typed that would not go along.
    live.current.sending = true
    try {
      const sql = await call('data.changes', { ...p, dryRun: true })
      if (!(await askToSubmit(ds, tab.ref.name, p.changes, sql))) {
        live.current.sending = false
        return
      }
      setBusy(true)
      await saving(t('正在儲存變更…', 'Saving the changes…'), (run) => call('data.changes', { ...p, run }))
      // They are saved, whatever becomes of the next page, and are seen until it is there.
      setPage({
        ...page,
        rows: page.rows.map((r, y) => {
          const ch = edits.changed.get(y)
          return ch ? r.map((v, x) => cellOf(ch[page.columns[x]!.name], v)) : r
        })
      })
      live.current.edits = none()
      setEdits(live.current.edits)
      undo.current = []
      redo.current = []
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
          ? t('{0} 個變更已寫入目前的交易，在主控台提交後才生效', '{0} change(s) are in the open transaction; commit it in a console', n)
          : t('已送出 {0} 個變更', 'Submitted {0} change(s)', n)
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
      rest = add ? sorts.filter((s) => s.column !== column) : []
    reorder(!old ? [...rest, { column, desc: false }] : old.desc ? rest : [...rest, { column, desc: true }])
  }
  const sortBy = (c: number, desc: boolean) => reorder([{ column: cols[c]!.name, desc }])
  const reorder = (next: { column: string; desc: boolean }[]) => {
    if (!ds) return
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
  const narrow = (cond: string) => {
      const text = both(ds!.kind, where, cond)
      setWhere(text)
      void go({ where: text, offset: 0 })
    },
    filterBy = (c: number, v: Cell, op: Op) => narrow(condition(ds!.kind, cols[c]!, op, [v])),
    /** Asks for a condition on a column, with the values there are. */
    filterOn = async (c: number) => {
      const col = cols[c]!,
        n = new Map<Cell, number>()
      for (const [r, x] of page!.rows.entries()) if (!cut.has(`${r},${c}`)) n.set(x[c]!, (n.get(x[c]!) ?? 0) + 1)
      const cond = await filterDialog({
        kind: ds!.kind,
        column: col,
        here: [...n].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count),
        ...(countedBy(ds!.kind, col)
          ? {
              all: (stopped) =>
                read((run) => {
                  stopped(() => void call('data.stop', { run }).catch(() => {}))
                  return call('data.values', { ds: ds!.id, ref: tab.ref, column: col, run, ...(tab.where ? { where: tab.where } : {}) })
                })
            }
          : {})
      })
      if (cond) narrow(cond)
    },
    choices = (r: number, c: number): Choices | undefined => {
      const info = page?.table?.columns.find((x) => x.name === cols[c]!.name)
      return choicesOf(cols[c]!, enums, info?.nullable !== false && editable(r, c))
    }
  const menu = (s: Range): MenuItem[] => {
    const c = cols[s.c],
      v = row(s.r)?.[s.c] ?? null,
      table = page?.table,
      fk = table?.foreignKeys.filter((f) => f.columns.includes(c?.name ?? '')) ?? [],
      canCell = c && editable(s.r, s.c),
      ops = c ? opsOf(ds!.kind, c) : [],
      several = s.r0 !== s.r1 || s.c0 !== s.c1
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
      ...(several && canCell && !cut.has(`${s.r},${s.c}`)
        ? [{ label: t('選取的格子都填入這個值', 'Fill the selection with this value'), run: () => setAll(v) }]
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
            ...(ops.includes('=') || v === null
              ? [{ label: t('只看相同的值', 'Filter by this value'), icon: 'filter', run: () => filterBy(s.c, v, '=') }]
              : []),
            ...(ops.includes('<>') || (v === null && ops.includes('notnull')) ? [{ label: t('排除這個值', 'Exclude this value'), run: () => filterBy(s.c, v, '<>') }] : []),
            {
              label: t('更多篩選', 'More filters'),
              items: [
                ...ops
                  .filter((x) => !/^(=|<>|in|notin|null|notnull)$/.test(x))
                  .map((x) => ({
                    label: `${opName(x)} ${String(v ?? '').slice(0, 30)}`,
                    disabled: v === null || cut.has(`${s.r},${s.c}`),
                    run: () => filterBy(s.c, v, x)
                  })),
                null,
                ...ops.filter((x) => /null$/.test(x)).map((x) => ({ label: opName(x), run: () => filterBy(s.c, null, x) })),
                { label: t('選擇條件或值…', 'Choose a condition or values…'), icon: 'filter', run: () => filterOn(s.c) }
              ]
            }
          ]
        : []),
      ...fk.map((f) => ({
        label: t('前往 {0}', 'Go to {0}', f.refTable),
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
      ...(c ? [{ label: t('隱藏欄位 {0}', 'Hide column {0}', c.name), run: () => setHidden([...hidden, c.name]) }] : [])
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
    else if (m && !typing && ((k === 'z' && e.shiftKey) || (k === 'y' && !mac))) step(redo.current, undo.current)
    else if (m && k === 'z' && !typing) step(undo.current, redo.current)
    else if (m && k === 'r' && !typing) void go({ fresh: true })
    else if (e.key === 'F4') togglePanel()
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
  const pastMenu = (e: { preventDefault(): void }, at: HTMLElement) =>
    openMenu(
      { clientX: 0, clientY: 0, preventDefault: () => e.preventDefault() },
      [
        ...look.past!.map((x) => ({
          label: x.replace(/\s+/g, ' ').slice(0, 90),
          icon: x === tab.where ? 'check' : '',
          run: () => {
            setWhere(x)
            return go({ where: x, offset: 0 })
          }
        })),
        null,
        { label: t('清除這些紀錄', 'Forget these'), icon: 'trash', run: () => relook({ past: [] }) }
      ],
      at
    )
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
          onClick={() => step(undo.current, redo.current)}
        />
        <Btn
          icon="redo"
          title={`${t('重做', 'Redo')} (${mac ? '⌘⇧Z' : 'Ctrl+Y'})`}
          disabled={!redo.current.length}
          onClick={() => step(redo.current, undo.current)}
        />
        {n > 0 && (
          <>
            <Btn icon="view" label={t('預覽', 'Preview')} onClick={submit} />
            <Btn
              icon="up"
              kind="go"
              label={t('送出 {0} 個變更', 'Submit {0}', n)}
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
        <PanelButton />
        <Btn icon="flip" title={t('行列互換', 'Transpose')} on={flip} onClick={() => setFlip(!flip)} />
        {hidden.size > 0 && (
          <Btn label={t('顯示 {0} 個隱藏欄位', 'Show {0} hidden', hidden.size)} onClick={() => setHidden([])} />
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
          title={every ? t('自動重新整理：每 {0} 秒', 'Refresh every {0} s', every) : t('自動重新整理…', 'Refresh automatically…')}
          onClick={(e) =>
            openMenu(
              e,
              [0, 5, 15, 60, 300].map((s) => ({
                label: s ? t('每 {0} 秒', 'Every {0} s', s) : t('關閉', 'Off'),
                icon: s === every ? 'check' : '',
                run: () => setEvery(s)
              })),
              e.currentTarget
            )
          }
        />
        <Btn
          icon="rows"
          title={t('每頁列數：{0}…', 'Rows per page: {0}…', limit)}
          disabled={busy || held}
          onClick={() => void size().catch(failed)}
        />
      </div>
      {filterable && (
        <div class="filter">
          <label>
            {mongo ? 'filter' : 'WHERE'}
            <QueryLine
              kind={ds.kind}
              table={tab.ref.name}
              part="where"
              columns={names}
              value={where}
              set={setWhere}
              run={apply}
              onDown={look.past?.length ? (e) => pastMenu(e, (e.currentTarget as HTMLElement).closest('label')!) : undefined}
            />
            {(where || tab.where) && (
              <Btn
                icon="x"
                title={t('清除篩選', 'Clear the filter')}
                onClick={(e) => {
                  e.preventDefault()
                  setWhere('')
                  if (tab.where) void go({ where: '', offset: 0 })
                }}
              />
            )}
            {!!look.past?.length && (
              <Btn icon="down" title={t('用過的篩選', 'Filters used before')} onClick={(e) => pastMenu(e, e.currentTarget.parentElement!)} />
            )}
          </label>
          <label>
            {mongo ? 'sort' : 'ORDER BY'}
            <QueryLine kind={ds.kind} table={tab.ref.name} part="order" columns={names} value={order} set={setOrder} run={apply} />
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
        <div class="beside">
        <Grid
          columns={cols}
          count={rows}
          row={row}
          hidden={hidden}
          look={{ widths: look.widths ?? {}, ...(look.frozen ? { frozen: look.frozen } : {}) }}
          onLook={(l) => relook({ widths: l.widths, frozen: l.frozen ?? '' })}
          choices={choices}
          head={(c) => [
            ...(filterable
              ? [
                  { label: t('由小到大排序', 'Sort ascending'), icon: 'up', run: () => sortBy(c, false) },
                  { label: t('由大到小排序', 'Sort descending'), icon: 'save', run: () => sortBy(c, true) },
                  ...(sorts.length ? [{ label: t('取消排序', 'Clear the order'), run: () => reorder([]) }] : []),
                  null,
                  { label: t('篩選…', 'Filter…'), icon: 'filter', run: () => filterOn(c) },
                  null
                ]
              : []),
            { label: t('隱藏欄位', 'Hide column'), icon: 'view', run: () => setHidden([...hidden, cols[c]!.name]) },
            ...(hidden.size ? [{ label: t('顯示所有欄位', 'Show all columns'), run: () => setHidden([]) }] : [])
          ]}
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
        {side.on && (
          <RowPanel
            columns={cols}
            hidden={hidden}
            at={sel}
            row={sel ? row(sel.r) : undefined}
            full={full}
            editable={editable}
            set={(r, c, v) => change((e) => put(e, r, cols[c]!, v))}
            go={(c) => sel && grid.current?.go(sel.r, c)}
          />
        )}
        </div>
      )}
      <div class="status">
        <Btn
          label="‹"
          title={t('上一頁', 'Previous page')}
          disabled={!offset || busy}
          onClick={() => go({ offset: starts.current.at(-1) ?? Math.max(0, offset - limit) })}
        />
        <span>
          {base ? `${num(offset + 1)}–${num(offset + base)}` : '0'}
          {total != null ? ` / ${num(total)}` : page?.hasMore ? '+' : ''}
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
