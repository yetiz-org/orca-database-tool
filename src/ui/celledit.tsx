import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { enumValues } from '../shared/filters.ts'
import type { Cell, Column } from '../shared/types.ts'
import { t, tag } from './i18n.ts'
import { Btn, mac } from './kit.tsx'

/** The values a cell can have, where there are only some. */
export interface Choices {
  list: string[]
  /** It can be empty as well. */ nul: boolean
}
export function choicesOf(c: Column, enums: Record<string, string[]>, nul: boolean): Choices | undefined {
  const list = enums[c.name] ?? enumValues(c.type) ?? (c.kind === 'bool' ? ['true', 'false'] : undefined)
  return list && { list, nul }
}
const two = (n: number) => String(n).padStart(2, '0')
const dayOf = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
export const hasDay = (c: Column): boolean => c.kind === 'date' && /date|timestamp/i.test(c.type)
/** With the day put in the place of the one there is; the time, its fractions and its zone stay. */
export const withDay = (text: string, day: string): string => (/^\d{4}-\d\d-\d\d/.test(text) ? day + text.slice(10) : day)
/** This moment, as the column would write it. */
export function nowFor(type: string, d = new Date()): string {
  if (/^date$/i.test(type)) return dayOf(d)
  const away = -d.getTimezoneOffset(),
    zone = `${away < 0 ? '-' : '+'}${two(Math.floor(Math.abs(away) / 60))}:${two(Math.abs(away) % 60)}`
  return `${dayOf(d)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${/with (local )?time zone|timestamptz|datetimeoffset/i.test(type) ? zone : ''}`
}

/** What a cell is typed in, with a list of its values or a calendar below. */
export function CellEditor(p: {
  column: Column
  first: string
  /** A key that began it has replaced the value. */ fresh: boolean
  choices?: Choices | undefined
  /** How many cells get the value. */ many: number
  at: { left: number; top: number; width: number }
  /** There is no room below. */ above: boolean
  change: (text: string) => void
  /** Ends it: with the text typed, or with a value that was picked. */
  done: (dr: number, dc: number, picked?: { value: Cell }) => void
  leave: () => void
}) {
  const [text, setText] = useState(p.first),
    [typed, setTyped] = useState(p.fresh),
    box = useRef<HTMLTextAreaElement>(null),
    list = useMemo(() => {
      if (!p.choices) return []
      const l: { label: string; value: Cell }[] = p.choices.list.map((x) => ({ label: x, value: x })),
        want = text.toLowerCase(),
        some = typed && want ? l.filter((x) => x.label.toLowerCase().includes(want)) : l
      // The value itself, then what begins with it, then what only has it somewhere.
      const rank = (x: { label: string }) => (x.label.toLowerCase() === want ? 0 : x.label.toLowerCase().startsWith(want) ? 1 : 2)
      if (typed) some.sort((a, b) => rank(a) - rank(b))
      return [...some, ...(p.choices.nul && !(typed && want) ? [{ label: 'NULL', value: null }] : [])]
    }, [text, typed, p.choices]),
    [on, setOn] = useState(-1)
  // Before the next key can arrive, or it would go to the grid and be lost.
  useLayoutEffect(() => {
    const el = box.current!
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  useEffect(() => {
    setOn(typed && text ? (list.length ? 0 : -1) : list.findIndex((x) => x.value !== null && x.label === text))
  }, [list])
  const put = (s: string) => {
    setText(s)
    setTyped(true)
    p.change(s)
  }
  const tall = text.includes('\n') || text.length > 60,
    day = hasDay(p.column),
    h = tall ? 96 : 25,
    below = p.choices || day || p.many > 1
  return (
    <>
      <textarea
        class="ed"
        ref={box}
        value={text}
        style={{ left: p.at.left, top: p.at.top, width: Math.max(p.at.width, 160), height: h, lineHeight: tall ? '18px' : '20px' }}
        onInput={(e) => put(e.currentTarget.value)}
        onBlur={() => p.done(0, 0)}
        onKeyDown={(e) => {
          if (!e.isComposing && e.key === 'Enter' && (mac ? e.metaKey : e.ctrlKey)) return p.done(0, 0)
          e.stopPropagation()
          if (e.isComposing) return
          const pick = list[on] && (typed || list[on]!.label !== p.first) ? { value: list[on]!.value } : undefined
          if (e.key === 'Enter' && !e.shiftKey && !e.altKey) p.done(1, 0, pick)
          else if (e.key === 'Tab') p.done(0, e.shiftKey ? -1 : 1, pick)
          else if (e.key === 'Escape') p.leave()
          else if (list.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            setOn((i) => (i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + list.length) % list.length)
          } else return
          e.preventDefault()
        }}
      />
      {below && (
        <div
          class="edpop"
          style={{ left: p.at.left, ...(p.above ? { top: p.at.top - 4, transform: 'translateY(-100%)' } : { top: p.at.top + h + 3 }) }}
          // The focus stays in the text, or leaving it would end the edit.
          onPointerDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {p.many > 1 && <div class="dim edmany">{t('套用到選取的 {0} 格', 'For the {0} selected cells', p.many)}</div>}
          {p.choices && (
            <div role="listbox" aria-label={t('可用的值', 'Values')} class="edlist">
              {list.map((x, i) => (
                <div
                  key={x.label + (x.value === null)}
                  role="option"
                  aria-selected={i === on}
                  class={`${i === on ? 'on' : ''} ${x.value === null ? 'null' : ''}`}
                  ref={(el) => {
                    if (i === on) el?.scrollIntoView({ block: 'nearest' })
                  }}
                  onClick={() => p.done(0, 0, { value: x.value })}
                >
                  {x.label || t('（空字串）', '(empty)')}
                </div>
              ))}
              {!list.length && <div class="dim">{t('沒有符合的值', 'No such value')}</div>}
            </div>
          )}
          {day && !p.choices && (
            <Calendar
              text={text}
              type={p.column.type}
              set={(s) => {
                put(s)
                box.current?.focus()
              }}
            />
          )}
        </div>
      )}
    </>
  )
}

function Calendar({ text, type, set }: { text: string; type: string; set: (s: string) => void }) {
  const at = /^(\d{4})-(\d\d)-(\d\d)/.exec(text),
    today = dayOf(new Date()),
    [month, setMonth] = useState(
      () => (at ? [Number(at[1]), Number(at[2]) - 1] : [new Date().getFullYear(), new Date().getMonth()]) as [number, number]
    )
  useEffect(() => {
    if (at && Number(at[2]) >= 1 && Number(at[2]) <= 12) setMonth([Number(at[1]), Number(at[2]) - 1])
  }, [at?.[0]])
  const go = (n: number) =>
      setMonth(([y, m]) => {
        const k = y * 12 + m + n
        return [Math.floor(k / 12), ((k % 12) + 12) % 12]
      }),
    // Years below 100 would be taken for those of the last century.
    first = new Date(2000, month[1], 1)
  first.setFullYear(month[0])
  const days = Array.from({ length: 42 }, (_, i) => {
      const d = new Date(first)
      d.setDate(1 - first.getDay() + i)
      return d
    }),
    lang = tag()
  return (
    <div class="cal">
      <div class="calhead">
        <Btn label="«" title={t('前一年', 'Previous year')} onClick={() => go(-12)} />
        <Btn label="‹" title={t('上個月', 'Previous month')} onClick={() => go(-1)} />
        <span aria-live="polite">{first.toLocaleDateString(lang, { year: 'numeric', month: 'long' })}</span>
        <Btn label="›" title={t('下個月', 'Next month')} onClick={() => go(1)} />
        <Btn label="»" title={t('後一年', 'Next year')} onClick={() => go(12)} />
      </div>
      <div class="caldays">
        {days.slice(0, 7).map((d) => (
          <span class="dim" key={d.getDay()}>
            {d.toLocaleDateString(lang, { weekday: 'narrow' })}
          </span>
        ))}
        {days.map((d) => {
          const day = dayOf(d)
          return (
            <button
              type="button"
              tabIndex={-1}
              key={day}
              title={day}
              class={`${d.getMonth() === month[1] ? '' : 'dim'} ${day === at?.[0] ? 'on' : ''} ${day === today ? 'now' : ''}`}
              onClick={() => set(withDay(text, day))}
            >
              {d.getDate()}
            </button>
          )
        })}
      </div>
      <Btn label={/^date$/i.test(type) ? t('今天', 'Today') : t('現在', 'Now')} onClick={() => set(nowFor(type))} />
    </div>
  )
}
