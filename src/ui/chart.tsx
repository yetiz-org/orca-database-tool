import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { type Dot, type Sum, dots, ticks } from '../shared/chart.ts'
import type { Cell, Column } from '../shared/types.ts'
import { host } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, openDialog } from './kit.tsx'
import { failed, toast } from './store.ts'

const BARS = 60,
  W = 860,
  H = 400,
  L = 64,
  R = 16,
  TOP = 22,
  B = 46
const say = (n: number) =>
    Math.abs(n) >= 1e15 || (n !== 0 && Math.abs(n) < 1e-4) ? n.toExponential(3) : Number(n.toFixed(6)).toLocaleString(),
  short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const axis = (n: number, big: boolean) =>
  big ? Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(n) : say(n)

/** One column of a result against another. The rows themselves stay in the grid behind. */
export function chartDialog(columns: Column[], rows: Cell[][], cut: boolean): Promise<unknown> {
  return openDialog((close) => <Chart columns={columns} rows={rows} cut={cut} close={() => close()} />)
}
function Chart({ columns, rows, cut, close }: { columns: Column[]; rows: Cell[][]; cut: boolean; close: () => void }) {
  const nums = columns.map((_, i) => i).filter((i) => columns[i]!.kind === 'number' || rows.some((r) => typeof r[i] === 'number')),
    first = nums.find((i) => i > 0) ?? nums[0] ?? 0
  const [x, setX] = useState(columns.findIndex((_, i) => i !== first) < 0 ? 0 : columns.findIndex((_, i) => i !== first)),
    [y, setY] = useState(first),
    [how, setHow] = useState<Sum>(nums.length ? 'none' : 'count'),
    [type, setType] = useState<'bar' | 'line' | ''>(''),
    [on, setOn] = useState(-1),
    svg = useRef<SVGSVGElement>(null)
  const all = useMemo(() => dots(rows, x, y, how), [rows, x, y, how]),
    kind = type || (columns[x]!.kind === 'date' || all.length > BARS ? 'line' : 'bar'),
    list = kind === 'bar' ? all.slice(0, BARS) : all
  useEffect(() => setOn(-1), [x, y, how, type])
  const save = async () => {
    try {
      const s = svg.current!.cloneNode(true) as SVGSVGElement,
        css = getComputedStyle(svg.current!)
      for (const [k, v] of Object.entries({ xmlns: 'http://www.w3.org/2000/svg', width: String(W), height: String(H) }))
        s.setAttribute(k, v)
      let text = s.outerHTML
      for (const v of ['--mark', '--line', '--dim', '--fg', '--bg']) text = text.replaceAll(`var(${v})`, css.getPropertyValue(v).trim())
      const r = await host.files!.saveAs({ suggestedName: 'chart.svg', mimeType: 'image/svg+xml', data: text })
      if (r.status === 'saved') toast(t('已儲存', 'Saved'))
    } catch (e) {
      failed(e)
    }
  }
  const pick = (label: string, v: number, set: (n: number) => void, l: number[]) => (
    <label class="chk">
      {label}
      <select class="sel" aria-label={label} value={v} onChange={(e) => set(Number(e.currentTarget.value))}>
        {l.map((i) => (
          <option key={i} value={i}>
            {columns[i]!.name}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <Dlg
      title={t('圖表', 'Chart')}
      width={920}
      footer={
        <>
          <span class="sp dim">
            {kind === 'bar' && all.length > BARS
              ? t(`只畫前 ${BARS} 項，共 ${all.length.toLocaleString()} 項`, `First ${BARS} of ${all.length.toLocaleString()}`)
              : cut
                ? t('只包含已取得的資料列', 'Only the rows that were read')
                : `${all.length.toLocaleString()} ${t('個點', 'points')}`}{' '}
            · {t('依結果的順序排列', 'in the order of the result')}
          </span>
          {host.files && <Btn kind="line" icon="save" label={t('存成 SVG…', 'Save as SVG…')} disabled={!list.length} onClick={save} />}
          <Btn kind="line" label={t('關閉', 'Close')} onClick={close} />
        </>
      }
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginBottom: 8 }}>
        {pick(
          t('橫軸', 'X axis'),
          x,
          setX,
          columns.map((_, i) => i)
        )}
        {how !== 'count' && pick(t('數值', 'Value'), y, setY, nums)}
        <label class="chk">
          {t('相同的橫軸值', 'Same X')}
          <select class="sel" aria-label={t('相同的橫軸值', 'Same X')} value={how} onChange={(e) => setHow(e.currentTarget.value as Sum)}>
            {nums.length > 0 && (
              <>
                <option value="none">{t('分開畫', 'separate')}</option>
                <option value="sum">{t('加總', 'sum')}</option>
                <option value="avg">{t('平均', 'average')}</option>
              </>
            )}
            <option value="count">{t('計算列數', 'count rows')}</option>
          </select>
        </label>
        <label class="chk">
          {t('圖形', 'Shape')}
          <select class="sel" aria-label={t('圖形', 'Shape')} value={kind} onChange={(e) => setType(e.currentTarget.value as 'bar')}>
            <option value="bar">{t('長條圖', 'bars')}</option>
            <option value="line">{t('折線圖', 'line')}</option>
          </select>
        </label>
      </div>
      {list.length ? (
        <Plot
          svg={svg}
          list={list}
          bar={kind === 'bar'}
          on={on}
          setOn={setOn}
          title={
            how === 'count'
              ? t(`各 ${columns[x]!.name} 的列數`, `Rows by ${columns[x]!.name}`)
              : `${columns[y]!.name}${how === 'sum' ? t('（加總）', ' (sum)') : how === 'avg' ? t('（平均）', ' (average)') : ''} · ${columns[x]!.name}`
          }
        />
      ) : (
        <div class="empty">
          <p>{t('這一欄沒有數值可畫', 'This column has no numbers to draw')}</p>
        </div>
      )}
    </Dlg>
  )
}
function Plot({
  svg,
  list,
  bar,
  on,
  setOn,
  title
}: {
  svg: { current: SVGSVGElement | null }
  list: Dot[]
  bar: boolean
  on: number
  setOn: (n: number) => void
  title: string
}) {
  let min = Infinity,
    max = -Infinity
  for (const p of list) {
    if (p.y < min) min = p.y
    if (p.y > max) max = p.y
  }
  const tk = ticks(min, max, bar),
    lo = tk[0]!,
    hi = tk.at(-1)!,
    big = Math.max(Math.abs(lo), Math.abs(hi)) >= 10_000,
    ph = H - TOP - B,
    pw = W - L - R,
    slot = pw / list.length
  const px = (i: number) => (bar || list.length === 1 ? L + slot * (i + 0.5) : L + (pw * i) / (list.length - 1)),
    py = (v: number) => TOP + ph * (1 - (v - lo) / (hi - lo)),
    w = Math.min(24, Math.max(1, slot - 2)),
    zero = py(Math.max(lo, Math.min(hi, 0)))
  const column = (p: Dot, i: number) => {
    const a = px(i) - w / 2,
      y = py(p.y),
      h = Math.abs(y - zero),
      r = Math.min(4, w / 2, h),
      d = p.y < 0 ? -1 : 1
    return `M${a} ${zero}V${y + r * d}Q${a} ${y} ${a + r} ${y}H${a + w - r}Q${a + w} ${y} ${a + w} ${y + r * d}V${zero}Z`
  }
  const every = Math.max(1, Math.ceil(list.length / Math.max(1, Math.floor(pw / 76)))),
    room = Math.max(3, Math.floor((slot * every) / 7)),
    at = list[on],
    tip = at ? { w: Math.max(80, Math.min(260, Math.max(short(at.x, 32).length * 7.5, say(at.y).length * 8) + 20)) } : undefined
  // Above the mark, or beside it where there is no room.
  const up = at ? py(Math.max(at.y, bar ? 0 : at.y)) - 50 : 0,
    side = at && tip ? (px(on) + w / 2 + 10 + tip.w > W - R ? px(on) - w / 2 - 10 - tip.w : px(on) + w / 2 + 10) : 0
  const near = (e: PointerEvent) => {
    const b = svg.current!.getBoundingClientRect(),
      x = ((e.clientX - b.left) / b.width) * W
    setOn(Math.max(0, Math.min(list.length - 1, bar ? Math.floor((x - L) / slot) : Math.round(((x - L) / pw) * (list.length - 1)))))
  }
  return (
    <svg
      ref={svg}
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={title}
      tabIndex={0}
      style={{ width: '100%', display: 'block' }}
      onPointerMove={near}
      onPointerLeave={() => setOn(-1)}
      onKeyDown={(e) => {
        const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
        if (d) {
          e.preventDefault()
          setOn(Math.max(0, Math.min(list.length - 1, on + d)))
        }
      }}
    >
      <text x={L} y={12} fill="var(--fg)" font-size="12" font-weight="600">
        {short(title, 100)}
      </text>
      {tk.map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={py(v)} y2={py(v)} stroke="var(--line)" stroke-width="1" />
          <text x={L - 8} y={py(v) + 4} text-anchor="end" fill="var(--dim)" font-size="11">
            {axis(v, big)}
          </text>
        </g>
      ))}
      {list.map((p, i) =>
        i % every ? null : (
          <text key={i} x={px(i)} y={H - B + 18} text-anchor={!bar && i === 0 ? 'start' : 'middle'} fill="var(--dim)" font-size="11">
            {short(p.x, room)}
          </text>
        )
      )}
      {bar ? (
        list.map((p, i) => <path key={i} d={column(p, i)} fill="var(--mark)" opacity={on < 0 || on === i ? 1 : 0.55} />)
      ) : (
        <>
          {at && <line x1={px(on)} x2={px(on)} y1={TOP} y2={H - B} stroke="var(--dim)" stroke-width="1" />}
          <path
            d={list.map((p, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)} ${py(p.y).toFixed(1)}`).join('')}
            fill="none"
            stroke="var(--mark)"
            stroke-width="2"
            stroke-linejoin="round"
            stroke-linecap="round"
          />
          {(at || list.length === 1) && (
            <circle cx={px(at ? on : 0)} cy={py((at ?? list[0]!).y)} r="4.5" fill="var(--mark)" stroke="var(--bg)" stroke-width="2" />
          )}
        </>
      )}
      {at && tip && (
        <g
          class="tip"
          transform={`translate(${up < TOP ? Math.max(L, side) : Math.max(L, Math.min(W - R - tip.w, px(on) - tip.w / 2))} ${Math.max(TOP, up)})`}
          pointer-events="none"
        >
          <rect width={tip.w} height="40" rx="5" fill="var(--bg)" stroke="var(--line)" />
          <text x="10" y="17" fill="var(--fg)" font-size="13" font-weight="600">
            {say(at.y)}
          </text>
          <text x="10" y="32" fill="var(--dim)" font-size="11">
            {short(at.x, 32)}
          </text>
        </g>
      )}
    </svg>
  )
}
