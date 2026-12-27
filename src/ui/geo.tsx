import { useMemo } from 'preact/hooks'
import { type Point, bounds, parseGeo } from '../shared/geo.ts'
import type { Cell } from '../shared/types.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, openDialog } from './kit.tsx'

export const isGeo = (v: Cell): boolean => parseGeo(v) !== null
/** Shapes drawn to fit, north up. No map behind them: plugin frames cannot reach the network. */
export function GeoView({ values, height = 260 }: { values: { label: string; value: Cell }[]; height?: number }) {
  const all = useMemo(
    () =>
      values.flatMap((v) => {
        const g = parseGeo(v.value)
        return g ? [{ label: v.label, ...g }] : []
      }),
    [values]
  )
  if (!all.length) return null
  const b = bounds(all.flatMap((g) => g.shapes)),
    w = b.x1 - b.x0,
    h = b.y1 - b.y0,
    size = Math.max(w, h) || 1,
    pad = size * 0.06,
    view = `${b.x0 - pad} ${-b.y1 - pad} ${(w || size * 0.5) + pad * 2} ${(h || size * 0.5) + pad * 2}`,
    r = size * 0.012
  const path = (p: Point[], close: boolean) => p.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${-y}`).join('') + (close ? 'Z' : ''),
    n = (v: number) => Number(v.toPrecision(8))
  return (
    <div>
      <svg
        class="geo"
        viewBox={view}
        style={{ width: '100%', height }}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={t('地理圖形', 'Shapes')}
      >
        {all.flatMap((g, i) =>
          g.shapes.map((s, k) => (
            <g key={`${i}.${k}`}>
              <title>{g.label}</title>
              {s.type === 'point' ? (
                <circle cx={s.paths[0]![0]![0]} cy={-s.paths[0]![0]![1]} r={r} />
              ) : (
                <path class={s.type} d={s.paths.map((p) => path(p, s.type === 'area')).join('')} />
              )}
            </g>
          ))
        )}
      </svg>
      <div class="dim mono">
        {`x ${n(b.x0)} – ${n(b.x1)} · y ${n(b.y0)} – ${n(b.y1)}`}
        {all[0]!.srid ? ` · SRID ${all[0]!.srid}` : ''}
      </div>
    </div>
  )
}
export function geoDialog(title: string, values: { label: string; value: Cell }[]): Promise<unknown> {
  const n = values.filter((v) => isGeo(v.value)).length
  return openDialog((close) => (
    <Dlg
      title={`${title} · ${t('{0} 筆圖形', '{0} shapes', n)}`}
      width={820}
      footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={() => close()} />}
    >
      <GeoView values={values} height={460} />
    </Dlg>
  ))
}
