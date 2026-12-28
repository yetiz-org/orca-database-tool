// Conditions for one column, as a person puts them together without writing SQL.
import { isCql, isJdbc, isMy, isPg, literal, prettyId, quoteId, written as behind } from './dialects.ts'
import type { Cell, Column, DbKind } from './types.ts'

export type Op = '=' | '<>' | '>' | '>=' | '<' | '<=' | 'contains' | 'starts' | 'ends' | 'null' | 'notnull' | 'in' | 'notin'

/** The type without what it is wrapped in or how long it is. */
const plainType = (c: Column): string => {
  const t = c.type.toLowerCase().trim(),
    inner = /^(?:nullable|lowcardinality)\((.*)\)$/.exec(t)
  return inner ? plainType({ ...c, type: inner[1]! }) : t
}
const isChar = (t: string) => /^(n?char|character|bpchar)(\(|$)/.test(t)
/** Types PostgreSQL cannot compare at all, or only by their size. */
const PG_ODD = /^(json|xml|point|line|lseg|box|path|polygon|circle)(\[|$)/

const MY_GEO = /^(multi)?(point|linestring|polygon)$|^geom/

/** How a column and a value are written so that what is seen can be compared; none for types the database cannot compare. `ordered`: greater and less mean something. */
function compared(kind: DbKind, c: Column): { sql: string; value: (v: Cell) => string; ordered: boolean } | undefined {
  const t = plainType(c),
    q = `${kind === 'couchbase' ? 'd.' : ''}${prettyId(kind, c.name)}`,
    value = (v: Cell) => literal(kind, v, c.type, c.kind),
    usual = { sql: q, value, ordered: true },
    asText = (sql: string) => ({ sql, value: (v: Cell) => literal(kind, v === null ? null : String(v)), ordered: false })
  if (isPg(kind)) {
    // 0.1 of single precision is no 0.1 of another number, unless it is read as one.
    if (/^(real|float4)$/.test(t)) return { ...usual, value: (v) => literal(kind, v === null ? null : String(v)) }
    if (PG_ODD.test(t)) return asText(`${q}::text`)
    // The blanks at the end are shown, but do not count.
    if (isChar(t)) return { ...usual, value: (v) => value(typeof v === 'string' ? v.trimEnd() : v) }
  } else if (isMy(kind)) {
    if (/^float\b/.test(t)) return { ...usual, sql: `(CAST(${q} AS CHAR) + 0e0)` }
    if (t === 'json') return asText(`CAST(${q} AS CHAR) COLLATE utf8mb4_bin`)
    if (MY_GEO.test(t)) return { ...usual, ordered: false }
  } else if (kind === 'sqlserver') {
    if (/^(text|ntext|xml)$/.test(t)) return asText(`CAST(${q} AS nvarchar(max))`)
    if (t === 'image') return { ...usual, sql: `CAST(${q} AS varbinary(max))`, ordered: false }
    if (/^(geography|geometry)$/.test(t)) return undefined
  } else if (kind === 'oracle') {
    if (t === 'binary_float') return { ...usual, value: (v) => value(v).replace(/^([+-]?[\d.]+(?:e[+-]?\d+)?)d$/i, '$1f') }
    if (/lob$|^long|xmltype|^bfile|^json|sdo_|^clob|object/.test(t)) return undefined
  } else if (kind === 'clickhouse') {
    if (t === 'float32') return { ...usual, value: (v) => (v === null ? 'NULL' : `toFloat32(${value(v)})`) }
    if (c.kind === 'json') return asText(`toJSONString(${q})`)
  }
  return usual
}
/** A column as the text that is seen; none where that is not known to the database. `end`: up to its end, too. */
function written(kind: DbKind, c: Column): { sql: string; end: boolean } | undefined {
  const t = plainType(c),
    q = quoteId(kind, c.name),
    all = (sql: string) => ({ sql, end: true })
  if (c.kind === 'binary') return undefined
  // 1e10 is seen as 10000000000, but written in the short way by the database.
  if (/^(real|float\d*|double( precision)?|binary_(float|double))\b/.test(t)) return undefined
  if (isPg(kind)) {
    const own = kind === 'postgres' || kind === 'greenplum'
    // As it is sent: a cast drops the blanks of char, and adds /32 to an address.
    if (isChar(t)) return all(own ? `concat(${q})` : `${q}::text`)
    if (/^(inet|cidr)$/.test(t)) return own ? all(`concat(${q})`) : undefined
    return all(`${q}::text`)
  }
  if (isMy(kind)) return /^bit\b/.test(t) || MY_GEO.test(t) ? undefined : all(`CAST(${q} AS CHAR)`)
  if (kind === 'sqlserver') {
    if (/^(real|float|money|smallmoney|bit|datetimeoffset|image|geography|geometry|hierarchyid|sql_variant)\b/.test(t)) return undefined
    if (/^(datetime|smalldatetime|time)/.test(t)) return { sql: `CONVERT(nvarchar(max), ${q}, 121)`, end: false }
    return all(`CAST(${q} AS nvarchar(max))`)
  }
  if (kind === 'oracle') {
    if (/^n?clob$/.test(t)) return all(q)
    if (c.kind === 'number' && !/^binary_/.test(t)) return all(`TO_CHAR(${q})`)
    if (t === 'date') return { sql: `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS')`, end: false }
    if (/^timestamp(\(\d+\))?$/.test(t)) return { sql: `TO_CHAR(${q}, 'YYYY-MM-DD HH24:MI:SS.FF')`, end: false }
    return /char|^rowid/.test(t) ? all(`TO_CHAR(${q})`) : undefined
  }
  if (kind === 'clickhouse') return all(c.kind === 'json' ? `toJSONString(${q})` : `toString(${q})`)
  return all(isJdbc(kind) ? `CAST(${q} AS VARCHAR(4000))` : `CAST(${q} AS TEXT)`)
}

/** How the database writes any other value, though it is not what is seen: to look through a whole table for a text. */
function castText(kind: DbKind, c: Column): string | undefined {
  const q = quoteId(kind, c.name)
  if (c.kind === 'binary' || compared(kind, c) === undefined) return undefined
  if (isPg(kind)) return `${q}::text`
  if (isMy(kind)) return MY_GEO.test(plainType(c)) ? undefined : `CAST(${q} AS CHAR)`
  if (kind === 'sqlserver') return `CAST(${q} AS nvarchar(max))`
  if (kind === 'oracle') return `TO_CHAR(${q})`
  if (kind === 'clickhouse') return `toString(${q})`
  return isJdbc(kind) ? `CAST(${q} AS VARCHAR(4000))` : `CAST(${q} AS TEXT)`
}
/** Whether a column holds a text somewhere, without regard to case where the database can. Without a type that can be read as text, nothing; `loose`: then as the database writes it. */
export function likeSql(
  kind: DbKind,
  c: Column,
  text: string,
  at: 'contains' | 'starts' | 'ends' = 'contains',
  loose = false
): string | undefined {
  kind = behind(kind)
  const cast = loose ? castText(kind, c) : undefined,
    w = written(kind, c) ?? (cast ? { sql: cast } : undefined),
    t = plainType(c)
  if (!w) return undefined
  const trims = isChar(t) || /^fixedstring/.test(t),
    // Of a text of fixed length nobody sees where it ends.
    part =
      trims && (at === 'ends' || kind === 'clickhouse' || (isPg(kind) && !w.sql.startsWith('concat')))
        ? // Blanks alone are looked for as they are: nothing would be found everywhere.
          text.replace(/[\s\0]+$/, '') || text
        : text,
    sql = trims && at === 'ends' && kind !== 'clickhouse' ? `RTRIM(${w.sql})` : w.sql,
    // The sign that escapes, too; and only SQL Server gives [ a meaning.
    esc = part.replace(kind === 'sqlserver' ? /[!%_[]/g : /[!%_]/g, '!$&'),
    pat = literal(kind, `${at === 'starts' ? '' : '%'}${esc}${at === 'ends' ? '' : '%'}`)
  if (isPg(kind)) return `${sql} ILIKE ${pat} ESCAPE '!'`
  if (kind === 'clickhouse')
    return at === 'ends'
      ? `endsWith(lowerUTF8(${sql}), lowerUTF8(${literal(kind, part)}))`
      : `positionCaseInsensitiveUTF8(${sql}, ${literal(kind, part)}) ${at === 'starts' ? '= 1' : '> 0'}`
  if (kind === 'oracle' || isJdbc(kind)) return `UPPER(${sql}) LIKE UPPER(${pat}) ESCAPE '!'`
  return `${sql} LIKE ${pat} ESCAPE '!'`
}

/** What a filter on this column can say. */
export function opsOf(kind: DbKind, c: Column): Op[] {
  kind = behind(kind)
  if (kind === 'redis') return []
  if (isCql(kind)) return ['=', '>', '>=', '<', '<=', 'in']
  const by = compared(kind, c),
    odd = kind === 'mongodb' && /^(object|array|regex|javascript|binary|mixed)/.test(c.type),
    w =
      kind === 'mongodb'
        ? /string/.test(c.type)
          ? { end: true }
          : undefined
        : /^(dynamodb|couchbase)$/.test(kind)
          ? undefined
          : written(kind, c)
  return [
    ...(by && !odd ? (['=', '<>'] as const) : []),
    ...(by?.ordered && !odd ? (['>', '>=', '<', '<='] as const) : []),
    ...(w ? (['contains', 'starts'] as const) : []),
    ...(w?.end ? (['ends'] as const) : []),
    ...(by && !odd ? (['in', 'notin'] as const) : []),
    'null',
    'notnull'
  ]
}

/** The column to count the values of, where the database can. */
export function countedBy(kind: DbKind, c: Column): string | undefined {
  if (!isPg(kind) && !isMy(kind) && !['sqlserver', 'oracle', 'sqlite', 'clickhouse'].includes(kind)) return undefined
  const sql = compared(kind, c)?.sql,
    exact = kind === 'sqlserver' ? /^(?:(decimal|numeric)|(small)?money)/.exec(plainType(c)) : null
  // As in exactColumn: as numbers they would lose digits.
  return exact ? `CONVERT(varchar(64), ${sql}${exact[1] ? '' : ', 2'})` : sql
}

/** A cell as the shell of MongoDB writes a value of this type. */
function mongoValue(v: Cell, type: string): string {
  if (typeof v !== 'string') return JSON.stringify(v)
  const q = JSON.stringify(v)
  if (type === 'objectId') return `ObjectId(${q})`
  if (type === 'uuid') return `UUID(${q})`
  if (type === 'date') return `ISODate(${q})`
  if (/^(number|int|long|double|decimal)$/.test(type) && /^-?\d+(\.\d+)?$/.test(v))
    return type === 'decimal' ? `NumberDecimal(${q})` : Number.isSafeInteger(Number(v)) || v.includes('.') ? v : `NumberLong(${q})`
  return type === 'bool' && /^(true|false)$/i.test(v) ? v.toLowerCase() : q
}
function mongoCondition(c: Column, op: Op, l: Cell[]): string {
  const v = mongoValue(l[0] ?? null, c.type),
    list = `[${l.map((x) => mongoValue(x, c.type)).join(', ')}]`,
    like = (x: string) => `{ $regex: ${JSON.stringify(x)}, $options: "i" }`,
    plain = String(l[0] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    is: Record<Op, string> = {
      '=': v,
      '<>': `{ $ne: ${v} }`,
      '>': `{ $gt: ${v} }`,
      '>=': `{ $gte: ${v} }`,
      '<': `{ $lt: ${v} }`,
      '<=': `{ $lte: ${v} }`,
      contains: like(plain),
      starts: like(`^${plain}`),
      ends: like(`${plain}$`),
      null: 'null',
      notnull: '{ $ne: null }',
      in: `{ $in: ${list} }`,
      notin: `{ $nin: ${list} }`
    }
  return `{ ${JSON.stringify(c.name)}: ${is[op]} }`
}
/** One condition. NULL among the values of a list is asked for on its own, as IN never finds it. */
export function condition(kind: DbKind, c: Column, op: Op, values: Cell[]): string {
  kind = behind(kind)
  if (kind === 'mongodb') return mongoCondition(c, op, values)
  const { sql: q, value: lit } = compared(kind, c) ?? { sql: prettyId(kind, c.name), value: (v: Cell) => literal(kind, v) },
    column = `${kind === 'couchbase' ? 'd.' : ''}${prettyId(kind, c.name)}`,
    [first = null] = values
  switch (op) {
    case 'null':
      return `${column} IS NULL`
    case 'notnull':
      return `${column} IS NOT NULL`
    case 'contains':
    case 'starts':
    case 'ends':
      return likeSql(kind, c, String(first ?? ''), op) ?? ''
    case 'in':
    case 'notin': {
      const not = op === 'notin',
        l = values.filter((v) => v !== null),
        parts = [
          ...(l.length === 1
            ? [`${q} ${not ? '<>' : '='} ${lit(l[0]!)}`]
            : l.length
              ? [`${q} ${not ? 'NOT ' : ''}IN (${l.map(lit).join(', ')})`]
              : []),
          ...(values.length > l.length ? [`${column} IS ${not ? 'NOT ' : ''}NULL`] : [])
        ]
      return parts.length > 1 ? `(${parts.join(not ? ' AND ' : ' OR ')})` : (parts[0] ?? '')
    }
    default:
      return first === null ? `${column} IS ${op === '<>' ? 'NOT ' : ''}NULL` : `${q} ${op} ${lit(first)}`
  }
}
/** Both have to hold. */
export function both(kind: DbKind, a: string, b: string): string {
  if (!b) return a
  const was = a.trim()
  if (!was || (kind === 'mongodb' && /^\{\s*\}$/.test(was))) return b
  if (kind === 'mongodb') return `{ $and: [${was}, ${b}] }`
  // CQL knows no parentheses around conditions.
  return isCql(kind) ? `${was} AND ${b}` : `(${was}) AND ${b}`
}

/** The values a type lists itself: `enum('a','b')` of MySQL, `Enum8('a' = 1)` of ClickHouse. */
export function enumValues(type: string): string[] | undefined {
  const m = /^(?:Nullable\()?enum(?:8|16)?\((.*)\)$/is.exec(type.trim())
  if (!m) return undefined
  return [...m[1]!.matchAll(/'((?:[^'\\]|\\.|'')*)'/g)].map((x) => x[1]!.replaceAll("''", "'").replace(/\\(.)/g, '$1'))
}
