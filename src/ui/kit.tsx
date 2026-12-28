import type { ComponentChildren, JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { clock } from '../shared/clock.ts'
import { num, t } from './i18n.ts'
import { Cell_, toasts, useCell, waits } from './store.ts'

const PATHS: Record<string, string> = {
  db: 'M3 4c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2zM3 4v8c0 1.100 2.200 2 5 2s5-.9 5-2V4M3 8c0 1.100 2.200 2 5 2s5-.9 5-2',
  schema: 'M2 4h4l1.500 2H14v7H2z',
  table: 'M2 3h12v10H2zM2 6.500h12M6.500 6.500V13',
  view: 'M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8zM8 6.200a1.800 1.800 0 100 3.600 1.800 1.800 0 000-3.600z',
  fn: 'M11 2.500c-3-.5-3 2-3.300 5.500S7 14 4.500 13.500M5 7h6',
  seq: 'M3 13V9M8 13V6M13 13V3',
  trig: 'M9 1.500L3.500 9H8l-1 5.500L12.500 7H8z',
  type: 'M3 4V3h10v1M8 3v10M6 13h4',
  key: 'M10.500 2a3.500 3.500 0 00-3.300 4.700L2 12v2h2.500v-1.500H6V11l1.300-1.200A3.500 3.500 0 1010.500 2zM11 5h.01',
  col: 'M5 2.500h6v11H5z',
  idx: 'M3 4h10M3 8h7M3 12h4',
  fk: 'M6.500 9.500l3-3M7 4.500l1.500-1.500a2.800 2.800 0 014 4L11 8.500M9 11.500L7.500 13a2.800 2.800 0 01-4-4L5 7.500',
  right: 'M6 3.500L10.500 8 6 12.500',
  down: 'M3.500 6L8 10.500 12.500 6',
  plus: 'M8 3v10M3 8h10',
  x: 'M4 4l8 8M12 4l-8 8',
  play: 'M5 3l8 5-8 5z',
  stop: 'M4 4h8v8H4z',
  plug: 'M5.500 2v3M10.500 2v3M4 5h8v2.500a4 4 0 01-8 0zM8 11.500V14',
  unplug: 'M5.500 2v3M10.500 2v3M4 5h8v2.500a4 4 0 01-8 0zM8 11.500V14M2 2l12 12',
  refresh: 'M13 8a5 5 0 11-1.500-3.500M13 2v3h-3',
  gear: 'M6.1 3.5L6.3 1.5L9.7 1.5L9.9 3.5L11 4.1L12.7 3.3L14.5 6.3L12.9 7.4L12.9 8.6L14.5 9.7L12.7 12.7L11 11.9L9.9 12.5L9.7 14.5L6.3 14.5L6.1 12.5L5 11.9L3.3 12.7L1.5 9.7L3.1 8.6L3.1 7.4L1.5 6.3L3.3 3.3L5 4.1zM8 5.9a2.1 2.1 0 100 4.2 2.1 2.1 0 000-4.2z',
  trash: 'M3 4.500h10M6 4.500V3h4v1.500M4.500 4.500l.6 9h5.800l.6-9M7 7v4M9 7v4',
  copy: 'M5.500 5.500h8v8h-8zM10.500 5.500v-3h-8v8h3',
  save: 'M8 2v8M4.500 7L8 10.500 11.500 7M3 13.500h10',
  up: 'M8 10.500V2.500M4.500 6L8 2.500 11.500 6M3 13.500h10',
  edit: 'M11 2.500l2.500 2.500L5.500 13H3v-2.500z',
  undo: 'M3 6.500h6.500a3.500 3.500 0 010 7H6M5.500 4L3 6.500 5.500 9',
  redo: 'M13 6.500H6.500a3.500 3.500 0 000 7H10M10.500 4L13 6.500 10.500 9',
  check: 'M3 8.500l3.500 3.500L13 4.500',
  search: 'M7 2.500a4.500 4.500 0 100 9 4.500 4.500 0 000-9zM10.500 10.500L14 14',
  term: 'M2 3h12v10H2zM4.500 6l2 2-2 2M8 10.500h3',
  clock: 'M8 2a6 6 0 100 12A6 6 0 008 2zM8 4.500V8l2.500 1.500',
  graph: 'M2 2.500h4.500v3.500H2zM9.500 10H14v3.500H9.500zM4.200 6v5.800h5.300',
  diff: 'M5 2.500v8M2.500 8L5 10.500 7.500 8M11 13.500v-8M8.500 8L11 5.500 13.500 8',
  wide: 'M2 3h12v10H2zM6 3v10',
  globe: 'M8 2a6 6 0 100 12A6 6 0 008 2zM2 8h12M8 2c-4 4-4 8 0 12M8 2c4 4 4 8 0 12',
  star: 'M8 2.200l1.800 3.700 4 .600-2.900 2.800.700 4L8 11.400l-3.600 1.900.700-4L2.200 6.500l4-.600z',
  side: 'M2 3h12v10H2zM10 3v10',
  filter: 'M2 3h12l-4.500 5.500V13l-3-1.500v-3z',
  lock: 'M4 7.500h8v6H4zM5.500 7.500V5a2.500 2.500 0 015 0v2.500',
  more: 'M3.500 8h.01M8 8h.01M12.500 8h.01',
  sum: 'M12 4.500V3H4l4.500 5L4 13h8v-1.500',
  rows: 'M2 3h12v10H2zM2 6.300h12M2 9.700h12',
  flip: 'M3 5h8M8.500 2.500L11 5 8.500 7.500M13 11H5M7.500 8.500L5 11l2.500 2.500',
  plan: 'M8 2v3M4 11V8h8v3M2.500 11h3v3h-3zM10.500 11h3v3h-3zM6.500 2h3v3h-3z',
  bot: 'M3.500 6h9v7h-9zM8 6V3M6.500 9v1M9.500 9v1M1.500 8.500v2M14.500 8.500v2',
  braces: 'M6 2.500C3.500 2.500 5.500 7 3 8c2.500 1 .5 5.500 3 5.500M10 2.500c2.500 0 .5 4.500 3 5.500-2.500 1-.5 5.500-3 5.500'
}
export function Icon({ n, c }: { n: string; c?: string }) {
  return (
    <svg class="i" viewBox="0 0 16 16" aria-hidden="true" style={c ? { color: c } : undefined}>
      <path d={PATHS[n] ?? PATHS['table']} />
    </svg>
  )
}

/** An icon on its color, or a plain one without. */
export const Tinted = ({ n, color }: { n: string; color: string | undefined }) =>
  color ? (
    <span class="tint" style={{ '--tint': color }}>
      <Icon n={n} />
    </span>
  ) : (
    <Icon n={n} />
  )
const COLORS = ['', '#d64545', '#d98324', '#c2a21a', '#3f9b5f', '#3c7dd1', '#8a5cc7', '#8b8b95']
export const Swatches = ({ value = '', set }: { value: string | undefined; set: (c: string) => void }) => (
  <div class="row">
    {COLORS.map((c) => (
      <button
        type="button"
        key={c}
        aria-label={c || t('無', 'none')}
        aria-pressed={value === c}
        onClick={() => set(c)}
        style={{
          width: 20,
          height: 20,
          borderRadius: 10,
          border: value === c ? '2px solid var(--ring)' : '1px solid var(--line)',
          background: c || 'transparent'
        }}
      />
    ))}
  </div>
)

export function Btn({
  icon,
  label,
  kind = '',
  title,
  on,
  ...p
}: { icon?: string; label?: ComponentChildren; kind?: string; title?: string; on?: boolean } & Omit<
  JSX.IntrinsicElements['button'],
  'label' | 'icon' | 'title'
>) {
  return (
    <button
      type="button"
      {...p}
      class={`btn ${kind} ${label === undefined ? 'icon' : ''} ${on ? 'on' : ''}`}
      title={title}
      aria-label={label === undefined || (typeof label === 'string' && label.length < 2) ? title : undefined}
      aria-pressed={on === undefined ? undefined : on}
    >
      {icon && <Icon n={icon} />}
      {label}
    </button>
  )
}
/** How long it has been at work, once that is a second. */
export function Elapsed({ since }: { since?: number }) {
  const [from] = useState(since ?? Date.now()),
    [now, tick] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => tick(Date.now()), 250)
    return () => clearInterval(id)
  }, [])
  return now - from < 1000 ? null : <span class="dim">{clock(now - from)}</span>
}
export const Spin = () => <span class="spin" role="status" aria-label={t('載入中', 'Loading')} />

// ---- dialogs: alert(), confirm() and prompt() do nothing in plugin frames --
type Dialog = {
  id: number
  leave: (() => Promise<boolean>) | undefined
  render: (close: (v?: unknown) => void) => ComponentChildren
  resolve: (v: any) => void
}
const dialogs = new Cell_<Dialog[]>([])
let next = 0
/**
 * `render` gives one component, which keeps what is typed in its state: it is called again whenever the dialogs are drawn.
 * `leave`: asked before Esc closes it.
 */
export function openDialog<T>(
  render: (close: (v?: T) => void) => ComponentChildren,
  leave?: () => Promise<boolean>
): Promise<T | undefined> {
  return new Promise((resolve) => dialogs.update((l) => [...l, { id: ++next, leave, render: render as Dialog['render'], resolve }]))
}
export function Dialogs() {
  const list = useCell(dialogs)
  return (
    <>
      {list.map((d) => (
        <DialogFrame key={d.id} d={d} />
      ))}
    </>
  )
}
/** Enter that is still held after it closed a dialog would go on in what has the focus next. */
function untilUp(): void {
  const no = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return
      if (!e.repeat) return done()
      e.preventDefault()
      e.stopImmediatePropagation()
    },
    done = () => {
      removeEventListener('keydown', no, true)
      removeEventListener('keyup', done, true)
      removeEventListener('blur', done)
    }
  addEventListener('keydown', no, true)
  addEventListener('keyup', done, true)
  addEventListener('blur', done)
}
function DialogFrame({ d }: { d: Dialog }) {
  const ref = useRef<HTMLDivElement>(null),
    /** Enter was pressed while it was there. */
    pressed = useRef(false),
    /** Enter is down now. */
    down = useRef(false)
  const close = (v?: unknown) => {
    // A button is pressed before the key is up.
    if (down.current) untilUp()
    dialogs.update((l) => l.filter((x) => x !== d))
    d.resolve(v)
  }
  // Before the first paint: a key pressed right after the dialog appears belongs to it.
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const first =
      ref.current?.querySelector<HTMLElement>('[autofocus]') ??
      ref.current?.querySelector<HTMLElement>('.body input, .body select, .body textarea, footer .btn.go, footer .btn')
    ;(first ?? ref.current)?.focus()
    // When the focused control goes away, the keys (Esc above all) would go to the page behind.
    const kept = new MutationObserver(() => {
      if (document.activeElement === document.body && ref.current === [...document.querySelectorAll('.over')].at(-1)) ref.current?.focus()
    })
    kept.observe(ref.current!, { childList: true, subtree: true, attributeFilter: ['disabled'] })
    return () => {
      kept.disconnect()
      before?.focus?.()
    }
  }, [])
  return (
    <div
      class="over"
      ref={ref}
      tabIndex={-1}
      onKeyPress={(e) => {
        // The press that brought it up goes on here, and must not answer it.
        if (e.key === 'Enter' && !pressed.current) e.preventDefault()
      }}
      onKeyDownCapture={(e) => {
        if (e.key === 'Enter') down.current = true
      }}
      onKeyUpCapture={(e) => {
        if (e.key === 'Enter') down.current = false
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.stopPropagation()
          if (d.leave) void d.leave().then((ok) => ok && close())
          else close()
        }
        // Shortcuts of the view behind stay out of reach.
        else e.stopPropagation()
        // The press that closed it would go on in the editor that has the focus next.
        if (e.key === 'Enter' && !dialogs.value.includes(d)) e.preventDefault()
        if (e.key === 'Enter') {
          if (!e.repeat) pressed.current = true
          else if (!pressed.current) e.preventDefault()
        }
        if (e.key === 'Tab') {
          const f = [
            ...ref.current!.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select, textarea, [tabindex="0"]')
          ].filter((x) => x.getClientRects().length)
          const i = f.indexOf(document.activeElement as HTMLElement)
          if (e.shiftKey ? i <= 0 : i === f.length - 1) {
            e.preventDefault()
            f.at(e.shiftKey ? -1 : 0)?.focus()
          }
        }
      }}
    >
      {d.render(close)}
    </div>
  )
}
export function Dlg({
  title,
  width = 460,
  children,
  footer
}: {
  title: string
  width?: number
  children?: ComponentChildren
  footer: ComponentChildren
}) {
  return (
    <div class="dlg" role="dialog" aria-modal="true" aria-label={title} style={{ width }}>
      <header>{title}</header>
      <div class="body">{children}</div>
      <footer>{footer}</footer>
    </div>
  )
}
/** More than anyone reads, and drawing megabytes would freeze the page. */
const SQL_MAX = 20_000
/** On a connection that needs care, what deletes has to be confirmed by its name: every question about deleting takes this. */
export const byName = (ds: { name: string; careful?: boolean } | undefined, danger = true): { type?: string } =>
  danger && ds?.careful ? { type: ds.name } : {}
export async function confirmBox(o: {
  title: string
  text?: ComponentChildren
  sql?: string
  ok: string
  danger?: boolean
  /** Enter says yes. */ enter?: boolean
  /** Has to be typed first. */ type?: string | undefined
  /** Another way out, which counts as a yes once it is done. */
  other?: { label: string; run: () => Promise<boolean> } | undefined
}): Promise<boolean> {
  return !!(await openDialog<boolean>((close) => <Confirm {...o} close={close} />))
}
function Confirm(o: Parameters<typeof confirmBox>[0] & { close: (yes?: boolean) => void }) {
  const { close } = o,
    [typed, setTyped] = useState(''),
    ready = !o.type || typed.trim() === o.type
  return (
    <Dlg
      title={o.title}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} autofocus={!o.enter} />
          {o.other && <Btn kind="line" label={o.other.label} onClick={async () => (await o.other!.run()) && close(true)} />}
          <Btn kind={o.danger ? 'bad' : 'go'} label={o.ok} onClick={() => close(true)} autofocus={!!o.enter} disabled={!ready} />
        </>
      }
    >
      {o.text && <p style={{ margin: '0 0 8px' }}>{o.text}</p>}
      {o.sql && (
        <div class="note" style={{ maxHeight: 260, overflow: 'auto' }}>
          <pre class="code">
            {o.sql.length > SQL_MAX
              ? `${o.sql.slice(0, SQL_MAX)}\n… ${t('還有 {0} 個字元', '{0} more characters', num(o.sql.length - SQL_MAX))}`
              : o.sql}
          </pre>
        </div>
      )}
      {o.type && (
        <label style={{ display: 'block', marginTop: 10 }}>
          {t('這是正式環境。請輸入「{0}」以繼續：', 'This connection needs care. Type “{0}” to go on:', o.type)}
          <input
            class="in"
            style={{ width: '100%', marginTop: 4 }}
            aria-label={t('連線名稱', 'Name of the connection')}
            spellcheck={false}
            value={typed}
            onInput={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing && ready) close(true)
            }}
          />
        </label>
      )}
    </Dlg>
  )
}
interface Question {
  title: string
  label: string
  value?: string
  ok: string
}
export function promptBox(o: Question): Promise<string | undefined> {
  return openDialog((close) => <Prompt {...o} close={close} />)
}
function Prompt(o: Question & { close: (v?: string) => void }) {
  const [v, set] = useState(o.value ?? '')
  return (
    <Dlg
      title={o.title}
      width={380}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => o.close()} />
          <Btn kind="go" label={o.ok} onClick={() => o.close(v)} />
        </>
      }
    >
      <div class="form">
        <label>{o.label}</label>
        <input
          class="in"
          value={v}
          onInput={(e) => set(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) o.close(e.currentTarget.value)
          }}
        />
      </div>
    </Dlg>
  )
}

// ---- menus ---------------------------------------------------------------
export type MenuItem =
  | ({
      label: string
      icon?: string
      key?: string
      disabled?: boolean
      danger?: boolean
      /** One of several, and whether it is the one. */ on?: boolean
    } & ({ run: () => unknown; items?: undefined } | { /** A menu of its own. */ items: MenuItem[] }))
  | null
const menu = new Cell_<{ x: number; y: number; items: MenuItem[]; back: HTMLElement | null } | null>(null)
export function openMenu(e: { clientX: number; clientY: number; preventDefault(): void }, items: MenuItem[], at?: HTMLElement): void {
  e.preventDefault()
  const r = at?.getBoundingClientRect()
  menu.set({ x: r ? r.left : e.clientX, y: r ? r.bottom + 2 : e.clientY, items, back: document.activeElement as HTMLElement | null })
}
export function Menu({ onError }: { onError: (e: unknown) => void }) {
  const m = useCell(menu)
  useLayoutEffect(() => {
    if (!m) return
    const off = (e: Event) => {
      if (!(e.target as Element).closest?.('.menu')) menu.set(null)
    }
    const blur = () => menu.set(null)
    addEventListener('pointerdown', off, true)
    addEventListener('blur', blur)
    return () => {
      removeEventListener('pointerdown', off, true)
      removeEventListener('blur', blur)
    }
  }, [m])
  if (!m) return null
  const close = () => {
    menu.set(null)
    m.back?.focus()
  }
  const run = (f: () => unknown) => {
    close()
    try {
      const r = f()
      if (r instanceof Promise) r.catch(onError)
    } catch (e) {
      onError(e)
    }
  }
  return <Items items={m.items} at={{ left: m.x, right: m.x, top: m.y, bottom: m.y }} run={run} close={close} />
}
interface Spot {
  left: number
  right: number
  top: number
  bottom: number
}
function Items({
  items: all,
  at,
  still,
  run,
  close
}: {
  items: MenuItem[]
  /** The entry it belongs to, or a point. */
  at: Spot
  /** Opened by pointing at it, so the focus stays where it was. */
  still?: boolean
  run: (f: () => unknown) => void
  close: () => void
}) {
  const ref = useRef<HTMLDivElement>(null),
    ghost = useRef<HTMLDivElement>(null),
    [sub, setSub] = useState<{ i: number; still: boolean; at: Spot }>()
  const buttons = () => [...ref.current!.querySelectorAll<HTMLElement>(':scope > button:not(:disabled)')]
  useLayoutEffect(() => {
    setSub(undefined)
    const { style } = ref.current!,
      size = (max?: number) => {
        style.maxWidth = max === undefined ? '' : `${max}px`
        style.minWidth = max === undefined ? '' : '0px'
        return ref.current!.getBoundingClientRect()
      }
    // Near the right edge it would be measured narrower than it gets.
    style.left = '0px'
    let b = size(),
      left: number,
      top = at.top
    if (at.left === at.right) {
      const more = ghost.current?.offsetWidth ?? 0
      left = Math.max(4, Math.min(at.left, innerWidth - b.width - 6))
      // Room for a menu beside it is kept from the start: moved later, it would slip away under the pointer.
      if (more && left + b.width + more > innerWidth - 4 && left - more < 4) {
        if (b.width + more > innerWidth - 8) b = size(Math.max(120, Math.min(b.width, innerWidth - 8 - Math.min(more, 100))))
        left = Math.max(4, innerWidth - 4 - b.width - more)
      }
    } else {
      const room = innerWidth - 4 - at.right,
        beside = [at.right, at.left - b.width].find((x) => x >= 4 && x + b.width <= innerWidth - 4)
      left = beside ?? at.right
      top -= 5
      // Long names take more lines: it covers neither the other entries nor what is under the pointer.
      if (beside === undefined && room >= 80) b = size(room)
      else if (beside === undefined) {
        left = Math.max(4, Math.min(at.left, innerWidth - b.width - 6))
        top = at.bottom + b.height > innerHeight ? at.top - b.height : at.bottom
      }
    }
    style.left = `${left}px`
    style.top = `${Math.max(4, Math.min(top, innerHeight - b.height - 6))}px`
    if (!still) buttons()[0]?.focus()
  }, [all])
  const items = all.filter((x, i, a) => x || (i > 0 && a[i - 1] && i < a.length - 1)),
    open = (i: number, e: Element, still: boolean) => {
      const r = e.getBoundingClientRect()
      setSub({ i, still, at: r })
    },
    inner = sub && items[sub.i]?.items,
    face = (x: MenuItem & object) => (
      <>
        {x.icon ? <Icon n={x.icon} /> : <span style={{ width: 14, flex: 'none' }} />}
        {x.label}
        {(x.key || x.items) && <span class="k">{x.items ? <Icon n="right" /> : x.key}</span>}
      </>
    )
  return (
    <div
      class="menu"
      role="menu"
      ref={ref}
      style={{ left: 0, top: 0 }}
      onKeyDown={(e) => {
        const f = buttons(),
          on = document.activeElement as HTMLElement,
          i = f.indexOf(on)
        if (e.key === 'ArrowDown') f[(i + 1) % f.length]?.focus()
        else if (e.key === 'ArrowUp') f[(i - 1 + f.length) % f.length]?.focus()
        else if (e.key === 'ArrowRight' && on.ariaHasPopup) on.click()
        else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && inner) {
          ref.current!.querySelectorAll<HTMLElement>(':scope > button')[items.slice(0, sub.i).filter(Boolean).length]?.focus()
          setSub(undefined)
        } else if (e.key === 'Escape') close()
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {items.map((x, i) =>
        x ? (
          <button
            type="button"
            key={i}
            role={x.on === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={x.on}
            class={x.danger ? 'bad' : sub?.i === i ? 'on' : ''}
            disabled={x.disabled}
            aria-haspopup={x.items ? 'menu' : undefined}
            aria-expanded={x.items ? sub?.i === i : undefined}
            // Not when it is entered: a menu that finds no room is moved, and then it is the menu that came under the pointer.
            onMouseMove={(e) => sub?.i !== i && (x.items ? open(i, e.currentTarget, true) : setSub(undefined))}
            onClick={(e) => (x.items ? open(i, e.currentTarget, false) : run(x.run))}
          >
            {face(x)}
          </button>
        ) : (
          <hr key={i} />
        )
      )}
      {at.left === at.right && items.some((x) => x?.items) && (
        <div class="ghost" ref={ghost} aria-hidden="true">
          {items.flatMap((x) => x?.items ?? []).map((x, i) => x && <div key={i}>{face(x)}</div>)}
        </div>
      )}
      {inner && <Items key={`${sub.i} ${sub.still}`} items={inner} at={sub.at} still={sub.still} run={run} close={close} />}
    </div>
  )
}
/** Help that keeps out of the way: a mark, and its text while it is pointed at or focused. */
export function Hint({ text, warn }: { text: string; warn?: boolean }) {
  const [at, setAt] = useState<Record<string, number>>(),
    show = (e: Event) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
      setAt({
        left: Math.max(8, Math.min(r.left - 8, innerWidth - 288)),
        ...(r.bottom > innerHeight * 0.65 ? { bottom: innerHeight - r.top + 6 } : { top: r.bottom + 6 })
      })
    },
    hide = () => setAt(undefined)
  return (
    <span
      class={`hint ${warn ? 'warn-t' : ''}`}
      role="img"
      aria-label={text}
      tabIndex={0}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      !
      {at && (
        <span class="hint-text" style={at}>
          {text}
        </span>
      )}
    </span>
  )
}
/** Ticks some of a list, or all of it by ticking none. The last one stays, so that a slip does not turn into everything. */
export function Picks({
  label,
  all,
  items,
  value,
  onChange
}: {
  label: string
  all: string
  /** `fixed`: always part of the choice. */
  items: { key: string; name: string; note?: string; fixed?: boolean }[]
  value: string[] | undefined
  onChange: (keys: string[]) => void
}) {
  return (
    <div class="picks" role="group" aria-label={label}>
      <label class="chk">
        <input type="checkbox" checked={!value} disabled={!value} onChange={() => onChange([])} />
        {all}
      </label>
      {items.map((x) => {
        const on = !!value && (!!x.fixed || value.includes(x.key))
        return (
          <label class="chk" key={x.key}>
            <input
              type="checkbox"
              checked={on}
              disabled={on && (x.fixed || value!.length === 1)}
              onChange={() => onChange(on ? value!.filter((k) => k !== x.key) : [...(value ?? []), x.key])}
            />
            {x.name}
            {x.note && <span class="dim">{x.note}</span>}
          </label>
        )
      })}
    </div>
  )
}
export function Toasts() {
  return (
    <div class="toasts" aria-live="polite">
      {useCell(waits).map((x) => (
        <div key={x.id} class="toast wait">
          <Spin />
          {x.text}
          <Btn
            icon={x.last ? 'unplug' : 'stop'}
            kind="warn"
            label={x.last ? t('中斷連線', 'Disconnect') : t('停止', 'Stop')}
            onClick={x.stop}
          />
        </div>
      ))}
      {useCell(toasts).map((x) => (
        <div key={x.id} class={`toast ${x.tone}`} onClick={() => toasts.update((l) => l.filter((y) => y !== x))}>
          {x.text}
        </div>
      ))}
    </div>
  )
}

/** Drags a boundary; calls back with the pointer's movement. */
export function drag(e: PointerEvent, move: (dx: number, dy: number) => void, end?: () => void): void {
  e.preventDefault()
  const el = e.currentTarget as HTMLElement,
    x = e.clientX,
    y = e.clientY
  el.setPointerCapture(e.pointerId)
  const on = (m: PointerEvent) => move(m.clientX - x, m.clientY - y)
  el.addEventListener('pointermove', on)
  const stop = () => {
    el.removeEventListener('pointermove', on)
    el.removeEventListener('lostpointercapture', stop)
    end?.()
  }
  el.addEventListener('lostpointercapture', stop)
}
export const mac = /Mac/i.test(navigator.platform)
export const mod = mac ? '⌘' : 'Ctrl+'
