import { useEffect, useId, useRef, useState } from 'preact/hooks'
import { type Finding, lintPart } from '../shared/lint.ts'
import { type Suggestions, suggest } from '../shared/suggest.ts'
import type { DbKind } from '../shared/types.ts'
import { SAY } from './editor.tsx'
import { t } from './i18n.ts'
import { mac } from './kit.tsx'

/** The filter or the order of a table: a list below it offers the columns while it is typed, and likely mistakes are marked. The focus never leaves the line. */
export function QueryLine(p: {
  kind: DbKind
  table: string
  part: 'where' | 'order'
  /** None while they are not known. */ columns: string[]
  value: string
  set: (text: string) => void
  run: () => void
  /** Another list for the arrow down, where there is one. */ onDown?: ((e: KeyboardEvent) => void) | undefined
}) {
  const box = useRef<HTMLInputElement>(null),
    id = useId(),
    taking = useRef(false),
    /** `on`: the one the arrows went to, or -1 as long as they went nowhere. */
    [open, setOpen] = useState<Suggestions & { on: number }>(),
    [found, setFound] = useState<Finding[]>([]),
    /** What was found is told below the line, until the query runs: the rows matter then. */
    [told, setTold] = useState(false),
    [focus, setFocus] = useState(false),
    [, redraw] = useState(0)
  useEffect(() => {
    setFound([])
    // Not while somebody is in the middle of a word.
    const id = setTimeout(() => {
      setFound(lintPart(p.kind, p.table, p.columns, p.part, p.value))
    }, 700)
    return () => clearTimeout(id)
    // A page that is read again has the same columns in another list.
  }, [p.kind, p.table, p.columns.join('\0'), p.part, p.value])
  /** Where a place in the text is seen, from the left of the line. */
  const seen = (at: number) => {
      const el = box.current!,
        pen = document.createElement('canvas').getContext('2d')!
      pen.font = getComputedStyle(el).font
      return pen.measureText(el.value.slice(0, at)).width - el.scrollLeft
    },
    /** Below a place in the text, as far as there is room. */
    below = (at: number) => {
      const el = box.current!,
        left = el.parentElement!.offsetLeft + Math.max(0, Math.min(seen(at), el.offsetWidth - 170))
      return { left, maxWidth: `min(340px, calc(100% - ${left}px))` }
    }
  const close = () => setOpen(undefined),
    show = (asked: boolean) => {
      const el = box.current!,
        at = el.selectionStart ?? 0,
        s = el.selectionEnd === at ? suggest({ ...p, asked }, el.value, at) : undefined
      if (!s) return close()
      setOpen({ ...s, on: -1 })
    },
    take = (i: number) => {
      const el = box.current!
      el.setSelectionRange(open!.from, open!.to)
      close()
      // As if it was typed, so that it can be undone.
      taking.current = true
      document.execCommand('insertText', false, open!.list[i]!.text)
      taking.current = false
    },
    tells = told && focus && !open && found.length > 0
  return (
    <>
      <span class="line">
        <input
          ref={box}
          value={p.value}
          spellcheck={false}
          autocomplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={!!open}
          aria-invalid={found.length > 0}
          {...(open ? { 'aria-controls': id, ...(open.on < 0 ? {} : { 'aria-activedescendant': `${id}-${open.on}` }) } : {})}
          onInput={(e) => {
            p.set(e.currentTarget.value)
            setTold(true)
            // Not for what was pasted, nor for each step of an input method.
            if (!taking.current && !e.isComposing && (e.inputType === 'insertText' || (open && e.inputType === 'deleteContentBackward'))) show(false)
            else close()
          }}
          // Written like the others, Preact would listen for a name that no event has.
          {...{ oncompositionend: () => show(false) }}
          onFocus={() => setFocus(true)}
          onBlur={() => {
            setFocus(false)
            close()
          }}
          onScroll={() => redraw((n) => n + 1)}
          onPointerDown={close}
          // The list opens with the keys of the console.
          onKeyDown={(e) => {
            if (e.isComposing) return
            const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey,
              // Enter runs what is written, unless one was chosen: nobody can tell whether a name is only begun.
              pick = !open || !plain ? -1 : e.key === 'Tab' ? Math.max(open.on, 0) : e.key === 'Enter' ? open.on : -1
            if (open && plain && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              const n = open.list.length
              setOpen({ ...open, on: e.key === 'ArrowDown' ? (open.on + 1) % n : (open.on > 0 ? open.on : n) - 1 })
            } else if (pick >= 0 && open!.list[pick]!.text !== e.currentTarget.value.slice(open!.from, open!.to)) take(pick)
            else if (open && e.key === 'Escape') close()
            else if (e.key === 'Enter') {
              e.stopPropagation()
              close()
              setTold(false)
              return p.run()
            } else if ((e.key === ' ' && e.ctrlKey) || (mac && e.altKey && /^(KeyI|Backquote)$/.test(e.code))) show(true)
            else if (e.key === 'ArrowDown') p.onDown ? p.onDown(e) : show(true)
            else {
              if (/^(Arrow|Home|End)/.test(e.key)) close()
              return
            }
            e.preventDefault()
            e.stopPropagation()
          }}
        />
        {found.map((f) => (
          <i key={f.from} class={`mark ${f.serious ? 'bad' : ''}`} style={{ left: seen(f.from), width: seen(f.to) - seen(f.from) }} />
        ))}
      </span>
      {tells && (
        <div class="edpop said" role="status" style={below(found[0]!.from)}>
          {found.map((f) => (
            <div key={f.from}>{SAY[f.rule](f.names)}</div>
          ))}
        </div>
      )}
      {open && (
        // The focus stays in the line, or leaving it would close this.
        <div class="edpop" style={below(open.from)} onMouseDown={(e) => e.preventDefault()}>
          <div role="listbox" id={id} aria-label={t('欄位', 'Columns')} class="edlist">
            {open.list.map((x, i) => (
              <div
                key={x.name}
                id={`${id}-${i}`}
                role="option"
                aria-selected={i === open.on}
                class={i === open.on ? 'on' : ''}
                ref={(el) => {
                  if (i === open.on) el?.scrollIntoView({ block: 'nearest' })
                }}
                onClick={() => take(i)}
              >
                {x.name}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
