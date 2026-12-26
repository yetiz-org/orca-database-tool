import dagre from '@dagrejs/dagre'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { TableInfo } from '../shared/types.ts'
import { call, copyText, host } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Spin } from './kit.tsx'
import { type Tab, failed, openData, resolveDs, sources, toast, useCell } from './store.ts'

const W = 210,
  H = 17,
  HEAD = 24,
  MAX_COLS = 24
interface Box {
  t: TableInfo
  x: number
  y: number
  h: number
}
const boxHeight = (x: TableInfo, all: boolean) => HEAD + Math.min(MAX_COLS + 1, all ? x.columns.length : keys(x).length) * H + 6
const keys = (x: TableInfo) =>
  x.columns.filter((c) => x.primaryKey?.columns.includes(c.name) || x.foreignKeys.some((f) => f.columns.includes(c.name)))

function arrange(tables: TableInfo[], all: boolean): Map<string, Box> {
  const g = new dagre.graphlib.Graph({ multigraph: true })
  g.setGraph({ rankdir: 'LR', nodesep: 26, ranksep: 70, marginx: 20, marginy: 20 })
  g.setDefaultEdgeLabel(() => ({}))
  const linked = new Set(
      tables.flatMap((x) => x.foreignKeys.flatMap((f) => (tables.some((y) => y.name === f.refTable) ? [x.name, f.refTable] : [])))
    ),
    out = new Map<string, Box>()
  for (const x of tables) if (linked.has(x.name)) g.setNode(x.name, { width: W, height: boxHeight(x, all) })
  for (const x of tables)
    for (const f of x.foreignKeys) if (f.refTable !== x.name && g.hasNode(f.refTable)) g.setEdge(x.name, f.refTable, {}, f.name)
  dagre.layout(g)
  let bottom = 0
  for (const x of tables)
    if (linked.has(x.name)) {
      const n = g.node(x.name) as { x: number; y: number },
        h = boxHeight(x, all)
      out.set(x.name, { t: x, x: n.x - W / 2, y: n.y - h / 2, h })
      bottom = Math.max(bottom, n.y + h / 2)
    }
  // Tables without relations line up below, in columns of even height.
  const free = tables.filter((x) => !linked.has(x.name)),
    n = Math.max(1, Math.min(6, Math.ceil(Math.sqrt(free.length)))),
    y = Array<number>(n).fill(bottom + 40)
  for (const x of free) {
    const i = y.indexOf(Math.min(...y)),
      h = boxHeight(x, all)
    out.set(x.name, { t: x, x: 20 + i * (W + 30), y: y[i]!, h })
    y[i]! += h + 24
  }
  return out
}
export function Diagram({ tab }: { tab: Extract<Tab, { kind: 'diagram' }> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    [model, setModel] = useState<TableInfo[]>(),
    [error, setError] = useState(''),
    [all, setAll] = useState(true),
    [moved, setMoved] = useState(new Map<string, { x: number; y: number }>()),
    [cam, setCam] = useState({ x: 0, y: 0, k: 1 }),
    [on, setOn] = useState(tab.table ?? ''),
    svg = useRef<SVGSVGElement>(null)
  const load = () => {
    if (!ds) return
    setError('')
    call('tree.model', { ds: ds.id, ...(tab.catalog ? { catalog: tab.catalog } : {}), schema: tab.schema }).then(
      (m) => {
        let l = m.filter((x) => x.kind === 'table' || x.kind === 'collection')
        if (tab.table) {
          const me = l.find((x) => x.name === tab.table)
          l = l.filter(
            (x) =>
              x.name === tab.table ||
              x.foreignKeys.some((f) => f.refTable === tab.table) ||
              me?.foreignKeys.some((f) => f.refTable === x.name)
          )
        }
        setModel(l.slice(0, 400))
        if (l.length > 400) toast(t('資料表太多，只顯示前 400 張', 'Too many tables; showing the first 400'), 'warn')
      },
      (e) => setError(e.message)
    )
  }
  useEffect(load, [ds?.id])
  const boxes = useMemo(() => {
    const b = arrange(model ?? [], all)
    for (const [k, p] of moved) {
      const x = b.get(k)
      if (x) Object.assign(x, p)
    }
    return b
  }, [model, all, moved])
  const bounds = () => {
    const l = [...boxes.values()]
    return l.length
      ? {
          x0: Math.min(...l.map((b) => b.x)) - 20,
          y0: Math.min(...l.map((b) => b.y)) - 20,
          x1: Math.max(...l.map((b) => b.x + W)) + 20,
          y1: Math.max(...l.map((b) => b.y + b.h)) + 20
        }
      : { x0: 0, y0: 0, x1: 100, y1: 100 }
  }
  const fit = () => {
    const b = bounds(),
      r = svg.current?.getBoundingClientRect()
    if (!r) return
    const k = Math.min(1.2, r.width / (b.x1 - b.x0), r.height / (b.y1 - b.y0))
    setCam({ k, x: (r.width - (b.x1 - b.x0) * k) / 2 - b.x0 * k, y: Math.max(0, (r.height - (b.y1 - b.y0) * k) / 2) - b.y0 * k })
  }
  useEffect(() => {
    if (model) requestAnimationFrame(fit)
  }, [model, all])
  const start = (e: PointerEvent, name?: string) => {
    e.stopPropagation()
    if (name) setOn(name)
    const el = svg.current!,
      x = e.clientX,
      y = e.clientY,
      b = name ? { ...boxes.get(name)! } : undefined,
      c = cam
    let going = false
    const move = (m: PointerEvent) => {
      if (m.pointerId !== e.pointerId) return
      const dx = m.clientX - x,
        dy = m.clientY - y
      // Let go where it could not be seen.
      if (!m.buttons) return up()
      if (!going) {
        if (Math.hypot(dx, dy) < 4) return
        going = true
        // Not before: a captured pointer gives its clicks to the whole picture, and none to a table.
        el.setPointerCapture(e.pointerId)
      }
      if (b) setMoved((o) => new Map(o).set(name!, { x: b.x + dx / c.k, y: b.y + dy / c.k }))
      else setCam({ ...c, x: c.x + dx, y: c.y + dy })
    }
    const up = (m?: PointerEvent) => {
      if (m && m.pointerId !== e.pointerId) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
    // From its edge the first move may end outside the picture already.
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  const zoom = (f: number, cx?: number, cy?: number) =>
    setCam((c) => {
      const r = svg.current!.getBoundingClientRect(),
        x = cx ?? r.width / 2,
        y = cy ?? r.height / 2,
        k = Math.max(0.08, Math.min(3, c.k * f))
      return { k, x: x - ((x - c.x) * k) / c.k, y: y - ((y - c.y) * k) / c.k }
    })
  const portable = () => {
    const b = bounds(),
      g = svg.current!.querySelector('g')!.innerHTML
    const probe = document.createElement('div')
    document.body.append(probe)
    const css = (x: string) => {
      probe.style.color = x
      return getComputedStyle(probe).color
    }
    const c = {
      card: css('var(--card)'),
      fg: css('var(--fg)'),
      line: css('var(--line)'),
      dim: css('var(--dim)'),
      acc: css('var(--accent)'),
      bg: css('var(--bg)')
    }
    probe.remove()
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x0} ${b.y0} ${b.x1 - b.x0} ${b.y1 - b.y0}" width="${Math.round(b.x1 - b.x0)}" height="${Math.round(b.y1 - b.y0)}" font-family="system-ui, sans-serif" font-size="11"><style>.tb rect{fill:${c.card};stroke:${c.line}}.tb text{fill:${c.fg}}.tb .h{fill:${c.acc}}.ty{fill:${c.dim}!important}path.fk{fill:none;stroke:${c.dim};stroke-width:1.2}</style><rect x="${b.x0}" y="${b.y0}" width="100%" height="100%" fill="${c.bg}"/>${g}</svg>`
  }
  const mermaid = () =>
    [
      'erDiagram',
      ...(model ?? []).map(
        (x) =>
          `  ${JSON.stringify(x.name)} {\n${x.columns.map((c) => `    ${c.type.replace(/[^\w]+/g, '_').replace(/_$/, '')} ${c.name.replace(/[^\w]+/g, '_')}${x.primaryKey?.columns.includes(c.name) ? ' PK' : x.foreignKeys.some((f) => f.columns.includes(c.name)) ? ' FK' : ''}`).join('\n')}\n  }`
      ),
      ...(model ?? []).flatMap((x) =>
        x.foreignKeys.map(
          (f) => `  ${JSON.stringify(f.refTable)} ||--o{ ${JSON.stringify(x.name)} : ${JSON.stringify(f.columns.join(', '))}`
        )
      )
    ].join('\n')
  if (!ds)
    return (
      <div class="empty">
        <h3>{t('找不到資料來源', 'Data source not found')}</h3>
      </div>
    )
  return (
    <div class="col">
      <div class="bar">
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} onClick={load} />
        <Btn label="−" title={t('縮小', 'Zoom out')} onClick={() => zoom(0.8)} />
        <Btn label="+" title={t('放大', 'Zoom in')} onClick={() => zoom(1.25)} />
        <Btn label={t('符合視窗', 'Fit')} onClick={fit} />
        <label class="chk" style={{ marginLeft: 6 }}>
          <input
            type="checkbox"
            checked={!all}
            onChange={(e) => {
              setAll(!e.currentTarget.checked)
              setMoved(new Map())
            }}
          />
          {t('只顯示鍵', 'Keys only')}
        </label>
        <span class="sp" />
        <span class="dim">
          {model?.length ?? ''} {model && t('張資料表', 'tables')}
        </span>
        <Btn
          label={t('複製 Mermaid', 'Copy Mermaid')}
          disabled={!model?.length}
          onClick={() => {
            if (copyText(mermaid())) toast(t('已複製', 'Copied'))
          }}
        />
        {host.files && (
          <Btn
            icon="save"
            label="SVG"
            disabled={!model?.length}
            onClick={() =>
              host
                .files!.saveAs({ suggestedName: `${tab.schema || ds.name}.svg`, mimeType: 'image/svg+xml', data: portable() })
                .catch(failed)
            }
          />
        )}
      </div>
      {error ? (
        <div class="note bad-t" style={{ margin: 8 }}>
          {error}
        </div>
      ) : !model ? (
        <div class="empty">
          <Spin />
        </div>
      ) : !model.length ? (
        <div class="empty">
          <p>{t('這個 schema 沒有資料表', 'This schema has no tables')}</p>
        </div>
      ) : (
        <div
          class="erd"
          onWheel={(e) => {
            e.preventDefault()
            const r = svg.current!.getBoundingClientRect()
            if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 200), e.clientX - r.left, e.clientY - r.top)
            else setCam((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }))
          }}
        >
          <svg
            class="canvas"
            ref={svg}
            role="img"
            aria-label={t('關聯圖', 'Diagram')}
            onPointerDown={(e) => {
              setOn('')
              start(e)
            }}
          >
            <g transform={`translate(${cam.x} ${cam.y}) scale(${cam.k})`}>
              {[...boxes.values()].flatMap((b) =>
                b.t.foreignKeys.map((f) => {
                  const to = boxes.get(f.refTable)
                  if (!to) return null
                  const row = (x: Box, c: string) => {
                      const l = all ? x.t.columns : keys(x.t),
                        i = l.findIndex((y) => y.name === c)
                      return x.y + HEAD + (i < 0 ? 0 : Math.min(i, MAX_COLS) * H + H / 2 + 2)
                    },
                    y1 = row(b, f.columns[0]!),
                    y2 = row(to, f.refColumns[0]!),
                    right = to.x > b.x + W / 2,
                    self = to === b,
                    x1 = right || self ? b.x + W : b.x,
                    x2 = self ? b.x + W : right ? to.x : to.x + W,
                    c = self ? 40 : Math.max(30, Math.abs(x2 - x1) / 2),
                    s1 = right || self ? 1 : -1,
                    s2 = self ? 1 : -s1
                  return (
                    <path
                      key={`${b.t.name}.${f.name}`}
                      class={`fk ${on && (on === b.t.name || on === f.refTable) ? 'on' : ''}`}
                      d={`M${x1} ${y1}C${x1 + c * s1} ${y1} ${x2 + c * s2} ${y2} ${x2} ${y2}M${x2 + 7 * s2} ${y2 - 4}L${x2} ${y2}L${x2 + 7 * s2} ${y2 + 4}`}
                    >
                      <title>{`${b.t.name}.${f.columns.join(', ')} → ${f.refTable}.${f.refColumns.join(', ')}`}</title>
                    </path>
                  )
                })
              )}
              {[...boxes.values()].map((b) => {
                const l = all ? b.t.columns : keys(b.t),
                  more = l.length - MAX_COLS
                return (
                  <g
                    key={b.t.name}
                    class={`tb ${on === b.t.name ? 'on' : ''}`}
                    transform={`translate(${b.x} ${b.y})`}
                    onPointerDown={(e) => start(e, b.t.name)}
                    onDblClick={() =>
                      openData(ds, {
                        ...(tab.catalog ? { catalog: tab.catalog } : {}),
                        ...(tab.schema ? { schema: tab.schema } : {}),
                        name: b.t.name,
                        kind: b.t.kind
                      })
                    }
                  >
                    <rect width={W} height={b.h} rx="5" />
                    <rect class="h" width={W} height={HEAD} rx="5" />
                    <text x="8" y="16" font-weight="600">
                      {clip(b.t.name, 32)}
                    </text>
                    {l.slice(0, more > 0 ? MAX_COLS : undefined).map((c, i) => (
                      <>
                        <text
                          x="8"
                          y={HEAD + i * H + 14}
                          text-decoration={b.t.primaryKey?.columns.includes(c.name) ? 'underline' : undefined}
                        >
                          {clip(c.name, 20)}
                        </text>
                        <text class="ty" x={W - 8} y={HEAD + i * H + 14} text-anchor="end">
                          {clip(c.type, 14)}
                        </text>
                      </>
                    ))}
                    {more > 0 && (
                      <text class="ty" x="8" y={HEAD + MAX_COLS * H + 14}>
                        + {more}
                      </text>
                    )}
                  </g>
                )
              })}
            </g>
          </svg>
        </div>
      )}
    </div>
  )
}
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
