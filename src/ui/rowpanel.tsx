import { useEffect, useRef, useState } from 'preact/hooks'
import type { Cell, Column } from '../shared/types.ts'
import { copyText, host } from './api.ts'
import { t } from './i18n.ts'
import { Btn, drag, mac } from './kit.tsx'
import { Cell_, failed, toast, useCell } from './store.ts'
import { SHOW_MAX, pretty } from './value.tsx'

/** Beside every grid, or beside none. */
export const panel = new Cell_({ on: false, w: 300 })
void host.storage.get('rowPanel').then(
  (x) => x && panel.set({ ...panel.value, ...(x as object) }),
  () => {}
)
const keep = (p: Partial<typeof panel.value>) => {
  panel.set({ ...panel.value, ...p })
}
const store = () => void host.storage.set('rowPanel', panel.value).catch(() => {})
export const togglePanel = (): void => {
  keep({ on: !panel.value.on })
  store()
}
export function PanelButton() {
  const { on } = useCell(panel)
  return <Btn icon="side" title={`${t('值與列面板', 'Value and row panel')} (F4)`} on={on} onClick={togglePanel} />
}

/** The whole value of the cell that is picked, and its row field by field. */
export function RowPanel(p: {
  columns: Column[]
  hidden?: Set<string>
  row: Cell[] | undefined
  at: { r: number; c: number } | null
  full: (r: number, c: number) => Promise<Cell>
  editable?: ((r: number, c: number) => boolean) | undefined
  set?: ((r: number, c: number, v: Cell) => void) | undefined
  go: (c: number) => void
}) {
  const { w } = useCell(panel),
    { at, row } = p,
    c = at && p.columns[at.c]
  return (
    <aside class="rowpanel" style={{ width: w }} aria-label={t('值與列面板', 'Value and row panel')}>
      <div
        class="grip"
        onPointerDown={(e) => {
          const w0 = panel.value.w
          drag(e, (dx) => keep({ w: Math.min(Math.max(180, w0 - dx), Math.max(180, innerWidth * 0.6)) }), store)
        }}
      />
      {!at || !c || !row ? (
        <p class="dim">{t('選一格，這裡會顯示完整的值和整列內容。', 'Pick a cell to see all of its value and its row.')}</p>
      ) : (
        <>
          <Value
            key={`${at.r},${at.c},${typeof row[at.c]}${row[at.c]}`}
            c={c}
            short={row[at.c] ?? null}
            read={() => p.full(at.r, at.c)}
            set={p.editable?.(at.r, at.c) && p.set ? (v) => p.set!(at.r, at.c, v) : undefined}
          />
          <div class="fields" role="list" aria-label={t('這一列', 'This row')}>
            {p.columns.map((x, i) =>
              p.hidden?.has(x.name) ? null : (
                <button type="button" role="listitem" key={i} class={i === at.c ? 'on' : ''} title={x.type} onClick={() => p.go(i)}>
                  <span class="dim">{x.name}</span>
                  <span class={row[i] === null || row[i] === undefined ? 'null' : 'mono'}>
                    {row[i] === null || row[i] === undefined ? 'NULL' : String(row[i]).slice(0, 200)}
                  </span>
                </button>
              )
            )}
          </div>
        </>
      )}
    </aside>
  )
}
function Value({ c, short, read, set }: { c: Column; short: Cell; read: () => Promise<Cell>; set: ((v: Cell) => void) | undefined }) {
  const show = (v: Cell) => (v === null ? '' : String(v).length > SHOW_MAX ? String(v) : pretty(String(v), c)),
    [now, setNow] = useState({ value: short, first: show(short), whole: typeof short !== 'string' }),
    [text, setText] = useState(now.first),
    typed = useRef(text)
  typed.current = text
  useEffect(() => {
    if (now.whole) return
    let live = true
    read().then(
      (value) => {
        if (!live) return
        const first = show(value)
        setNow({ value, first, whole: true })
        // What was typed meanwhile stays.
        if (typed.current === now.first) setText(first)
      },
      (e) => live && failed(e)
    )
    return () => {
      live = false
    }
  }, [])
  const long = now.first.length > SHOW_MAX,
    can = !!set && now.whole && !long,
    changed = text !== now.first,
    sent = useRef<string>(),
    // Losing the focus and going away may both follow one press, and it is one edit.
    apply = () => {
      if (!can || !changed || text === sent.current) return
      sent.current = text
      set!(text)
    },
    last = useRef(apply)
  last.current = apply
  // Another cell was picked, which takes this away before it hears that it lost the focus.
  useEffect(() => () => last.current(), [])
  return (
    <div class="val">
      <div class="chk">
        <b title={c.type}>{c.name}</b>
        <span class="dim">{c.type}</span>
        <span class="sp" />
        <Btn
          icon="copy"
          title={t('複製', 'Copy')}
          disabled={!now.whole}
          onClick={() => {
            if (copyText(now.value === null ? '' : String(now.value))) toast(t('已複製', 'Copied'))
          }}
        />
        {set && <Btn label="NULL" title={t('設為 NULL', 'Set NULL')} disabled={now.value === null} onClick={() => set(null)} />}
      </div>
      <textarea
        class="in mono"
        aria-label={t('完整的值', 'The whole value')}
        spellcheck={false}
        readOnly={!can}
        placeholder={now.value === null ? 'NULL' : ''}
        value={long ? text.slice(0, 5000) : text}
        onInput={(e) => setText(e.currentTarget.value)}
        onBlur={apply}
        onKeyDown={(e) => {
          if (e.isComposing) return
          if (e.key === 'Escape' && changed) {
            e.stopPropagation()
            setText(now.first)
          } else if (e.key === 'Enter' && (mac ? e.metaKey : e.ctrlKey)) apply()
        }}
      />
      {long && (
        <p class="dim">
          {t('內容很長，這裡只顯示開頭；複製仍是完整內容。', 'This is long: only its start is shown; copying takes all of it.')}
        </p>
      )}
    </div>
  )
}
