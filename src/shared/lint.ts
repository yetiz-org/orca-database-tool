import type { DbKind, TableInfo } from './types.ts'
import { DIALECTS } from './dialects.ts'
import { familyOf, skipToken, splitStatements } from './split.ts'

export interface Finding {
  from: number
  to: number
  rule: 'unknown-table' | 'unknown-column' | 'null-compare' | 'no-where' | 'no-join' | 'same-alias' | 'values-count' | 'unclosed' | 'paren'
  /** The names the message is about. */ names: string[]
  serious: boolean
}
interface Tok {
  t: 'id' | 'num' | 'str' | 'op'
  v: string
  /** Upper case, for keywords; quoted names never match one. */ k: string
  from: number
  to: number
}

function tokens(sql: string, kind: DbKind, base: number): { list: Tok[]; open?: Tok } {
  const family = familyOf(kind),
    list: Tok[] = []
  let open: Tok | undefined
  for (let i = 0; i < sql.length;) {
    const c = sql[i]!
    if (/\s/.test(c)) {
      i++
      continue
    }
    const j = skipToken(sql, i, family)
    if (j > i) {
      const raw = sql.slice(i, j)
      if (/^(--|\/\*|#|\/\/)/.test(raw)) {
        if (raw.startsWith('/*') && !raw.endsWith('*/')) open = { t: 'op', v: '/*', k: '', from: base + i, to: base + i + 2 }
        i = j
        continue
      }
      const id = c === '`' || c === '[' || (c === '"' && family !== 'mysql' && family !== 'mongo'),
        end = c === '[' ? ']' : c
      if (j === sql.length && /["'`[]/.test(c) && (raw.length < 2 || !raw.endsWith(end)))
        open = { t: 'str', v: raw, k: '', from: base + i, to: base + j }
      list.push({ t: id ? 'id' : 'str', v: id ? raw.slice(1, -1).replaceAll(end + end, end) : raw, k: '', from: base + i, to: base + j })
      i = j
      continue
    }
    const w = /^[\p{L}_@#$][\p{L}\p{N}_@#$]*/u.exec(sql.slice(i, i + 300))?.[0] ?? /^\d[\w.]*/.exec(sql.slice(i, i + 100))?.[0]
    if (w) {
      list.push({ t: /^\d/.test(w) ? 'num' : 'id', v: w, k: w.toUpperCase(), from: base + i, to: base + i + w.length })
      i += w.length
      continue
    }
    const op = /^(<>|!=|<=|>=|::|\|\|)/.exec(sql.slice(i, i + 2))?.[0] ?? c
    list.push({ t: 'op', v: op, k: op, from: base + i, to: base + i + op.length })
    i += op.length
  }
  return { list, ...(open ? { open } : {}) }
}

const STOP = new Set(
  'WHERE ON USING SET JOIN INNER LEFT RIGHT FULL CROSS NATURAL OUTER GROUP ORDER HAVING LIMIT OFFSET FETCH UNION EXCEPT INTERSECT MINUS RETURNING VALUES SELECT AS WINDOW FOR WITH TABLESAMPLE LATERAL FORCE USE IGNORE PARTITION FINAL SAMPLE PREWHERE ARRAY ASOF DEFAULT CONNECT START PIVOT UNPIVOT OUTPUT WHEN OPTION QUALIFY SETTINGS FORMAT APPLY STRAIGHT_JOIN GLOBAL ANY ALL SEMI ANTI'.split(
    ' '
  )
)
/** Things that are likely mistakes. Silent about whatever it does not understand: a wrong warning costs more than a missing one. */
export function lint(text: string, kind: DbKind, model?: TableInfo[], schema?: string): Finding[] {
  if (!DIALECTS[kind].sql || kind === 'couchbase' || kind === 'dynamodb') return []
  const out: Finding[] = [],
    add = (rule: Finding['rule'], a: Tok, b: Tok = a, names: string[] = [], serious = false) => {
      out.push({ rule, from: a.from, to: b.to, names, serious })
    }
  // Names compare without case where the database folds them.
  const fold = (s: string) => s.toLowerCase(),
    tables = new Map((model ?? []).map((x) => [fold(x.name), x]))
  for (const st of splitStatements(text, kind)) {
    const { list: L, open } = tokens(st.text, kind, st.start)
    if (open) {
      add('unclosed', open, open, [], true)
      continue
    }
    const stack: Tok[] = []
    let odd = false
    for (const x of L) {
      if (x.k === '(') stack.push(x)
      else if (x.k === ')' && !stack.pop()) {
        add('paren', x, x, [], true)
        odd = true
      }
    }
    if (stack.length) {
      add('paren', stack.at(-1)!, stack.at(-1)!, [], true)
      odd = true
    }
    const first = L.find((x) => x.k !== '(')?.k ?? ''
    if (odd || !/^(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|EXPLAIN)$/.test(first)) continue
    const ctes = new Set<string>()
    for (let i = 0; i < L.length; i++)
      if (L[i]!.t === 'id' && (L[i - 1]?.k === 'WITH' || L[i - 1]?.k === 'RECURSIVE' || L[i - 1]?.k === ',')) {
        let j = i + 1
        if (L[j]?.k === '(') {
          while (j < L.length && L[j]!.k !== ')') j++
          j++
        }
        if (L[j]?.k === 'AS' && (L[j + 1]?.k === '(' || /MATERIALIZED|NOT/.test(L[j + 1]?.k ?? ''))) ctes.add(fold(L[i]!.v))
      }

    // Every query level keeps its own names; an inner one can see those outside it.
    interface Level {
      names: Map<string, TableInfo | null>
      clause: string
      comma?: Tok
      from: number
      where: boolean
      joined: boolean
      opaque: boolean
    }
    const fresh = (): Level => ({ names: new Map(), clause: '', from: 0, where: false, joined: false, opaque: false })
    const levels: Level[] = [fresh()],
      seen: { alias: Tok; col: Tok; chain: Level[] }[] = []
    const finish = (l: Level) => {
      if (l.comma && l.from > 1 && !l.where && !l.joined && !l.opaque) add('no-join', l.comma)
    }
    const source = (i: number, l: Level): number => {
      // One table reference starting at i: name parts, then an alias.
      // LATERAL sees the tables before it, so it is a condition of its own.
      if (L[i]?.k === 'LATERAL') {
        l.joined = true
        i++
      }
      if (L[i]?.k === 'ONLY') i++
      if (L[i]?.k === '(' || !L[i] || L[i]!.t !== 'id' || STOP.has(L[i]!.k)) {
        l.from++
        if (L[i]?.k !== '(') l.opaque = true
        return i
      }
      const parts = [L[i]!]
      let j = i + 1
      while (L[j]?.k === '.' && L[j + 1]?.t === 'id') {
        parts.push(L[j + 1]!)
        j += 2
      }
      l.from++
      const name = parts.at(-1)!,
        call = L[j]?.k === '(',
        own = parts.length === 1 || (parts.length === 2 && fold(parts[0]!.v) === fold(schema ?? '\0')),
        key = fold(name.v)
      let info = own && !call && !ctes.has(key) ? tables.get(key) : undefined
      if (
        own &&
        !call &&
        !info &&
        model?.length &&
        !ctes.has(key) &&
        !/^[@#$]/.test(name.v) &&
        !/^(dual|deleted|inserted|excluded|generate_series|unnest)$/i.test(name.v) &&
        !(parts.length === 1 && /^(pg_|information_schema|sqlite_|sys|v\$|all_|user_|dba_)/i.test(name.v))
      )
        add('unknown-table', name, name, [name.v])
      if (call) {
        info = undefined
        l.opaque = true
        return j
      }
      let alias = name
      if (L[j]?.k === 'AS') j++
      if (L[j]?.t === 'id' && !STOP.has(L[j]!.k)) {
        alias = L[j]!
        j++
      }
      const a = fold(alias.v)
      if (l.names.has(a) && l.clause !== 'UPDATE') add('same-alias', alias, alias, [alias.v], true)
      l.names.set(a, info ?? null)
      return j
    }
    for (let i = 0; i < L.length; i++) {
      const x = L[i]!,
        l = levels.at(-1)!
      if (x.k === '(') {
        levels.push({
          ...fresh(),
          clause: /^(SELECT|WITH)$/.test(L[i + 1]?.k ?? '') ? '' : l.clause,
          opaque: !/^(SELECT|WITH)$/.test(L[i + 1]?.k ?? '')
        })
        continue
      }
      if (x.k === ')') {
        finish(levels.pop()!)
        if (!levels.length) levels.push(fresh())
        const o = levels.at(-1)!
        if (o.clause === 'FROM') {
          let j = i + 1
          if (L[j]?.k === 'AS') j++
          if (L[j]?.t === 'id' && !STOP.has(L[j]!.k)) {
            o.names.set(fold(L[j]!.v), null)
            i = j
          }
        }
        continue
      }
      if (x.t === 'id' && L[i - 1]?.k !== '.') {
        if (/^(UNION|EXCEPT|INTERSECT|MINUS)$/.test(x.k)) {
          finish(l)
          levels[levels.length - 1] = fresh()
          continue
        }
        if (x.k === 'FROM' && L[i - 1]?.k !== 'DISTINCT' && !(l.opaque && l.clause !== 'FROM' && levels.length > 1)) {
          l.clause = 'FROM'
          if (first === 'DELETE' && levels.length === 1 && l.from) {
            i = source(i + 1, l) - 1
            continue
          }
          i = source(i + 1, l) - 1
          continue
        }
        if (x.k === 'JOIN' || (x.k === 'APPLY' && l.clause === 'FROM')) {
          l.joined = true
          l.clause = 'FROM'
          i = source(i + 1, l) - 1
          continue
        }
        // SQL Server: UPDATE o SET … FROM orders o. The name is explained further on.
        if (x.k === 'UPDATE' && i < 2 && kind === 'sqlserver' && L.some((y) => y.k === 'FROM')) {
          l.clause = 'UPDATE'
          i++
          while (L[i + 1]?.k === '.') i += 2
          continue
        }
        if (x.k === 'UPDATE' && i < 2 && L[i + 1]?.t === 'id') {
          l.clause = 'UPDATE'
          i = source(i + 1, l) - 1
          continue
        }
        if (x.k === 'INTO' && first === 'INSERT' && levels.length === 1) {
          const at = source(i + 1, { ...fresh(), clause: 'UPDATE' })
          countValues(L, at)
          i = at - 1
          continue
        }
        if (/^(WHERE|ON|HAVING|SET|SELECT|GROUP|ORDER|RETURNING|VALUES|WHEN|USING|LIMIT|PREWHERE)$/.test(x.k)) {
          l.clause = x.k
          if (/^(WHERE|PREWHERE)$/.test(x.k)) l.where = true
        }
        if (L[i + 1]?.k === '.' && L[i + 2]?.t === 'id' && L[i + 3]?.k !== '.' && L[i + 3]?.k !== '(')
          seen.push({ alias: x, col: L[i + 2]!, chain: [...levels] })
      }
      if (x.k === ',' && l.clause === 'FROM' && !l.opaque) {
        l.comma ??= x
        i = source(i + 1, l) - 1
        continue
      }
      if (/^(=|<>|!=)$/.test(x.k) && L[i + 1]?.k === 'NULL' && /^(WHERE|ON|HAVING|WHEN|PREWHERE)$/.test(l.clause))
        add('null-compare', x, L[i + 1]!, [x.k === '=' ? 'IS NULL' : 'IS NOT NULL'], true)
    }
    for (const l of levels) finish(l)
    // Read last: a SELECT names its columns before the tables they come from.
    for (const { alias, col, chain } of seen) {
      const at = [...chain].reverse().find((l) => l.names.has(fold(alias.v))),
        info = at?.names.get(fold(alias.v))
      if (
        info &&
        info.columns.length &&
        !info.columns.some((c) => fold(c.name) === fold(col.v)) &&
        !/^(rowid|ctid|xmin|xmax|tableoid|oid|rownum|_rowid_)$/i.test(col.v)
      )
        add('unknown-column', col, col, [col.v, info.name])
    }
    if (/^(UPDATE|DELETE)$/.test(first) && !L.some((x) => x.k === 'WHERE' || x.k === 'JOIN')) {
      const w = L.find((x) => x.k === first)!
      add('no-where', w, w, [first])
    }
  }
  return out

  function countValues(L: Tok[], at: number): void {
    if (L[at]?.k !== '(') return
    const list = (i: number): { n: number; end: number } => {
      let d = 0,
        n = 1,
        j = i
      for (; j < L.length; j++) {
        if (L[j]!.k === '(' || L[j]!.k === '[') d++
        else if ((L[j]!.k === ')' || L[j]!.k === ']') && --d === 0) break
        else if (L[j]!.k === ',' && d === 1) n++
      }
      return { n: j === i + 1 ? 0 : n, end: j }
    }
    const cols = list(at)
    let i = cols.end + 1
    if (L[i]?.k !== 'VALUES') return
    for (i++; L[i]?.k === '('; i++) {
      const v = list(i)
      if (v.n !== cols.n)
        out.push({
          rule: 'values-count',
          from: L[i]!.from,
          to: L[Math.min(v.end, L.length - 1)]!.to,
          names: [String(cols.n), String(v.n)],
          serious: true
        })
      i = v.end + 1
      if (L[i]?.k !== ',') break
    }
  }
}

/** The name under a position, with the parts before it: `shop.orders` for a click on `orders`. */
export function nameAt(sql: string, pos: number, kind: DbKind): string[] {
  const L = tokens(sql, kind, 0).list,
    i = L.findIndex((x) => x.t === 'id' && x.from <= pos && pos <= x.to)
  if (i < 0) return []
  const out = [L[i]!.v]
  for (let j = i; L[j - 1]?.k === '.' && L[j - 2]?.t === 'id'; j -= 2) out.unshift(L[j - 2]!.v)
  return out
}
/** The table an alias stands for in the statement around a position. */
export function aliasOf(sql: string, alias: string, kind: DbKind): string | undefined {
  const L = tokens(sql, kind, 0).list
  for (let i = 0; i < L.length; i++)
    if (/^(FROM|JOIN|UPDATE|INTO|,)$/.test(L[i]!.k)) {
      let j = i + 1
      if (L[j]?.t !== 'id') continue
      while (L[j + 1]?.k === '.') j += 2
      const table = L[j]?.v
      j++
      if (L[j]?.k === 'AS') j++
      if (L[j]?.t === 'id' && L[j]!.v.toLowerCase() === alias.toLowerCase()) return table
    }
  return undefined
}
