import type { DbKind, TableInfo } from './types.ts'
import { DIALECTS, isCql, prettyId, quoteId } from './dialects.ts'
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
/** What a query reads, when that is one table and nothing but its rows as they are. */
export interface PlainSelect {
  /** As it is written, or folded the way the database does it for a name without quotes. */ name: string
  schema?: string
  /** By place in the result: `*` for all there are, a name, or undefined for what is worked out. */ columns: (string | undefined)[]
}
export function plainSelect(sql: string, kind: DbKind): PlainSelect | undefined {
  if (splitStatements(sql, kind).length !== 1) return undefined
  const { list, open } = tokens(sql, kind, 0),
    L = list.filter((x, i) => x.k !== ';' || i < list.length - 1),
    name = (x: Tok) => taken(x, kind)
  if (open || L[0]?.k !== 'SELECT') return undefined
  // At the top only: a subquery in a condition changes nothing about whose rows these are.
  let depth = 0
  const top = L.map((x) => {
      if (x.k === ')') depth--
      const at = depth
      if (x.k === '(') depth++
      return at === 0
    }),
    at = L.findIndex((x, i) => top[i] && x.k === 'FROM')
  if (
    at < 0 ||
    L.some(
      (x, i) =>
        top[i] &&
        /^(JOIN|UNION|EXCEPT|INTERSECT|MINUS|GROUP|HAVING|DISTINCT|UNIQUE|INTO|WINDOW|QUALIFY|CONNECT|PIVOT|UNPIVOT|APPLY|LATERAL|WITH|FINAL)$/.test(
          x.k
        )
    )
  )
    return undefined
  let i = at + 1
  if (L[i]?.k === 'ONLY') i++
  const parts: string[] = []
  for (; L[i]?.t === 'id'; i += 2) {
    parts.push(name(L[i]!))
    if (L[i + 1]?.k !== '.') {
      i++
      break
    }
  }
  if (!parts.length || parts.length > 2 || L[i]?.k === '(') return undefined
  const own = parts.at(-1)!,
    called = new Set([own])
  if (L[i]?.k === 'AS') i++
  if (L[i]?.t === 'id' && !STOP.has(L[i]!.k)) {
    called.clear()
    called.add(name(L[i++]!))
  }
  // Another table, or something nobody thought of.
  if (L[i] && !/^(WHERE|ORDER|LIMIT|OFFSET|FETCH|FOR|OPTION)$/.test(L[i]!.k)) return undefined
  const items: Tok[][] = [[]]
  let j = 1
  if (L[j]?.k === 'ALL') j++
  if (L[j]?.k === 'TOP') j += L[j + 1]?.k === '(' ? L.slice(j).findIndex((x) => x.k === ')') + 1 : 2
  for (; j < at; j++)
    if (top[j] && L[j]!.k === ',') items.push([])
    else items.at(-1)!.push(L[j]!)
  const columns = items.map((l) => {
    const x = l[1]?.k === '.' && called.has(name(l[0]!)) ? l.slice(2) : l
    if (x.length === 1 && x[0]!.k === '*') return '*'
    const [c, a, b] = x
    return c?.t === 'id' &&
      (x.length === 1 || (x.length === 2 && a!.t === 'id') || (x.length === 3 && a!.k === 'AS' && (b!.t === 'id' || b!.t === 'str')))
      ? name(c)
      : undefined
  })
  return { name: own, ...(parts.length > 1 ? { schema: parts[0]! } : {}), columns }
}
/** What can stand after the ON just before `pos`, by the foreign keys between the table joined last and those before it. */
export function joinConditions(sql: string, pos: number, kind: DbKind, model: TableInfo[]): string[] {
  const L = tokens(sql.slice(0, pos), kind, 0).list,
    on = L.findLastIndex((x) => x.k === 'ON'),
    eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  // Nothing but the start of one name since.
  if (on < 0 || L.slice(on + 1).some((x) => x.t !== 'id' && x.k !== '.')) return []
  // Only what this query itself names: not a subquery, nor the part before a UNION or after WITH.
  const own: number[] = []
  for (let i = on - 1, depth = 0; i >= 0 && (depth || !/^(SELECT|UNION|EXCEPT|INTERSECT|MINUS|;)$/.test(L[i]!.k)); i--)
    if (L[i]!.k === ')') depth++
    else if (L[i]!.k === '(') {
      if (!depth--) break
    } else if (!depth) own.unshift(i)
  const named = new Set(
      L.flatMap((x, i) => {
        if (x.t !== 'id') return []
        let j = i + 1
        // It may name its columns first.
        if (L[j]?.k === '(') while (j < L.length && L[j++]!.k !== ')');
        if (L[j]?.k !== 'AS') return []
        while (/^(NOT|MATERIALIZED)$/.test(L[++j]?.k ?? ''));
        return L[j]?.k === '(' ? [x.v.toLowerCase()] : []
      })
    ),
    refs: { name: string; info: TableInfo | undefined }[] = []
  for (const i of own) {
    if (!/^(FROM|JOIN|UPDATE|,)$/.test(L[i]!.k)) continue
    if (L[i + 1]?.t !== 'id') {
      refs.push({ name: '', info: undefined })
      continue
    }
    let j = i + 1
    while (L[j + 1]?.k === '.' && L[j + 2]?.t === 'id') j += 2
    const name = L[j]!.v,
      schema = j > i + 1 ? L[j - 2]!.v : undefined,
      info =
        !schema && named.has(name.toLowerCase())
          ? undefined
          : model.find((x) => eq(x.name, name) && (!schema || !x.schema || eq(x.schema, schema)))
    j++
    if (L[j]?.k === 'AS') j++
    refs.push({ name: L[j]?.t === 'id' && !STOP.has(L[j]!.k) ? L[j]!.v : name, info })
  }
  const last = refs.pop(),
    out = new Set<string>()
  if (!last?.info) return []
  const link = (from: typeof last, to: typeof last, fromFirst: boolean) => {
    if (from.info && to.info)
      for (const f of from.info.foreignKeys) {
        if (!eq(f.refTable, to.info.name) || (f.refSchema && to.info.schema && !eq(f.refSchema, to.info.schema))) continue
        out.add(
          f.columns
            .map((c, i) => {
              const a = `${prettyId(kind, from.name)}.${prettyId(kind, c)}`,
                b = `${prettyId(kind, to.name)}.${prettyId(kind, f.refColumns[i]!)}`
              return fromFirst ? `${a} = ${b}` : `${b} = ${a}`
            })
            .join(' AND ')
        )
      }
  }
  // The table joined last comes first.
  for (const x of refs.reverse()) {
    link(last, x, true)
    link(x, last, false)
  }
  return [...out]
}

export interface Scope {
  /** What can stand at the position: a table, a value such as a column, or rather a word of the language after one. */
  want: 'table' | 'value' | 'word'
  /** The tables whose columns can be named there, the closest first. */
  /** Without quotes in the case the database gives them. Without a schema it is the one at hand. */
  tables: { name: string; schema?: string; as?: string }[]
}
/** A name as the database takes it. */
const taken = (x: Tok, kind: DbKind): string =>
  x.k && familyOf(kind) === 'pg' ? x.v.toLowerCase() : x.k && kind === 'oracle' ? x.v.toUpperCase() : x.v
/** The same for comparing: where names without quotes are given a case of their own, two may differ in nothing else. */
export const caseCounts = (kind: DbKind): boolean => familyOf(kind) === 'pg' || kind === 'oracle'
const VALUES =
    /^(SELECT|DISTINCT|ALL|TOP|WHERE|PREWHERE|ON|HAVING|QUALIFY|SET|BY|AND|OR|NOT|XOR|LIKE|ILIKE|RLIKE|REGEXP|IN|IS|BETWEEN|CASE|WHEN|THEN|ELSE|RETURNING|ANY|SOME|ESCAPE|DIV|MOD|INTERVAL|USING|STRAIGHT_JOIN|HIGH_PRIORITY|SQL_NO_CACHE|SQL_CALC_FOUND_ROWS)$/,
  CLAUSE =
    /^(SELECT|FROM|JOIN|APPLY|WHERE|PREWHERE|ON|USING|HAVING|QUALIFY|SET|GROUP|ORDER|PARTITION|RETURNING|VALUES|WHEN|INTO|UPDATE|LIMIT|OFFSET|FETCH|WINDOW|FOR|WITH|DUPLICATE)$/,
  MIX = /^(UNION|EXCEPT|INTERSECT|MINUS)$/
/** What the statement is about at a position, for what to offer there. `pos` is where the word that is being typed begins. Undefined where that is anybody's guess. */
export function scopeAt(sql: string, pos: number, kind: DbKind): Scope | undefined {
  const id = (name: string) => (caseCounts(kind) ? name : name.toLowerCase()),
    { list: all } = tokens(sql, kind, 0),
    // The word itself says nothing yet.
    L = all
      .filter((x) => x.to <= pos || x.from > pos)
      // It joins, unless it stands behind SELECT, where it says how.
      .map((x, i, l) => (x.k === 'STRAIGHT_JOIN' && !/^(SELECT|DISTINCT|ALL)$/.test(l[i - 1]?.k ?? '') ? { ...x, k: 'JOIN' } : x)),
    at = L.filter((x) => x.to <= pos).length,
    before = L[at - 1]
  if (all.some((x) => x.t === 'str' && x.from < pos && pos < x.to)) return undefined
  let verb = L.findIndex((x) => x.k !== '(')
  if (!before || before.k === '.' || !/^(SELECT|WITH|INSERT|REPLACE|UPDATE|DELETE|MERGE|EXPLAIN)$/.test(L[verb]?.k ?? '')) return undefined
  const ends = new Map<number, number>(),
    open: number[] = []
  for (const [i, x] of L.entries())
    if (x.k === '(') open.push(i)
    else if (x.k === ')' && open.length) ends.set(open.pop()!, i)
  // Behind WITH stands what the statement does.
  if (L[verb]!.k === 'WITH')
    for (let i = verb + 1; i < L.length; i++)
      if (L[i]!.k === '(') i = ends.get(i) ?? L.length
      else if (/^(SELECT|INSERT|REPLACE|UPDATE|DELETE|MERGE)$/.test(L[i]!.k) && L[i - 1]!.k === ')') {
        verb = i
        break
      }
  const first = L[verb]!.k
  // The queries around the position, the closest first; a bracket that holds none belongs to the one it is in.
  const around = L.slice(0, at)
      .flatMap((x, i) => (x.k === '(' && (ends.get(i) ?? L.length) >= at && /^(SELECT|WITH)$/.test(L[i + 1]?.k ?? '') ? [i] : []))
      .reverse(),
    ctes = new Set(
      L.flatMap((x, i) => {
        if (x.t !== 'id' || !/^(WITH|RECURSIVE|,)$/.test(L[i - 1]?.k ?? '')) return []
        let j = i + 1
        if (L[j]?.k === '(') j = (ends.get(j) ?? L.length) + 1
        return L[j]?.k === 'AS' && /^(\(|NOT|MATERIALIZED)$/.test(L[j + 1]?.k ?? '') ? [id(taken(x, kind))] : []
      })
    ),
    tables: Scope['tables'] = [],
    shadowed = new Set<string>()
  let clause = '',
    since = -1
  for (const [n, start] of [...around, -1].entries()) {
    // Where the position is in this query: itself, or the bracket it is in.
    const here = n ? around[n - 1]! : at
    let end = start < 0 ? L.length : (ends.get(start) ?? L.length),
      from = start + 1,
      now = ''
    const own: number[] = [],
      seen: string[] = []
    for (let i = from; i < end; i++) {
      if (MIX.test(L[i]!.k)) {
        if (i < here) {
          from = i + 1
          own.length = 0
          continue
        }
        end = i
        break
      }
      own.push(i)
      // What is in brackets is another matter, unless the position is in there.
      if (L[i]!.k === '(') i = Math.min(ends.get(i) ?? L.length, end)
    }
    const begins = (i: number) =>
      L[i]!.t === 'id' &&
      CLAUSE.test(L[i]!.k) &&
      L[i - 1]?.k !== '.' &&
      !(/^(FROM|ON)$/.test(L[i]!.k) && L[i - 1]?.k === 'DISTINCT') &&
      !(L[i]!.k === 'WITH' && L[i + 1]?.k === 'TIES')
    const last = own.findLast((i) => i < here && begins(i)) ?? -1,
      // ON DUPLICATE KEY UPDATE sets, and names no table.
      sets = (i: number) => L[i]?.k === 'UPDATE' && L[i - 1]?.k === 'KEY',
      part = sets(last) ? 'SET' : (L[last]?.k ?? '')
    if (!n) {
      since = last
      clause = part
    }
    // What a query reads from does not see what else it reads from, and WITH nothing of what comes after it. LATERAL does.
    else if (/^(FROM|JOIN|USING|INTO|WITH|)$/.test(part) && L[here - 1]?.k !== 'LATERAL') continue
    for (const i of own) {
      const x = L[i]!
      if (begins(i)) now = x.k
      const names =
        (/^(FROM|JOIN|APPLY|INTO|UPDATE)$/.test(x.k) && !sets(i)) ||
        (x.k === 'MERGE' && i === verb && L[i + 1]?.k !== 'INTO') ||
        (x.k === ',' && /^(FROM|JOIN|UPDATE)$/.test(now)) ||
        (x.k === 'USING' && /^(MERGE|DELETE)$/.test(first))
      // ON sees what is joined up to it.
      if (!names || (i >= here && /^(ON|JOIN|FROM|APPLY)$/.test(part))) continue
      let j = i + 1
      while (/^(LATERAL|ONLY)$/.test(L[j]?.k ?? '')) j++
      const parts: string[] = []
      // Such as the database `default` of ClickHouse.
      if (L[j]?.t === 'id' && (!STOP.has(L[j]!.k) || L[j + 1]?.k === '.')) {
        parts.push(taken(L[j]!, kind))
        while (L[j + 1]?.k === '.' && L[j + 2]?.t === 'id') parts.push(taken(L[(j += 2)]!, kind))
        j++
      }
      // A query in brackets, or a function; both can have a name.
      const made = L[j]?.k === '(' && x.k !== 'INTO'
      if (made) j = (ends.get(j) ?? L.length) + 1
      else if (!parts.length) continue
      if (L[j]?.k === 'AS') j++
      const as = L[j]?.t === 'id' && !STOP.has(L[j]!.k) && L[j]!.from !== pos ? taken(L[j]!, kind) : undefined,
        name = parts.at(-1),
        label = as ?? name,
        called = label === undefined ? undefined : id(label)
      // INSERT INTO t SELECT … reads the others.
      if (x.k === 'INTO' && /^(INSERT|REPLACE)$/.test(first) && /^(SELECT|WHERE|GROUP|ORDER|HAVING)$/.test(clause)) continue
      // An inner name hides an outer one, whatever it stands for.
      if (called === undefined || shadowed.has(called)) continue
      seen.push(called)
      // Nobody knows the columns of these, nor those of another database.
      if (made || !name || parts.length > 2 || (parts.length === 1 && ctes.has(id(name)))) continue
      tables.push({ name, ...(parts.length > 1 ? { schema: parts.at(-2)! } : {}), ...(as ? { as } : {}) })
    }
    for (const x of seen) shadowed.add(x)
  }
  const prev = before.k,
    // What stands before the brackets that end here.
    held = prev === ')' ? [...ends].find(([, end]) => end === at - 1)?.[0] : undefined,
    // How many, or of which, and not yet what.
    how = (n: number): boolean =>
      L[n]?.k === 'TOP' ||
      (L[n]?.k === 'ON' && L[n - 1]?.k === 'DISTINCT') ||
      (L[n]?.k === 'PERCENT' && (L[n - 1]?.k === ')' || L[n - 2]?.k === 'TOP')) ||
      (L[n]?.k === 'TIES' && L[n - 1]?.k === 'WITH'),
    // SELECT * and t.* are whole, and so is what a word or a value ends.
    whole =
      !(how(held === undefined ? at - 2 : held - 1) && (held !== undefined || before.t === 'num')) &&
      !(/^(PERCENT|TIES)$/.test(prev) && how(at - 1)) &&
      ((before.t === 'id' && !VALUES.test(prev) && !CLAUSE.test(prev)) ||
        /^(num|str)$/.test(before.t) ||
        prev === ')' ||
        (prev === '*' && /^(SELECT|DISTINCT|ALL|,|\.)$/.test(L[at - 2]?.k ?? '')))
  if (prev === 'AS') return undefined
  if (prev === 'MERGE') return { want: 'table', tables }
  if (/^(FROM|JOIN|APPLY|INTO|UPDATE)$/.test(clause) || (clause === 'USING' && /^(MERGE|DELETE)$/.test(first))) {
    // The columns of INSERT INTO t (…).
    const list = clause === 'INTO' && L.slice(since, at).some((x, i) => x.k === '(' && (ends.get(since + i) ?? L.length) >= at)
    if (list) return whole ? undefined : { want: 'value', tables }
    return { want: whole ? 'word' : 'table', tables }
  }
  if (/^(LIMIT|OFFSET|FETCH|VALUES|FOR|WITH|WINDOW|)$/.test(clause)) return undefined
  if (/^(GROUP|ORDER|PARTITION|DUPLICATE)$/.test(prev)) return { want: 'word', tables }
  return { want: whole ? 'word' : 'value', tables }
}

/** What the queries of the table view call the table, where that is not its name. */
export const viewAlias = (kind: DbKind): string | undefined =>
  (({ sqlserver: 't', oracle: 't', couchbase: 'd' }) as Partial<Record<DbKind, string>>)[kind]
/** What stands before the filter or the order of the table view. */
export const viewHead = (kind: DbKind, table: string, part: 'where' | 'order'): string =>
  `SELECT * FROM ${quoteId(kind, table)} ${viewAlias(kind) ?? ''} ${part === 'where' ? 'WHERE' : 'ORDER BY'} `
/** Words that stand where a column could, and what databases have besides the columns of a table. */
const NO_COLUMN =
    /^(_.*|[@#$:].*|current_.*|local(time|timestamp)|utc_.*|null|true|false|unknown|default|exists|array|row|sysdate|systimestamp|(session|db)timezone|user|(session|system)_user|uid|level|prior|rownum|rowid|ora_rowscn|ctid|[xc](min|max)|oid|tableoid|gp_segment_id|crdb_internal.*|nan|inf(inity)?|maxvalue|binary)$/i,
  AFTER_VALUE = /^(AND|OR|XOR|IS|IN|NOT|LIKE|ILIKE|RLIKE|REGEXP|SIMILAR|GLOB|BETWEEN|COLLATE|ESCAPE|ASC|DESC|NULLS|WHEN|THEN|ELSE|END|AT|DIV|MOD)$/,
  /** Brackets behind these hold values of the query itself, and not what a function makes of them. */
  BEFORE_GROUP = /^(WHERE|BY|AND|OR|XOR|NOT|IN|BETWEEN|LIKE|CASE|WHEN|THEN|ELSE)$/
/** Likely mistakes in the filter or the order of the table view, by their place in the text. `columns`: all of the table, or none while they are not known. */
export function lintPart(kind: DbKind, table: string, columns: string[], part: 'where' | 'order', text: string): Finding[] {
  if (!text.trim() || text.length > 20_000) return []
  const head = viewHead(kind, table, part),
    sql = head + text,
    model: TableInfo = {
      name: table,
      kind: 'table',
      columns: columns.map((name) => ({ name, type: '', nullable: true })),
      indexes: [],
      foreignKeys: []
    },
    // Of other tables nothing is known here.
    out = lint(sql, kind, [model]).filter((f) => f.from >= head.length && f.rule !== 'unknown-table')
  if (columns.length && !/^(mongodb|couchbase|dynamodb|jdbc|jdbcticks)$/.test(kind) && !out.some((f) => /^(unclosed|paren)$/.test(f.rule))) {
    const L = tokens(sql, kind, 0).list,
      same = (s: string) => (caseCounts(kind) ? s : s.toLowerCase()),
      names = new Set(columns.map(same)),
      sure = [true]
    // Each takes a look at the whole text, and nobody reads more of them.
    let looks = 30
    for (const [i, x] of L.entries()) {
      const prev = L[i - 1],
        next = L[i + 1]
      if (/^[([{]$/.test(x.k))
        sure.push(x.k === '(' && sure.at(-1)! && (prev?.t === 'op' || BEFORE_GROUP.test(prev?.k ?? '')) && !/^(SELECT|WITH)$/.test(next?.k ?? ''))
      else if (/^[)\]}]$/.test(x.k)) sure.pop()
      if (
        x.from >= head.length &&
        x.t === 'id' &&
        sure.at(-1) &&
        !names.has(same(taken(x, kind))) &&
        !/^(\.|:|::)$/.test(prev?.k ?? '') &&
        // Some databases ask more behind IS than others: JSON, NORMALIZED, INFINITE.
        prev?.k !== 'IS' &&
        !(prev?.k === 'NOT' && L[i - 2]?.k === 'IS') &&
        (!next || (next.t === 'op' ? !/^[.([{]$/.test(next.k) : AFTER_VALUE.test(next.k))) &&
        // A UUID of CQL has no quotes.
        !(isCql(kind) && (prev?.k === '-' || next?.k === '-')) &&
        // Without a column of that name SQLite reads it as a text.
        (x.k ? !NO_COLUMN.test(x.v) && ![VALUES, CLAUSE, AFTER_VALUE].some((r) => r.test(x.k)) : kind !== 'sqlite') &&
        looks-- > 0 &&
        scopeAt(sql, x.from, kind)?.want === 'value'
      )
        out.push({ rule: 'unknown-column', from: x.from, to: x.to, names: [x.v, table], serious: false })
    }
  }
  return out.map((f) => ({ ...f, from: f.from - head.length, to: f.to - head.length })).sort((a, b) => a.from - b.from)
}
