import type { DbKind } from './types.ts'

interface Statement {
  text: string
  start: number
  end: number
  /** 'batch' keeps GO batches whole. */ repeat?: number
}

type Family = 'pg' | 'mysql' | 'mssql' | 'oracle' | 'sqlite' | 'clickhouse' | 'cql' | 'mongo' | 'redis' | 'generic'

export function familyOf(kind: DbKind): Family {
  switch (kind) {
    case 'postgres':
    case 'cockroachdb':
    case 'redshift':
    case 'greenplum':
      return 'pg'
    case 'mysql':
    case 'mariadb':
      return 'mysql'
    case 'sqlserver':
      return 'mssql'
    case 'oracle':
      return 'oracle'
    case 'sqlite':
      return 'sqlite'
    case 'clickhouse':
      return 'clickhouse'
    case 'cassandra':
    case 'keyspaces':
      return 'cql'
    case 'mongodb':
      return 'mongo'
    case 'redis':
      return 'redis'
    default:
      return 'generic'
  }
}

/** Index just past the token (string, comment, quoted name) that starts at `i`, or `i` when none does. */
export function skipToken(sql: string, i: number, family: Family): number {
  const c = sql[i],
    n = sql[i + 1]
  if (c === '-' && n === '-') return lineEnd(sql, i)
  if (c === '#' && family === 'mysql') return lineEnd(sql, i)
  if (c === '/' && n === '/' && (family === 'mongo' || family === 'cql')) return lineEnd(sql, i)
  if (c === '/' && n === '*') {
    // PostgreSQL and SQL Server nest block comments; the others end at the first */.
    const nests = family === 'pg' || family === 'mssql'
    let depth = 1,
      j = i + 2
    while (j < sql.length && depth > 0) {
      if (sql[j] === '*' && sql[j + 1] === '/') {
        depth--
        j += 2
      } else if (nests && sql[j] === '/' && sql[j + 1] === '*') {
        depth++
        j += 2
      } else j++
    }
    return j
  }
  if (c === "'" || c === '"' || c === '`') {
    if (c === '`' && family !== 'mysql' && family !== 'clickhouse' && family !== 'sqlite' && family !== 'mongo' && family !== 'generic')
      return i
    const backslash =
      family === 'mysql' || family === 'clickhouse' || family === 'mongo'
        ? c !== '`' || family !== 'mysql'
        : family === 'pg' && c === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? '')
    let j = i + 1
    while (j < sql.length) {
      if (backslash && sql[j] === '\\') {
        j += 2
        continue
      }
      if (sql[j] === c) {
        if (sql[j + 1] === c && family !== 'mongo') {
          j += 2
          continue
        }
        return j + 1
      }
      j++
    }
    return sql.length
  }
  if (c === '[' && (family === 'mssql' || family === 'sqlite')) {
    let j = i + 1
    while (j < sql.length) {
      if (sql[j] === ']') {
        if (sql[j + 1] === ']') {
          j += 2
          continue
        }
        return j + 1
      }
      j++
    }
    return sql.length
  }
  if (c === '$' && (family === 'pg' || family === 'cql') && !/[\w$]/.test(sql[i - 1] ?? '')) {
    const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 70))?.[0]
    if (tag) {
      const e = sql.indexOf(tag, i + tag.length)
      return e < 0 ? sql.length : e + tag.length
    }
  }
  if (family === 'oracle' && (c === 'q' || c === 'Q') && n === "'" && !/[\w$#]/.test(sql[i - 1] ?? '')) {
    const open = sql[i + 2] ?? '',
      close = ({ '[': ']', '(': ')', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open
    const e = sql.indexOf(`${close}'`, i + 3)
    return e < 0 ? sql.length : e + 2
  }
  return i
}
const lineEnd = (s: string, i: number) => {
  const e = s.indexOf('\n', i)
  return e < 0 ? s.length : e
}

/** The statement without leading comments and blanks. */
export function stripLeading(sql: string, family: Family): string {
  let i = 0
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i]!)) i++
    const isComment =
      sql.startsWith('--', i) ||
      sql.startsWith('/*', i) ||
      (family === 'mysql' && sql[i] === '#') ||
      (sql.startsWith('//', i) && (family === 'mongo' || family === 'cql'))
    // MySQL runs what is inside /*! … */, so it is no comment.
    if (!isComment || (family === 'mysql' && sql.startsWith('/*!', i)) || i >= sql.length) return sql.slice(i)
    i = skipToken(sql, i, family)
  }
}

/** Splits a script into statements, keeping offsets into the source. With `part`, `sql` is whole lines of a longer script: while there is more, the last statement is left out, and `part` says where that starts. */
export function splitStatements(sql: string, kind: DbKind, part?: { delimiter: string; end: number; more: boolean }): Statement[] {
  const family = familyOf(kind)
  if (part) part.end = sql.length
  if (family === 'redis') return splitLines(sql)
  if (family === 'mssql') {
    const l = splitGo(sql)
    if (part?.more) part.end = l.pop()!.start
    return l.flatMap((b) => splitBatch(sql, b))
  }
  const out: Statement[] = []
  let start = 0,
    delimiter = part?.delimiter ?? ';',
    i = 0,
    depth = 0
  let block = false // inside a body that owns its semicolons
  let words: string[] = [],
    last = ''
  const push = (end: number, next: number) => {
    add(out, sql, start, end, family)
    start = next
    block = false
    depth = 0
    words = []
  }
  while (i < sql.length) {
    const atLineStart = i === 0 || sql[i - 1] === '\n'
    if (atLineStart && family === 'mysql') {
      const m = /^[ \t]*delimiter[ \t]+(\S+)[ \t]*(?:\r?\n|$)/i.exec(sql.slice(i, i + 200))
      if (m) {
        push(i, i + m[0].length)
        delimiter = m[1]!
        i += m[0].length
        continue
      }
    }
    if (atLineStart && family === 'oracle') {
      const m = /^[ \t]*\/[ \t]*(?:\r?\n|$)/.exec(sql.slice(i, i + 100))
      if (m) {
        push(i, i + m[0].length)
        i += m[0].length
        continue
      }
    }
    const j = skipToken(sql, i, family)
    if (j > i) {
      i = j
      continue
    }
    if (family === 'mongo') {
      if ('([{'.includes(sql[i]!)) depth++
      else if (')]}'.includes(sql[i]!)) depth = Math.max(0, depth - 1)
      if (depth === 0 && (sql[i] === ';' || (sql[i] === '\n' && startsMongoStatement(sql, i + 1)))) {
        push(i, i + 1)
      }
      i++
      continue
    }
    let w = /[A-Za-z_]/.test(sql[i]!) && !/[\w$@#.]/.test(sql[i - 1] ?? '') ? /^[\w$#]+/.exec(sql.slice(i, i + 80))![0] : ''
    // MySQL ends at a delimiter like $$ even where it touches a word.
    if (w && delimiter !== ';') {
      const cut = w.indexOf(delimiter)
      if (cut >= 0) w = w.slice(0, cut)
    }
    if (w) {
      const u = w.toUpperCase()
      if (words.length < 12) words.push(u)
      if (family === 'oracle' && !block) block = opensPlsql(words)
      // BEGIN BATCH …; …; APPLY BATCH is one statement.
      if (family === 'cql' && words[0] === 'BEGIN') block = !(u === 'BATCH' && last === 'APPLY')
      if ((family === 'sqlite' || family === 'mysql' || family === 'pg') && isRoutineHead(words, family)) {
        // CREATE TRIGGER … BEGIN … END, with CASE … END inside.
        const prev = /(\w+)\s*$/.exec(sql.slice(Math.max(0, i - 40), i))?.[1]?.toUpperCase()
        if (
          u === 'BEGIN' ||
          (u === 'CASE' && prev !== 'END') ||
          (depth > 0 &&
            family === 'mysql' &&
            /^(IF|LOOP|WHILE|REPEAT)$/.test(u) &&
            prev !== 'END' &&
            !(u === 'IF' && /^\s*(NOT\s+)?EXISTS/i.test(sql.slice(i + 2, i + 24))) &&
            !/^\s*\(/.test(u === 'REPEAT' ? sql.slice(i + 6, i + 10) : ''))
        )
          depth++
        else if (u === 'END') depth = Math.max(0, depth - 1)
      }
      last = u
      i += w.length
      continue
    }
    if (!block && depth === 0 && sql.startsWith(delimiter, i)) {
      push(i, i + delimiter.length)
      i += delimiter.length
      continue
    }
    i++
  }
  if (part?.more) Object.assign(part, { delimiter, end: start })
  else push(sql.length, sql.length)
  return out
}

function add(out: Statement[], sql: string, start: number, end: number, family: Family, repeat?: number): void {
  let text = sql.slice(start, end)
  const lead = text.length - text.trimStart().length
  text = text.trim()
  if (!text || !stripLeading(text, family).trim()) return
  out.push({ text, start: start + lead, end: start + lead + text.length, ...(repeat ? { repeat } : {}) })
}
function opensPlsql(w: string[]): boolean {
  if (w[0] === 'DECLARE' || w[0] === 'BEGIN') return true
  if (w[0] !== 'CREATE') return false
  const k = w.slice(1).filter((x) => !/^(OR|REPLACE|EDITIONABLE|NONEDITIONABLE)$/.test(x))
  return /^(FUNCTION|PROCEDURE|PACKAGE|TRIGGER)$/.test(k[0] ?? '') || (k[0] === 'TYPE' && k.includes('BODY'))
}
function isRoutineHead(w: string[], family: Family): boolean {
  if (w[0] !== 'CREATE') return false
  if (family === 'pg') return w.includes('ATOMIC') && (w.includes('FUNCTION') || w.includes('PROCEDURE'))
  return w.slice(1, 9).some((x) => x === 'TRIGGER' || (family === 'mysql' && (x === 'PROCEDURE' || x === 'FUNCTION' || x === 'EVENT')))
}
function startsMongoStatement(sql: string, i: number): boolean {
  return /^\s*(db\b|show\s|use\s|\/\/)/.test(sql.slice(i, i + 200))
}
function splitLines(text: string): Statement[] {
  const out: Statement[] = []
  let pos = 0
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t && !t.startsWith('#') && !t.startsWith('//')) {
      const s = pos + line.indexOf(t)
      out.push({ text: t, start: s, end: s + t.length })
    }
    pos += line.length + 1
  }
  return out
}
function splitGo(sql: string): { start: number; end: number; repeat?: number }[] {
  const out: { start: number; end: number; repeat?: number }[] = []
  let start = 0,
    i = 0
  while (i < sql.length) {
    if (i === 0 || sql[i - 1] === '\n') {
      const m = /^[ \t]*go(?:[ \t]+(\d+))?[ \t]*(?:--[^\n]*)?(?:\r?\n|$)/i.exec(sql.slice(i, i + 300))
      if (m) {
        out.push({ start, end: i, ...(m[1] ? { repeat: Math.min(1000, Number(m[1])) } : {}) })
        i += m[0].length
        start = i
        continue
      }
    }
    const j = skipToken(sql, i, 'mssql')
    i = j > i ? j : i + 1
  }
  out.push({ start, end: sql.length })
  return out
}
/** T-SQL variables live for a whole batch, so a batch is split only when nothing in it needs to stay together. */
function splitBatch(sql: string, b: { start: number; end: number; repeat?: number }): Statement[] {
  const out: Statement[] = []
  const words =
    /\b(declare|begin|create\s+(or\s+alter\s+)?(proc|procedure|function|trigger|view|schema)|alter\s+(proc|procedure|function|trigger|view)|if|while|try)\b/i
  let probe = '',
    i = b.start
  const cuts: number[] = []
  while (i < b.end) {
    const j = skipToken(sql, i, 'mssql')
    if (j > i) {
      probe += ' '
      i = j
      continue
    }
    if (sql[i] === ';') cuts.push(i)
    probe += sql[i]
    i++
  }
  if (b.repeat || words.test(probe)) {
    add(out, sql, b.start, b.end, 'mssql', b.repeat)
    return out
  }
  let start = b.start
  for (const c of cuts) {
    if (c < b.end) {
      add(out, sql, start, c, 'mssql')
      start = c + 1
    }
  }
  add(out, sql, start, b.end, 'mssql')
  return out
}

/** The statement under the cursor; between two, the one just finished. */
export function statementAt(list: Statement[], pos: number): Statement | undefined {
  return list.find((s) => pos >= s.start && pos <= s.end + 1) ?? [...list].reverse().find((s) => s.end < pos) ?? list[0]
}

/** Code with strings, comments and quoted names blanked, for keyword checks. */
export function codeOnly(sql: string, kind: DbKind): string {
  const family = familyOf(kind)
  let out = '',
    i = 0
  while (i < sql.length) {
    if (family === 'mysql' && sql.startsWith('/*!', i)) {
      out += ' '
      i += 3
      while (/\d/.test(sql[i] ?? '')) i++
      continue
    }
    const j = skipToken(sql, i, family)
    if (j > i) {
      out += ' '
      i = j
    } else out += sql[i++]
  }
  return out
}

/** A comment could hide what is put after the text. */
export function hasComment(sql: string, kind: DbKind): boolean {
  const family = familyOf(kind)
  for (let i = 0; i < sql.length;) {
    const j = skipToken(sql, i, family)
    if (j > i) {
      if (/^(--|\/\*|#|\/\/)/.test(sql.slice(i, i + 2))) return true
      i = j
    } else i++
  }
  return false
}

interface Classified {
  /** Certainly reads only. */ read: boolean
  /** Why the statement deserves a question first. */ danger?: 'drop' | 'truncate' | 'update-all' | 'delete-all' | 'flush'
}

const MONGO_READ =
  /^\s*(show\s|use\s|db\s*$|db\s*\.\s*(?:getCollectionNames|getName|stats|version|serverStatus|hostInfo)\s*\(|db\s*(?:\.\s*[\w$]+|\.\s*getCollection\s*\([^)]*\)|\[[^\]]*\])\s*\.\s*(find|findOne|countDocuments|estimatedDocumentCount|count|distinct|getIndexes|stats|aggregate|explain)\s*\()/
const REDIS_READ = new Set(
  'GET MGET STRLEN GETRANGE EXISTS TYPE TTL PTTL KEYS SCAN HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSCAN LRANGE LLEN LINDEX SMEMBERS SCARD SISMEMBER SSCAN SRANDMEMBER SINTER SUNION SDIFF ZRANGE ZREVRANGE ZRANGEBYSCORE ZREVRANGEBYSCORE ZCARD ZSCORE ZRANK ZCOUNT ZSCAN XRANGE XREVRANGE XLEN XINFO INFO PING ECHO DBSIZE TIME SELECT OBJECT MEMORY DUMP BITCOUNT GETBIT RANDOMKEY LASTSAVE COMMAND PFCOUNT GEOPOS GEODIST'.split(
    ' '
  )
)

export function classify(sql: string, kind: DbKind): Classified {
  const family = familyOf(kind)
  const code = codeOnly(sql, kind).trim()
  if (family === 'mongo') {
    // Method names inside strings are blanked by codeOnly, so test the source for the shape and the code for $out / $merge.
    // A $ can be written as an escape.
    const read = MONGO_READ.test(sql) && !/\$(out|merge)\b/.test(sql.replace(/\\(?:u0024|u\{0*24\}|x24)/gi, '$'))
    if (/\.\s*drop(Database)?\s*\(/.test(code)) return { read: false, danger: 'drop' }
    if (/\.\s*deleteMany\s*\(\s*(\{\s*\}\s*)?\)/.test(code)) return { read: false, danger: 'delete-all' }
    return { read }
  }
  if (family === 'redis') {
    const w = code.split(/\s+/),
      c = (w[0] ?? '').toUpperCase()
    if (c === 'FLUSHALL' || c === 'FLUSHDB') return { read: false, danger: 'flush' }
    return {
      read: REDIS_READ.has(c) || (c === 'CONFIG' && w[1]?.toUpperCase() === 'GET') || (c === 'CLIENT' && w[1]?.toUpperCase() === 'LIST')
    }
  }
  const up = code.toUpperCase().replace(/\s+/g, ' ')
  const first = /^\(*\s*([A-Z]+)/.exec(up)?.[1] ?? ''
  if (first === 'DROP') return { read: false, danger: 'drop' }
  if (first === 'TRUNCATE') return { read: false, danger: 'truncate' }
  const writes = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXEC|EXECUTE)\b/
  // A CTE can end in DELETE or UPDATE, so look at the whole statement, not its first word.
  const body = first === 'WITH' ? up : first
  if (/\bDELETE\b/.test(body) && !/\bWHERE\b/.test(up) && !/\bDELETE (\w+ )?FROM .* USING\b/.test(up))
    return { read: false, danger: 'delete-all' }
  if (/^(UPDATE)$/.test(first) && !/\bWHERE\b/.test(up)) return { read: false, danger: 'update-all' }
  let read = false
  if (/^(SELECT|VALUES|TABLE|WITH)$/.test(first)) {
    read =
      !(first === 'WITH' && writes.test(up)) &&
      !/\bINTO\b/.test(up) &&
      !/\bFOR (UPDATE|SHARE|NO KEY|KEY)\b/.test(up) &&
      !(family === 'pg' && /set_config|\bu&"/i.test(sql))
  } else if (/^(SHOW|DESCRIBE|DESC|USE)$/.test(first) || (family === 'cql' && /^(LIST|CONSISTENCY)$/.test(first))) read = true
  else if (first === 'EXPLAIN') read = !/\bANALY[SZ]E\b/.test(up) ? family !== 'oracle' : !writes.test(up)
  else if (first === 'PRAGMA')
    read =
      !/=/.test(up) &&
      /^PRAGMA (\w+\.)?(TABLE_|INDEX_|FOREIGN_KEY_LIST|DATABASE_LIST|COMPILE_OPTIONS|USER_VERSION$|SCHEMA_VERSION$|INTEGRITY_CHECK|QUICK_CHECK|JOURNAL_MODE$|FOREIGN_KEYS$)/.test(
        up
      )
  // T-SQL needs no separator, so a batch can hold a write after anything that reads.
  if (
    family === 'mssql' &&
    (writes.test(up) ||
      /\b(INTO|DENY|BACKUP|RESTORE|KILL|SHUTDOWN|DBCC|RECONFIGURE|WRITETEXT|UPDATETEXT|RECEIVE|CONVERSATION|(ENABLE|DISABLE) TRIGGER|ADD (SENSITIVITY|SIGNATURE|COUNTER))\b/.test(
        up
      ))
  )
    read = false
  return { read }
}

interface ParamRef {
  name: string
  start: number
  end: number
}

/** `:name` and `${name}` placeholders the console asks values for. `::type` casts and slices are left alone. */
export function findParams(sql: string, kind: DbKind): ParamRef[] {
  const family = familyOf(kind)
  if (family === 'mongo' || family === 'redis') return []
  const out: ParamRef[] = []
  let i = 0
  while (i < sql.length) {
    const j = skipToken(sql, i, family)
    if (j > i) {
      i = j
      continue
    }
    const m =
      sql[i] === ':' && sql[i - 1] !== ':' && sql[i + 1] !== ':' && !/[\w\])]/.test(sql[i - 1] ?? '')
        ? /^:([A-Za-z_]\w*)/.exec(sql.slice(i, i + 80))
        : sql[i] === '$'
          ? /^\$\{(\w+)\}/.exec(sql.slice(i, i + 80))
          : null
    if (m) {
      out.push({ name: m[1]!, start: i, end: i + m[0].length })
      i += m[0].length
    } else i++
  }
  return out
}
