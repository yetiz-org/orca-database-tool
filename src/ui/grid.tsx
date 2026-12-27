import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { formatRows } from '../shared/formats.ts'
import type { Cell, Column, DbKind, ObjRef } from '../shared/types.ts'
import { copyText } from './api.ts'
import { type Output, copyItems, output } from './formats.tsx'
import { num, t } from './i18n.ts'
import { CellEditor, type Choices } from './celledit.tsx'
import { Btn, Icon, type MenuItem, drag, mac, mod, openMenu } from './kit.tsx'
import { failed, toast } from './store.ts'

export interface Range {
  r0: number
  c0: number
  r1: number
  c1: number
  /** Focused corner. */ r: number
  c: number
}
export interface GridHandle {
  /** Selects a cell and brings it into sight. */
  go(r: number, c: number): void
  focus(): void
}
/** How its columns look: widths by `idsOf`, and the last of those that stay in sight. */
export interface Look {
  widths: Record<string, number>
  frozen?: string
}
interface GridProps {
  columns: Column[]
  count: number
  row: (r: number) => Cell[] | undefined
  /** Rows now on screen, so missing ones can be fetched. */
  onView?: (from: number, to: number) => void
  rowClass?: (r: number) => string
  cellClass?: (r: number, c: number) => string
  rowNumber?: (r: number) => string
  hidden?: Set<string>
  sort?: { column: string; desc: boolean }[]
  onSort?: (column: string, add: boolean) => void
  keyColumns?: string[]
  editable?: (r: number, c: number) => boolean
  onEdit?: (cells: { r: number; c: number }[], value: Cell) => void
  onPaste?: (at: Range, rows: string[][]) => void
  onOpen?: (r: number, c: number) => void
  menu?: (sel: Range) => MenuItem[]
  onSelect?: (sel: Range | null) => void
  /** Full text of a shortened cell. */
  full?: (r: number, c: number) => Promise<Cell>
  /** Where copied SQL should point. */
  sql?: { kind: DbKind; ref: ObjRef; key: string[]; generated?: string[]; auto?: string[] }
  /** Gives the selected rows for an export. */
  taken?: { current: ((format: Output['format']) => Promise<{ columns: Column[]; rows: Cell[][] }>) | undefined }
  find?: string
  /** Ctrl+F. */
  onFind?: () => void
  handle?: { current: GridHandle | null }
  /** Kept by whoever shows the grid; else it keeps it itself. */
  look?: Look
  onLook?: (l: Look) => void
  /** More for the menu of a column. */
  head?: (c: number) => MenuItem[]
  choices?: (r: number, c: number) => Choices | undefined
}

const ROW = 24,
  HEAD = 27,
  MAX_PX = 8_000_000
const show = (c: Cell): string => (c === null ? 'NULL' : typeof c === 'string' ? c.slice(0, 400).replace(/\r?\n/g, '↵') : String(c))

export function Grid(p: GridProps) {
  const box = useRef<HTMLDivElement>(null)
  const [port, setPort] = useState({ top: 0, left: 0, w: 600, h: 300 })
  const [own, setOwn] = useState<Look>({ widths: {} }),
    look = p.look ?? own,
    latest = useRef(look)
  latest.current = look
  const { widths } = look,
    setLook = (f: (l: Look) => Look) => {
      latest.current = f(latest.current)
      if (p.onLook) p.onLook(latest.current)
      else setOwn(latest.current)
    }
  const [sel, setSel] = useState<Range | null>(null)
  const [edit, setEdit] = useState<{ r: number; c: number; first: string; fresh: boolean; many: { r: number; c: number }[] } | null>(null),
    typing = useRef('')
  const ended = useRef<typeof edit>(null)
  const select = (s: Range | null) => {
    setSel(s)
    p.onSelect?.(s)
  }

  const cols = useMemo(
    () =>
      p.columns
        // Results can have two columns of one name.
        .map((col, i, l) => ({ col, i, id: l.findIndex((x) => x.name === col.name) === i ? col.name : `${col.name}\0${i}` }))
        .filter((x) => !p.hidden?.has(x.col.name)),
    [p.columns, p.hidden]
  )
  const first = p.count > 0 ? p.row(0) : undefined
  const auto = useMemo(
    () =>
      cols.map(({ col, i }) => {
        let n = col.name.length + Math.min(col.type.length, 12) * 0.8 + 4
        for (let r = 0; r < Math.min(p.count, 60); r++) {
          const v = p.row(r)?.[i]
          if (v !== undefined)
            n = Math.max(
              n,
              [...show(v)].reduce((a, ch) => a + (ch > '\u2e7f' ? 1.8 : 1), 0)
            )
        }
        return Math.round(Math.min(380, Math.max(56, n * 7.3 + 16)))
      }),
    [cols, !!first]
  )
  const layout = useMemo(() => {
    let x = 0
    return cols.map((c, i) => {
      const w = widths[c.id] ?? auto[i]!
      const at = { ...c, x, w }
      x += w
      return at
    })
  }, [cols, auto, widths])
  const num = Math.max(38, String(p.count).length * 7.5 + 18),
    total = (layout.at(-1)?.x ?? 0) + (layout.at(-1)?.w ?? 0)
  /** The columns that stay in sight, as far as they leave room for the others. */
  const still = Math.max(0, layout.findIndex((x) => x.id === look.frozen) + 1),
    fits = layout.slice(0, still).findLastIndex((x) => x.x + x.w <= port.w - num - 80) + 1,
    held = layout.slice(0, fits),
    heldW = (held.at(-1)?.x ?? 0) + (held.at(-1)?.w ?? 0)
  // Browsers stop placing elements past a certain height, so a very long grid scrolls in proportion.
  const real = p.count * ROW,
    tall = Math.min(real, MAX_PX),
    scale = real > tall ? (real - port.h + HEAD) / (tall - port.h + HEAD) : 1
  const topPx = port.top * scale,
    r0 = Math.max(0, Math.floor(topPx / ROW) - 4),
    r1 = Math.min(p.count, Math.ceil((topPx + port.h) / ROW) + 4)
  const shift = port.top - topPx
  // Those that stay come first: they stand in the row, and the others are placed over it.
  const seen = [...held, ...layout.slice(fits).filter((c) => c.x + c.w >= port.left - 200 && c.x <= port.left + port.w + 200)],
    stays = (id: string) => held.some((x) => x.id === id)

  useLayoutEffect(() => {
    const el = box.current!,
      read = () => setPort({ top: el.scrollTop, left: el.scrollLeft, w: el.clientWidth, h: el.clientHeight })
    read()
    const o = new ResizeObserver(read)
    o.observe(el)
    return () => o.disconnect()
  }, [])
  useEffect(() => {
    p.onView?.(r0, r1)
  }, [r0, r1, p.count, p.row])
  useEffect(() => {
    select(null)
    setEdit(null)
  }, [p.columns])

  const reveal = (r: number, c: number) => {
    const el = box.current!,
      l = layout.find((x) => x.i === c)
    const y = r * ROW
    if (y < topPx) el.scrollTop = y / scale
    else if (y + ROW > topPx + port.h - HEAD - 12) el.scrollTop = (y + ROW - port.h + HEAD + 12) / scale
    if (l && !stays(l.id)) {
      if (l.x < port.left + heldW) el.scrollLeft = l.x - heldW
      else if (l.x + l.w > port.left + port.w - num) el.scrollLeft = l.x + l.w - port.w + num
    }
  }
  const inSel = (r: number, c: number) => !!sel && r >= sel.r0 && r <= sel.r1 && c >= sel.c0 && c <= sel.c1
  /** Column positions, as shown: hidden columns are never part of a selection. */
  const pos = (i: number) => layout.findIndex((x) => x.i === i)
  const cellsOf = (s: Range) => {
    const out: { r: number; c: number }[] = []
    for (let r = s.r0; r <= s.r1; r++) for (const x of layout) if (x.i >= s.c0 && x.i <= s.c1) out.push({ r, c: x.i })
    return out
  }
  const pick = (r: number, c: number, extend: boolean) => {
    const a = extend && sel ? { r: sel.r === sel.r0 ? sel.r1 : sel.r0, c: sel.c === sel.c0 ? sel.c1 : sel.c0 } : { r, c }
    select({ r0: Math.min(a.r, r), r1: Math.max(a.r, r), c0: Math.min(a.c, c), c1: Math.max(a.c, c), r, c })
    reveal(r, c)
  }

  if (p.handle) p.handle.current = { go: (r, c) => pick(r, c, false), focus: () => box.current?.focus() }

  /** The selected cells as they are written: SQL that makes or finds a row takes all of it. */
  const gather = async (s: Range, format: Output['format']): Promise<{ columns: Column[]; rows: Cell[][] }> => {
    const sql = /^sql-(insert|rows|update)$/.test(format),
      skip = new Set([
        ...(sql ? (p.sql?.generated ?? []) : []),
        ...(sql && format !== 'sql-update' && output.value.skipAuto ? (p.sql?.auto ?? []) : [])
      ]),
      cs = layout.filter((x) => (sql ? !skip.has(x.col.name) : x.i >= s.c0 && x.i <= s.c1)),
      rows: Cell[][] = []
    for (let r = s.r0; r <= s.r1; r++) {
      const row = p.row(r)
      if (!row) throw new Error(t('部分資料列尚未載入，請先捲動到該處', 'Some rows are not loaded yet; scroll to them first'))
      rows.push(await Promise.all(cs.map((x) => p.full?.(r, x.i) ?? row[x.i]!)))
    }
    return { columns: cs.map((x) => x.col), rows }
  }
  const copy = async (format: Output['format'], range: Range | null = sel, one = false) => {
    if (!range) return
    try {
      // Shortened cells need a fetch, and the browser forgets the click by then; so take what is there first.
      const o = output.value,
        // Excel is a file and nothing to paste.
        f = format === 'xlsx' ? 'text' : format,
        g = await gather(range, one && range.r0 === range.r1 && range.c0 === range.c1 ? 'text' : f),
        text =
          g.rows.length === 1 && g.columns.length === 1 && (one || f === 'text')
            ? String(g.rows[0]![0] ?? '')
            : formatRows(
                {
                  ...(f === 'text' ? { format: 'tsv', header: false } : { ...o, format: f, ...(f === 'csv' ? {} : { delimiter: '\t' }) }),
                  columns: g.columns,
                  sql: p.sql ?? { kind: 'postgres', ref: { name: 'result', kind: 'table' } }
                },
                g.rows
              )
      if (copyText(text)) toast(t('已複製 {0} 列', 'Copied {0} row(s)', g.rows.length))
      else toast(t('無法複製，請再按一次', 'Could not copy; try again'), 'warn')
    } catch (e) {
      failed(e)
    }
  }
  if (p.taken) p.taken.current = (format) => gather(sel!, format)
  const begin = (r: number, c: number, text?: string) => {
    if (!p.editable?.(r, c)) {
      p.onOpen?.(r, c)
      return
    }
    const have = p.row(r)?.[c],
      // One of several selected cells stands for all of them.
      all = sel && inSel(r, c) ? cellsOf(sel).filter((x) => p.editable!(x.r, x.c)) : [],
      many = all.length > 1 ? all : [{ r, c }]
    const start = (v: Cell | undefined) => {
      const first = text ?? (v === null || v === undefined ? '' : String(v))
      typing.current = first
      setEdit({ r, c, first, fresh: text !== undefined, many })
    }
    if (text === undefined && p.full) p.full(r, c).then(start, failed)
    else start(have)
  }
  const finish = (save: boolean, dr = 0, dc = 0, picked?: { value: Cell }) => {
    // Giving the focus back takes it from the editor, which ends it once more.
    if (!edit || ended.current === edit) return
    ended.current = edit
    const { r, c, many } = edit,
      text = typing.current,
      old = p.row(r)?.[c]
    setEdit(null)
    // Leaving a NULL cell untouched must not turn it into an empty string.
    if (picked) p.onEdit?.(many, picked.value)
    else if (save && !(old === null && text === '') && text !== String(old ?? '')) p.onEdit?.(many, text)
    box.current?.focus()
    // The selection stays, to go on with it.
    if ((dr || dc) && many.length < 2) {
      const i = pos(c) + dc
      pick(Math.max(0, Math.min(p.count - 1, r + dr)), layout[Math.max(0, Math.min(layout.length - 1, i))]!.i, false)
    }
  }
  const items = (at: Range | null = sel): MenuItem[] => [
    ...(p.menu && at ? p.menu(at) : []),
    null,
    { label: t('複製', 'Copy'), icon: 'copy', key: `${mod}C`, run: () => copy(output.value.format, at, true) },
    { label: t('複製為', 'Copy as'), icon: 'copy', items: copyItems(!!p.sql?.key.length, (f) => copy(f, at), output.value.format) }
  ]
  /** The menu acts on the cell under the pointer, inside a selection or not; `at` says so before it has rendered. */
  const menuFor = (r: number, c: number) => items(inSel(r, c) ? { ...sel!, r, c } : { r0: r, r1: r, c0: c, c1: c, r, c })
  const onKey = (e: KeyboardEvent) => {
    if (edit) return
    if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === 'f' && p.onFind) {
      e.preventDefault()
      p.onFind()
      return
    }
    if (!p.count || !layout.length) return
    const s = sel ?? { r: 0, c: layout[0]!.i, r0: 0, r1: 0, c0: 0, c1: 0 },
      m = mac ? e.metaKey : e.ctrlKey,
      i = pos(s.c),
      go = (r: number, k: number) =>
        pick(Math.max(0, Math.min(p.count - 1, r)), layout[Math.max(0, Math.min(layout.length - 1, k))]!.i, e.shiftKey && e.key !== 'Tab'),
      page = Math.max(1, Math.floor(port.h / ROW) - 2)
    switch (e.key) {
      case 'ArrowDown':
        go(m ? p.count - 1 : s.r + 1, i)
        break
      case 'ArrowUp':
        go(m ? 0 : s.r - 1, i)
        break
      case 'ArrowLeft':
        go(s.r, m ? 0 : i - 1)
        break
      case 'ArrowRight':
        go(s.r, m ? layout.length - 1 : i + 1)
        break
      case 'PageDown':
        go(s.r + page, i)
        break
      case 'PageUp':
        go(s.r - page, i)
        break
      case 'Home':
        go(m ? 0 : s.r, 0)
        break
      case 'End':
        go(m ? p.count - 1 : s.r, layout.length - 1)
        break
      case 'Enter':
        // With Ctrl it means more than this cell.
        if (m) return
      case 'F2':
        if (sel) begin(s.r, s.c)
        break
      case 'Escape':
        select(null)
        break
      case 'Delete':
      case 'Backspace': {
        if (!sel || !p.onEdit) return
        const c = cellsOf(sel).filter((x) => p.editable?.(x.r, x.c))
        if (c.length) p.onEdit(c, null)
        break
      }
      case 'ContextMenu': {
        const l = layout[i]!
        openMenu(
          {
            clientX: box.current!.getBoundingClientRect().left + num + l.x - port.left,
            clientY: box.current!.getBoundingClientRect().top + HEAD + s.r * ROW - topPx + ROW,
            preventDefault() {}
          },
          items()
        )
        break
      }
      default:
        if (m && e.key.toLowerCase() === 'a') select({ r0: 0, r1: p.count - 1, c0: layout[0]!.i, c1: layout.at(-1)!.i, r: s.r, c: s.c })
        else if (m && e.key.toLowerCase() === 'c') void copy(output.value.format, sel, true)
        else if (sel && !m && !e.altKey && e.key.length === 1 && p.editable?.(s.r, s.c)) begin(s.r, s.c, e.key)
        else return
    }
    e.preventDefault()
  }
  const width = (id: string, w?: number) =>
      setLook((l) => {
        const widths = { ...l.widths }
        if (w === undefined) delete widths[id]
        else widths[id] = w
        return { ...l, widths }
      }),
    headItems = (id: string, i: number): MenuItem[] => [
      ...(p.head ? [...p.head(i), null] : []),
      look.frozen === id
        ? { label: t('取消固定欄位', 'Unfreeze columns'), icon: 'lock', run: () => setLook((l) => ({ ...l, frozen: '' })) }
        : { label: t('固定到這一欄', 'Freeze up to this column'), icon: 'lock', run: () => setLook((l) => ({ ...l, frozen: id })) },
      ...(look.frozen && look.frozen !== id && still
        ? [{ label: t('取消固定欄位', 'Unfreeze columns'), run: () => setLook((l) => ({ ...l, frozen: '' })) }]
        : []),
      { label: t('依內容調整寬度', 'Fit width to content'), disabled: widths[id] === undefined, run: () => width(id) },
      {
        label: t('所有欄位依內容調整寬度', 'Fit all widths to content'),
        disabled: !Object.keys(widths).length,
        run: () => setLook((l) => ({ ...l, widths: {} }))
      },
      null,
      {
        label: t('選取整欄', 'Select column'),
        disabled: !p.count,
        run: () => select({ r0: 0, r1: p.count - 1, c0: i, c1: i, r: 0, c: i })
      },
      {
        label: t('複製欄位名稱', 'Copy column name'),
        icon: 'copy',
        run: () => {
          if (copyText(p.columns[i]!.name)) toast(t('已複製', 'Copied'))
        }
      }
    ]
  const needle = p.find?.toLowerCase()
  const ed = edit && layout.find((x) => x.i === edit.c)
  return (
    <div
      class="grid"
      role="grid"
      aria-rowcount={p.count}
      aria-colcount={layout.length}
      tabIndex={0}
      ref={box}
      onScroll={(e) => setPort((o) => ({ ...o, top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft }))}
      onKeyDown={onKey}
      onPaste={(e) => {
        if (edit || !sel || !p.onPaste) return
        const text = e.clipboardData?.getData('text/plain')
        if (!text) return
        e.preventDefault()
        p.onPaste(
          sel,
          text
            .replace(/\r?\n$/, '')
            .split(/\r?\n/)
            .map((l) => l.split('\t'))
        )
      }}
    >
      <div style={{ width: total + num, height: tall + HEAD, position: 'relative' }}>
        <div class="head" style={{ width: total + num }} role="row">
          <div
            class="rn"
            style={{ width: num, cursor: 'default' }}
            onClick={() =>
              p.count && layout.length && select({ r0: 0, r1: p.count - 1, c0: layout[0]!.i, c1: layout.at(-1)!.i, r: 0, c: layout[0]!.i })
            }
          />
          {seen.map(({ col, x, w, i, id }) => {
            const s = p.sort?.findIndex((y) => y.column === col.name) ?? -1
            return (
              <div
                key={id}
                role="columnheader"
                class={`hc ${stays(id) ? 'fz' : ''}`}
                style={{ left: num + x, width: w }}
                onContextMenu={(e) => openMenu(e, headItems(id, i))}
                title={`${col.name}\n${col.type}`}
                onClick={(e) => {
                  if ((e.target as HTMLElement).className === 'rs') return
                  if (p.onSort) p.onSort(col.name, e.shiftKey)
                  else if (p.count) select({ r0: 0, r1: p.count - 1, c0: i, c1: i, r: 0, c: i })
                }}
              >
                {p.keyColumns?.includes(col.name) && <Icon n="key" c="var(--key)" />}
                <span>{col.name}</span>
                <span class="ty">{col.type}</span>
                {s >= 0 && (
                  <span>
                    {p.sort![s]!.desc ? '↓' : '↑'}
                    {p.sort!.length > 1 ? s + 1 : ''}
                  </span>
                )}
                <div
                  class="rs"
                  onPointerDown={(e) => {
                    const w0 = w
                    drag(e, (dx) => width(id, Math.max(36, w0 + dx)))
                  }}
                  onDblClick={() => width(id)}
                />
              </div>
            )
          })}
        </div>
        {Array.from({ length: Math.max(0, r1 - r0) }, (_, k) => r0 + k).map((r) => {
          const row = p.row(r)
          return (
            <div
              key={r}
              role="row"
              aria-rowindex={r + 1}
              class={`r ${p.rowClass?.(r) ?? ''}`}
              style={{ top: HEAD + r * ROW + shift, width: total + num }}
            >
              <div
                class="rn"
                style={{ width: num }}
                onPointerDown={(e) => {
                  if (layout.length) {
                    const s = { r0: r, r1: r, c0: layout[0]!.i, c1: layout.at(-1)!.i, r, c: layout[0]!.i }
                    select(e.shiftKey && sel ? { ...s, r0: Math.min(sel.r0, r), r1: Math.max(sel.r1, r) } : s)
                  }
                }}
                onContextMenu={(e) => openMenu(e, items())}
              >
                {p.rowNumber?.(r) ?? r + 1}
              </div>
              {seen.map(({ col, i, x, w, id }) => {
                const v = row?.[i]
                return (
                  <div
                    key={i}
                    role="gridcell"
                    class={`c ${stays(id) ? 'fz' : ''} ${col.kind === 'number' ? 'num' : ''} ${inSel(r, i) ? 's' : ''} ${sel?.r === r && sel.c === i ? 'f' : ''} ${p.cellClass?.(r, i) ?? ''} ${needle && v !== undefined && v !== null && String(v).toLowerCase().includes(needle) ? 'hit' : ''}`}
                    style={{ left: num + x, width: w }}
                    onPointerDown={(e) => {
                      if (e.button === 0) {
                        if (edit) finish(true)
                        pick(r, i, e.shiftKey)
                      } else if (!inSel(r, i)) pick(r, i, false)
                    }}
                    onPointerEnter={(e) => {
                      if (e.buttons === 1 && sel && !edit) pick(r, i, true)
                    }}
                    onDblClick={() => begin(r, i)}
                    onContextMenu={(e) => {
                      if (!inSel(r, i)) pick(r, i, false)
                      openMenu(e, menuFor(r, i))
                    }}
                  >
                    {v === undefined ? <span class="null">…</span> : v === null ? <span class="null">NULL</span> : <span>{show(v)}</span>}
                  </div>
                )
              })}
            </div>
          )
        })}
        {edit && ed && (
          <CellEditor
            key={`${edit.r},${edit.c}`}
            column={ed.col}
            first={edit.first}
            fresh={edit.fresh}
            choices={p.choices?.(edit.r, edit.c)}
            many={edit.many.length}
            at={{ left: num + ed.x + (stays(ed.id) ? port.left : 0), top: HEAD + edit.r * ROW + shift, width: ed.w }}
            above={edit.r * ROW - topPx + HEAD + ROW + 240 > port.h && edit.r * ROW - topPx > 240}
            change={(s) => {
              typing.current = s
            }}
            done={(dr, dc, picked) => finish(true, dr, dc, picked)}
            leave={() => {
              ended.current = edit
              setEdit(null)
              box.current?.focus()
            }}
          />
        )}
      </div>
    </div>
  )
}

export interface Hits {
  list: { r: number; c: number }[]
  /** There are more than are listed. */ more?: boolean
  /** Still looking. */ busy?: boolean
  /** What was not looked through. */ but?: string
}
/** Where a text is: goes from one cell with it to the next. */
export function FindBox(p: {
  text: string
  set: (s: string) => void
  hits: Hits
  at: Range | null
  grid: { current: GridHandle | null }
  box: { current: HTMLInputElement | null }
  disabled?: boolean
}) {
  const { list } = p.hits,
    here = p.at ? list.findIndex((h) => h.r === p.at!.r && h.c === p.at!.c) : -1
  const go = (back: boolean) => {
    const at = p.at,
      past = (h: (typeof list)[0]) => (at ? h.r - at.r || h.c - at.c : 1),
      to = back ? (list.findLast((h) => past(h) < 0) ?? list.at(-1)) : (list.find((h) => past(h) > 0) ?? list[0])
    if (to) p.grid.current?.go(to.r, to.c)
  }
  return (
    <span class="find">
      <input
        class="in"
        ref={p.box}
        placeholder={t('尋找', 'Find')}
        aria-label={t('尋找', 'Find')}
        title={`${mod}F`}
        value={p.text}
        disabled={!!p.disabled}
        onInput={(e) => p.set(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.isComposing) return
          if (e.key === 'Enter') go(e.shiftKey)
          else if (e.key === 'Escape') {
            p.set('')
            p.grid.current?.focus()
          } else return
          e.preventDefault()
          e.stopPropagation()
        }}
      />
      {p.text && !p.disabled && (
        <>
          <span class={list.length || p.hits.busy ? '' : 'warn-t'} aria-live="polite">
            {p.hits.busy
              ? '…'
              : list.length
                ? `${here < 0 ? '–' : num(here + 1)} / ${num(list.length)}${p.hits.more ? '+' : ''}`
                : t('沒有', 'none')}
            {p.hits.but && (
              <span class="warn-t" title={p.hits.but}>
                {' '}
                *
              </span>
            )}
          </span>
          <Btn label="‹" title={t('上一個', 'Previous')} disabled={!list.length} onClick={() => go(true)} />
          <Btn label="›" title={t('下一個', 'Next')} disabled={!list.length} onClick={() => go(false)} />
        </>
      )}
    </span>
  )
}
/** Sum, average and count of the selected cells. */
export function summarize(p: Pick<GridProps, 'row' | 'columns'>, s: Range | null): string {
  if (!s || (s.r0 === s.r1 && s.c0 === s.c1)) return ''
  let n = 0,
    k = 0,
    sum = 0,
    min = Infinity,
    max = -Infinity
  for (let r = s.r0; r <= Math.min(s.r1, s.r0 + 20000); r++) {
    const row = p.row(r)
    if (row)
      for (let c = s.c0; c <= s.c1; c++) {
        const v = row[c]
        if (v === null || v === undefined) continue
        n++
        const x = p.columns[c]?.kind === 'number' ? Number(v) : NaN
        if (Number.isFinite(x)) {
          k++
          sum += x
          min = Math.min(min, x)
          max = Math.max(max, x)
        }
      }
  }
  const f = (x: number) => String(Number(x.toPrecision(12)))
  return `${t('計數', 'Count')} ${n}${k ? ` · ${t('總和', 'Sum')} ${f(sum)} · ${t('平均', 'Avg')} ${f(sum / k)} · ${t('最小', 'Min')} ${f(min)} · ${t('最大', 'Max')} ${f(max)}` : ''}`
}
