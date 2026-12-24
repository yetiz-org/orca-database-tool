import type { Cell } from './types.ts'

export type Point = [number, number]
interface Shape {
  type: 'point' | 'line' | 'area'
  /** One ring or path each; an area's later rings are holes. */ paths: Point[][]
}

/** Reads WKT, EWKT, GeoJSON and WKB or EWKB in hex, as databases hand geometry out. Null when it is none of these. */
export function parseGeo(v: Cell): { shapes: Shape[]; srid?: number } | null {
  if (typeof v !== 'string' || v.length < 9) return null
  const s = v.trim()
  try {
    if (s.startsWith('{')) {
      const shapes = json(JSON.parse(s))
      return shapes.length ? { shapes } : null
    }
    const e = /^SRID=(\d+);/i.exec(s),
      text = e ? s.slice(e[0].length) : s
    if (/^(MULTI)?(POINT|LINESTRING|POLYGON)|^GEOMETRYCOLLECTION/i.test(text)) {
      const shapes = wkt(text)
      return shapes.length ? { shapes, ...(e ? { srid: Number(e[1]) } : {}) } : null
    }
    const hex = s.replace(/^(0x|\\x)/i, '')
    if (!/^([0-9a-f]{2}){9,}$/i.test(hex)) return null
    // MySQL puts four bytes of SRID in front.
    return wkb(hex, 0) ?? (/^.{8}0[01]/.test(hex) ? withSrid(hex) : null)
  } catch {
    return null
  }
}
const withSrid = (hex: string) => {
  const r = wkb(hex, 4),
    srid = parseInt(hex.slice(0, 8).match(/../g)!.reverse().join(''), 16)
  return r && { ...r, ...(srid ? { srid } : {}) }
}

function json(g: any): Shape[] {
  const pts = (l: any[]): Point[] => l.map((p) => [Number(p[0]), Number(p[1])])
  switch (g?.type) {
    case 'Point':
      return [{ type: 'point', paths: [pts([g.coordinates])] }]
    case 'MultiPoint':
      return g.coordinates.map((p: any) => ({ type: 'point', paths: [pts([p])] }))
    case 'LineString':
      return [{ type: 'line', paths: [pts(g.coordinates)] }]
    case 'MultiLineString':
      return g.coordinates.map((l: any) => ({ type: 'line', paths: [pts(l)] }))
    case 'Polygon':
      return [{ type: 'area', paths: g.coordinates.map(pts) }]
    case 'MultiPolygon':
      return g.coordinates.map((p: any) => ({ type: 'area', paths: p.map(pts) }))
    case 'GeometryCollection':
      return g.geometries.flatMap(json)
    case 'Feature':
      return json(g.geometry)
    case 'FeatureCollection':
      return g.features.flatMap(json)
    default:
      return []
  }
}
function wkt(s: string): Shape[] {
  let i = 0
  const ws = () => {
      while (/\s/.test(s[i] ?? '')) i++
    },
    eat = (c: string) => {
      ws()
      if (s[i] !== c) throw new Error(`Expected ${c}`)
      i++
    },
    is = (c: string) => {
      ws()
      return s[i] === c
    }
  const word = () => {
    ws()
    const m = /^[A-Za-z]+/.exec(s.slice(i, i + 30))?.[0] ?? ''
    i += m.length
    return m.toUpperCase()
  }
  const point = (): Point => {
    ws()
    const m = /^(-?[\d.]+(?:e[+-]?\d+)?)\s+(-?[\d.]+(?:e[+-]?\d+)?)(?:\s+[-\d.eE+]+){0,2}/i.exec(s.slice(i, i + 200))
    if (!m) throw new Error('Expected a point')
    i += m[0].length
    return [Number(m[1]), Number(m[2])]
  }
  const many = <T>(f: () => T): T[] => {
    eat('(')
    const out = [f()]
    while (is(',')) {
      i++
      out.push(f())
    }
    eat(')')
    return out
  }
  const one = (): Shape[] => {
    let type = word()
    const dim = /(ZM|Z|M)$/.exec(type)
    if (dim && !/^(POINT|LINESTRING|POLYGON|MULTI\w*(POINT|STRING|POLYGON)|GEOMETRYCOLLECTION)$/.test(type))
      type = type.slice(0, -dim[0].length)
    else {
      const at = i
      if (!/^(Z|M|ZM)$/.test(word())) i = at
    }
    const at = i
    if (word() === 'EMPTY') return []
    i = at
    switch (type) {
      case 'POINT':
        return [{ type: 'point', paths: [many(point)] }]
      case 'LINESTRING':
        return [{ type: 'line', paths: [many(point)] }]
      case 'POLYGON':
        return [{ type: 'area', paths: many(() => many(point)) }]
      case 'MULTIPOINT':
        return many(() => (is('(') ? many(point)[0]! : point())).map((p) => ({ type: 'point', paths: [[p]] }))
      case 'MULTILINESTRING':
        return many(() => many(point)).map((l) => ({ type: 'line', paths: [l] }))
      case 'MULTIPOLYGON':
        return many(() => many(() => many(point))).map((p) => ({ type: 'area', paths: p }))
      case 'GEOMETRYCOLLECTION':
        return many(one).flat()
      default:
        throw new Error(type)
    }
  }
  const out = one()
  ws()
  if (i < s.length) throw new Error('Text after the geometry')
  return out
}
function wkb(hex: string, start: number): { shapes: Shape[]; srid?: number } | null {
  const b = new DataView(Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16)).buffer)
  let i = start,
    srid: number | undefined
  const read = (): Shape[] => {
    const order = b.getUint8(i++)
    if (order > 1) throw new Error('byte order')
    const le = order === 1,
      u32 = () => {
        const v = b.getUint32(i, le)
        i += 4
        return v
      },
      f64 = () => {
        const v = b.getFloat64(i, le)
        i += 8
        return v
      }
    const code = u32(),
      type = (code & 0xffff) % 1000,
      iso = Math.floor((code & 0xffff) / 1000),
      extra = (code & 0x80000000 || iso === 1 || iso === 3 ? 1 : 0) + (code & 0x40000000 || iso === 2 || iso === 3 ? 1 : 0)
    if (code & 0x20000000) srid = u32()
    const pt = (): Point => {
        const p: Point = [f64(), f64()]
        i += extra * 8
        return p
      },
      n = () => {
        const c = u32()
        if (c > b.byteLength - i) throw new Error('count')
        return c
      },
      list = <T>(f: () => T): T[] => Array.from({ length: n() }, f)
    switch (type) {
      case 1: {
        const p = pt()
        return Number.isNaN(p[0]) ? [] : [{ type: 'point', paths: [[p]] }]
      }
      case 2:
        return [{ type: 'line', paths: [list(pt)] }]
      case 3:
        return [{ type: 'area', paths: list(() => list(pt)) }]
      case 4:
      case 5:
      case 6:
      case 7:
        return list(read).flat()
      default:
        throw new Error('type')
    }
  }
  try {
    const shapes = read()
    return i === b.byteLength && shapes.length ? { shapes, ...(srid ? { srid } : {}) } : null
  } catch {
    return null
  }
}
export function bounds(shapes: Shape[]): { x0: number; y0: number; x1: number; y1: number } {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  for (const s of shapes)
    for (const p of s.paths)
      for (const [x, y] of p) {
        b.x0 = Math.min(b.x0, x)
        b.y0 = Math.min(b.y0, y)
        b.x1 = Math.max(b.x1, x)
        b.y1 = Math.max(b.y1, y)
      }
  return b
}
