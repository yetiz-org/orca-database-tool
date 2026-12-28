import type { DbKind } from './types.ts'

interface Statement {
  text: string
  start: number
  end: number
  /** 'batch' keeps GO batches whole. */ repeat?: number
}

type Family = 'pg' | 'mysql' | 'mssql' | 'oracle' | 'sqlite' | 'clickhouse' | 'cql' | 'mongo' | 'redis' | 'generic' | 'ticks'

export function familyOf(kind: DbKind): Family {
  switch (kind) {
    case 'postgres':
    case 'cockroachdb':
    case 'redshift':
    case 'greenplum':
    case 'jdbcpg':
      return 'pg'
    case 'mysql':
    case 'mariadb':
      return 'mysql'
    case 'sqlserver':
    case 'jdbcms':
      return 'mssql'
    case 'oracle':
    case 'jdbcora':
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
    case 'jdbcticks':
      return 'ticks'
    default:
      return 'generic'
  }
}

/** A remark up to the end of the line. In MySQL a blank has to follow: `1--1` is 2. */
const isDashes = (sql: string, i: number, family: Family): boolean =>
  sql.startsWith('--', i) && (family !== 'mysql' || !/\S/.test(sql[i + 2] ?? ''))
/** Index just past the token (string, comment, quoted name) that starts at `i`, or `i` when none does. */
export function skipToken(sql: string, i: number, family: Family): number {
  const c = sql[i],
    n = sql[i + 1]
  if (isDashes(sql, i, family)) return family === 'mssql' || family === 'pg' ? eitherEnd(sql, i) : lineEnd(sql, i)
  if (c === '#' && family === 'mysql') return lineEnd(sql, i)
  if (c === '/' && n === '/' && (family === 'mongo' || family === 'cql' || family === 'clickhouse')) return lineEnd(sql, i)
  if (c === '/' && n === '*') {
    // These nest block comments; the others end at the first */.
    const nests = family === 'pg' || family === 'mssql' || family === 'clickhouse'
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
    if (
      c === '`' &&
      family !== 'mysql' &&
      family !== 'clickhouse' &&
      family !== 'sqlite' &&
      family !== 'mongo' &&
      family !== 'generic' &&
      family !== 'ticks'
    )
      return i
    const backslash =
      family === 'mysql' || family === 'clickhouse' || family === 'mongo' || family === 'ticks'
        ? c !== '`' || (family !== 'mysql' && family !== 'ticks')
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
  // Others behind JDBC write bodies so, too, like H2, Snowflake and Redshift.
  if (c === '$' && (family === 'pg' || family === 'cql' || family === 'generic' || family === 'ticks') && !/[\w$]/.test(sql[i - 1] ?? '')) {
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
/** To these a line ends at a carriage return by itself, too. */
const eitherEnd = (s: string, i: number) => {
  const e = s.slice(i).search(/[\r\n]/)
  return e < 0 ? s.length : i + e
}
const lineEnd = (s: string, i: number) => {
  const e = s.indexOf('\n', i)
  return e < 0 ? s.length : e
}

/** MySQL runs what is inside `/*! … *\/`, and MariaDB also `/*M! … *\/`, so these are no comments; but no server is of the version 99.99.99 that dumps of MariaDB begin with. */
const isRun = (sql: string, i: number, family: Family): boolean => family === 'mysql' && /^\/\*M?!(?!999999)/i.test(sql.slice(i, i + 10))

/** The statement without leading comments and blanks. */
export function stripLeading(sql: string, family: Family): string {
  let i = 0
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i]!)) i++
    const isComment =
      isDashes(sql, i, family) ||
      sql.startsWith('/*', i) ||
      (family === 'mysql' && sql[i] === '#') ||
      (sql.startsWith('//', i) && (family === 'mongo' || family === 'cql' || family === 'clickhouse'))
    if (!isComment || isRun(sql, i, family) || i >= sql.length) return sql.slice(i)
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
export const codeOnly = (sql: string, kind: DbKind): string => blanked(sql, kind, false)
/** Only the comments blanked: a name can stand on both sides of one. */
export const uncommented = (sql: string, kind: DbKind): string => blanked(sql, kind, true)
function blanked(sql: string, kind: DbKind, quoted: boolean): string {
  const family = familyOf(kind)
  let out = '',
    i = 0
  while (i < sql.length) {
    if (isRun(sql, i, family)) {
      out += ' '
      i = sql.indexOf('!', i) + 1
      while (/\d/.test(sql[i] ?? '')) i++
      continue
    }
    const j = skipToken(sql, i, family)
    if (j > i) {
      out += quoted && !COMMENT.test(sql.slice(i, i + 2)) ? sql.slice(i, j) : ' '
      i = j
    } else if (SPLITS_NUMBERS.has(family) && /\d/.test(sql[i]!) && !/[\w@#]/.test(sql[i - 1] ?? '')) {
      // `1drop` is a number and a word to these.
      const n = /^(?:0x[\da-f]*|\d+(?:\.\d*)?(?:e[+-]?\d+)?)/i.exec(sql.slice(i))![0],
        next = /^[a-z_]+/i.exec(sql.slice(i + n.length))?.[0]
      i += n.length
      out += next ? `${n} ` : n
      // `1e` is a number, too, so what comes after the e may be the word.
      if (next && /^e./i.test(next)) out += `${next.slice(1)} `
    } else out += sql[i++]
  }
  return out
}
/** Whether -- begins no remark to SQL Server somewhere: the first - belongs to `1e-`, or to an amount of money, for which \ is a sign, too. */
function falseRemark(sql: string): boolean {
  let money = false
  for (let i = 0; i < sql.length;) {
    if (sql.startsWith('--', i) && (money || /(?<![\w@#$.])[\d.]+e$/i.test(sql.slice(Math.max(0, i - 400), i)))) return true
    const j = skipToken(sql, i, 'mssql')
    if (j === i) money = /[\\\p{Sc}]/u.test(sql[i]!) || (money && /[\s\0+\-.,]/.test(sql[i]!))
    // What stands in quotes is no sign of money.
    else if (!COMMENT.test(sql.slice(i, i + 2))) money = false
    i = Math.max(j, i + 1)
  }
  return false
}
const SPLITS_NUMBERS = new Set<Family>(['mssql', 'pg', 'oracle', 'generic'])
const COMMENT = /^(--|\/\*|#|\/\/)/

/** A comment could hide what is put after the text. */
export function hasComment(sql: string, kind: DbKind): boolean {
  const family = familyOf(kind)
  for (let i = 0; i < sql.length;) {
    const j = skipToken(sql, i, family)
    if (j > i) {
      if (COMMENT.test(sql.slice(i, i + 2))) return true
      i = j
    } else i++
  }
  return false
}

interface Classified {
  /** Certainly reads only. */ read: boolean
  /** Why the statement deserves a question first. */ danger?:
    'drop' | 'truncate' | 'update-all' | 'delete-all' | 'flush' | 'delete' | 'write'
}

const MONGO_READ =
  /^\s*(show\s|use\s|db\s*$|db\s*\.\s*(?:getCollectionNames|getName|stats|version|serverStatus|hostInfo)\s*\(|db\s*(?:\.\s*[\w$]+|\.\s*getCollection\s*\([^)]*\)|\[[^\]]*\])\s*\.\s*(find|findOne|countDocuments|estimatedDocumentCount|count|distinct|getIndexes|stats|aggregate|explain)\s*\()/
const REDIS_READ = new Set(
  'GET MGET STRLEN GETRANGE EXISTS TYPE TTL PTTL KEYS SCAN HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSCAN LRANGE LLEN LINDEX SMEMBERS SCARD SISMEMBER SSCAN SRANDMEMBER SINTER SUNION SDIFF ZRANGE ZREVRANGE ZRANGEBYSCORE ZREVRANGEBYSCORE ZCARD ZSCORE ZRANK ZCOUNT ZSCAN XRANGE XREVRANGE XLEN XINFO INFO PING ECHO DBSIZE TIME SELECT OBJECT MEMORY DUMP BITCOUNT GETBIT RANDOMKEY LASTSAVE COMMAND PFCOUNT GEOPOS GEODIST'.split(
    ' '
  )
)

/** They change no rows, though not all of them are certain to be reads. */
const REDIS_CONTROL = new Set(
  'MULTI EXEC DISCARD WATCH UNWATCH AUTH HELLO CLIENT CONFIG ACL SUBSCRIBE PSUBSCRIBE UNSUBSCRIBE PUBLISH SLOWLOG LATENCY SAVE BGSAVE XREAD LPOS SMISMEMBER ZMSCORE HRANDFIELD ZRANDMEMBER ZREVRANK BITPOS HSTRLEN ZLEXCOUNT ZRANGEBYLEX ZREVRANGEBYLEX SINTERCARD ZINTERCARD ZDIFF ZINTER ZUNION GEOSEARCH GEOHASH GEORADIUS_RO GEORADIUSBYMEMBER_RO XPENDING EXPIRETIME PEXPIRETIME HTTL HPTTL HEXPIRETIME HPEXPIRETIME SORT_RO BITFIELD_RO EVAL_RO EVALSHA_RO FCALL_RO PUBSUB JSON.GET JSON.MGET JSON.TYPE JSON.STRLEN JSON.ARRLEN JSON.ARRINDEX JSON.OBJKEYS JSON.OBJLEN LCS TOUCH WAIT ROLE'.split(
    ' '
  )
)
/** Those that take nothing away but a value they replace. */
const REDIS_WRITE = new Set(
  'SET SETEX PSETEX SETNX MSET MSETNX APPEND SETRANGE SETBIT INCR INCRBY INCRBYFLOAT DECR DECRBY HSET HMSET HSETNX HINCRBY HINCRBYFLOAT LPUSH RPUSH LPUSHX RPUSHX LINSERT LSET SADD ZADD ZINCRBY PFADD GEOADD XADD'.split(
    ' '
  )
)

/** Only by the kind that is named first: a table can have a column of such a name, and T-SQL needs nothing before the next statement. */
const MAKES_CODE =
  /^(CREATE|ALTER)( OR (REPLACE|ALTER))?( DEFINER ?=.*?)?( ((NON)?EDITIONABLE|AGGREGATE|CONSTRAINT|TEMP|TEMPORARY))* (PROC|PROCEDURE|FUNCTION|TRIGGER|PACKAGE|TYPE BODY|EVENT|RULE|POLICY)\b/
/** Words that stand for no statement: what foreign keys, columns and temporary tables do, locks, and lists of permissions. Only what cannot be anything else: a column may be called `deny`. */
const NO_CHANGE =
  /\bON\s+(UPDATE|DELETE)\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+(NULL|DEFAULT)|CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP)\b|\bON\s+COMMIT\s+DELETE\s+ROWS\b|\bFOR\s+(NO\s+KEY\s+)?UPDATE\b|\b(GRANT|REVOKE|DENY)\s+(GRANT\s+OPTION\s+FOR\s+)?(SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|EXECUTE|USAGE|ALTER|INDEX|ALL|MERGE|(VIEW|TAKE|CONTROL|CONNECT|CREATE|ALTER|IMPERSONATE|RECEIVE|SEND|UNMASK|ADMINISTER|BACKUP|AUTHENTICATE|EXTERNAL)(\s+[A-Z]+){0,3})(\s*\([^()]*\))?(\s*,\s*(SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|EXECUTE|USAGE|ALTER|INDEX|MERGE|[A-Z]+(\s+[A-Z]+){0,3})(\s*\([^()]*\))?)*\s+(ON|TO)\b/g

const DROPS_COLUMN =
  /\bDROP (?!(CONSTRAINT|INDEX|KEY|FOREIGN|PRIMARY|UNIQUE|CHECK|DEFAULT|NOT|IDENTITY|EXPRESSION|STATISTICS|PROJECTION|PERIOD|SYSTEM|MATERIALIZED|SUPPLEMENTAL)\b)/

/** Whether it inserts, updates or deletes rows, as far as the text tells: what a procedure does is not known. `up`: its code, in capitals. */
function changesRows(sql: string, up: string, first: string, kind: DbKind): 'write' | 'delete' | undefined {
  if (/^(REPLACE|LOAD)$/.test(first) || /^COPY\b[^()]*(\([^()]*\))?\s*FROM\b/.test(up)) return 'write'
  if (first === 'EXPLAIN' && !/\bANALY[SZ]E\b/.test(up)) return undefined
  // Only T-SQL lets another statement follow without a sign between them.
  if (/^(GRANT|REVOKE|DENY)$/.test(first) && kind !== 'sqlserver') return undefined
  // Made now, and run some other time.
  if (MAKES_CODE.test(up)) return undefined
  // What a block runs may be in a string.
  const text = (/^(DO|BEGIN|DECLARE|EXEC|EXECUTE|PREPARE)$/.test(first) ? sql.toUpperCase() : up).replace(NO_CHANGE, ' ')
  if (
    /\bDELETE\b|\bTRUNCATE\s+TABLE\b|\bDROP\s+(TABLE|SCHEMA|DATABASE)\b|\b(DROP|DETACH|TRUNCATE|REPLACE|MOVE|EXCHANGE)\s+(SUB)?(PART|PARTITIONS?)\b/.test(
      text
    )
  )
    return 'delete'
  // A column goes with all that is in it; a rule or a default does not.
  if (/^ALTER (FOREIGN )?TABLE\b/.test(text) && DROPS_COLUMN.test(text)) return 'delete'
  return /\b(INSERT|UPDATE|MERGE|UPSERT)\b/.test(text) ? 'write' : undefined
}
/** The same for the shell of MongoDB. `code`: without what is in quotes. */
function changesDocs(sql: string, code: string): 'write' | 'delete' | undefined {
  // These name what they do in their argument.
  const listed = /\.\s*(runCommand|adminCommand|bulkWrite|findAndModify)\s*\(/.test(code)
  if (
    /\.\s*(delete|remove|findOneAndDelete)\w*\s*\(/.test(code) ||
    // With `true` it takes the place of one that is there.
    /\.\s*renameCollection\s*\([^)]*,\s*true/.test(code) ||
    (listed && /\b(delete|deleteOne|deleteMany|remove|drop\w*)\b/.test(sql))
  )
    return 'delete'
  return /\.\s*(insert|update|replace|save|bulkWrite|findOneAnd|findAndModify|aggregate|renameCollection)\w*\s*\(/.test(code) ||
    (listed && /\b(insert|update|aggregate|mapReduce|renameCollection)\b/.test(sql))
    ? 'write'
    : undefined
}

/** The word a statement begins with; `up` is its code in capitals. In T-SQL a procedure is called by its name alone, and that may be Select_orders. */
const firstWord = (up: string, family: Family): string =>
  /^[\s(;]*([A-Z]+)(?![\w\u0080-\uffff])/.exec(family === 'mssql' ? up.replace(/[@#$]/g, '_') : up)?.[1] ?? ''
const WRITES = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXEC|EXECUTE)\b/
/** Whether anything in a batch of T-SQL changes something; `up` is its code in capitals. */
const changesTsql = (sql: string, up: string): boolean =>
  WRITES.test(up) ||
  falseRemark(sql) ||
  /\b(INTO|COMMIT|ROLLBACK|(BEGIN|SAVE) TRAN(SACTION)?|DENY|BACKUP|RESTORE|KILL|SHUTDOWN|DBCC|RECONFIGURE|WRITETEXT|UPDATETEXT|RECEIVE|CONVERSATION|(ENABLE|DISABLE) TRIGGER|ADD (SENSITIVITY|SIGNATURE|COUNTER))\b/.test(
    up
  )
/** Whether nothing is lost when a statement is ended as soon as enough of its rows are there. What stands behind them would not run any more. */
export function endsEarly(sql: string, kind: DbKind): boolean {
  if (familyOf(kind) !== 'mssql') return classify(sql, kind).read
  const up = codeOnly(sql, kind).toUpperCase().replace(/\s+/g, ' '),
    after = /\bSELECT\b.*/.exec(up)?.[0]
  // A batch may begin with the name of a procedure alone.
  return (
    after !== undefined &&
    (/^(SELECT|WITH|DECLARE)$/.test(firstWord(up, 'mssql')) || /^[\s(;]*SET @/.test(up)) &&
    !changesTsql(sql, up) &&
    !/\b(SET(?! @)|USE(?! (HINT|PLAN)\b))\b/.test(after)
  )
}
/** Whether a transaction around a statement holds all it does. A procedure may commit on its way, and so may what is not known here. */
export function holds(sql: string, kind: DbKind): boolean {
  const family = familyOf(kind)
  // Nothing can commit there but a COMMIT by itself.
  if (family === 'pg' || family === 'sqlite') return true
  const up = codeOnly(sql, kind).toUpperCase(),
    first = firstWord(up, family)
  return (
    (/^(INSERT|UPDATE|DELETE|MERGE|SELECT|WITH|REPLACE|UPSERT|VALUES)$/.test(first) ||
      (family === 'mssql' && /^(DECLARE|SET|IF|WHILE|BEGIN|CREATE|ALTER|DROP|TRUNCATE)$/.test(first))) &&
    !/\b(COMMIT|ROLLBACK|CALL|EXEC|EXECUTE)\b/.test(up)
  )
}
export function classify(sql: string, kind: DbKind): Classified {
  const family = familyOf(kind)
  const code = codeOnly(sql, kind).trim()
  if (family === 'mongo') {
    // Method names inside strings are blanked by codeOnly, so test the source for the shape and the code for $out / $merge.
    // A $ can be written as an escape.
    const read = MONGO_READ.test(sql) && !/\$(out|merge)\b/.test(sql.replace(/\\(?:u0024|u\{0*24\}|x24)/gi, '$'))
    if (/\.\s*drop(Database)?\s*\(/.test(code)) return { read: false, danger: 'drop' }
    if (/\.\s*deleteMany\s*\(\s*(\{\s*\}\s*)?\)/.test(code)) return { read: false, danger: 'delete-all' }
    const danger = read ? undefined : changesDocs(sql, code)
    return { read, ...(danger ? { danger } : {}) }
  }
  if (family === 'redis') {
    const w = code.split(/\s+/),
      c = (w[0] ?? '').toUpperCase()
    if (c === 'FLUSHALL' || c === 'FLUSHDB') return { read: false, danger: 'flush' }
    const read =
      REDIS_READ.has(c) || (c === 'CONFIG' && w[1]?.toUpperCase() === 'GET') || (c === 'CLIENT' && w[1]?.toUpperCase() === 'LIST')
    return {
      read,
      ...(c && !read && !REDIS_CONTROL.has(c)
        ? { danger: REDIS_WRITE.has(c) && !(c === 'XADD' && /\s(MAXLEN|MINID)\s/i.test(code)) ? 'write' : 'delete' }
        : {})
    }
  }
  const up = code.toUpperCase().replace(/\s+/g, ' ')
  const first = firstWord(up, family)
  if (first === 'DROP') return { read: false, danger: 'drop' }
  if (first === 'TRUNCATE') return { read: false, danger: 'truncate' }
  const writes = WRITES
  // A CTE can end in DELETE or UPDATE, so look at the whole statement, not its first word.
  const body = first === 'WITH' ? up : first
  if (/\bDELETE\b/.test(body) && !/\bWHERE\b/.test(up) && !/\bDELETE (\w+ )?FROM .* USING\b/.test(up))
    return { read: false, danger: 'delete-all' }
  if (/^(UPDATE)$/.test(first) && !/\bWHERE\b/.test(up)) return { read: false, danger: 'update-all' }
  // PostgreSQL makes the table of a SELECT INTO below EXPLAIN ANALYZE even where it is told to only read.
  const reads = !/\bINTO\b/.test(up) && !/\bFOR (UPDATE|SHARE|NO KEY|KEY)\b/.test(up) && !(family === 'pg' && /set_config|\bu&"/i.test(sql))
  let read = false
  if (/^(SELECT|VALUES|TABLE|WITH)$/.test(first)) {
    read = reads && !(first === 'WITH' && writes.test(up))
  } else if (/^(SHOW|DESCRIBE|DESC|USE)$/.test(first) || (family === 'cql' && /^(LIST|CONSISTENCY)$/.test(first))) read = true
  else if (first === 'EXPLAIN') read = !/\bANALY[SZ]E\b/.test(up) ? family !== 'oracle' : reads && !writes.test(up)
  else if (first === 'PRAGMA')
    read =
      !/=/.test(up) &&
      /^PRAGMA (\w+\.)?(TABLE_|INDEX_|FOREIGN_KEY_LIST|DATABASE_LIST|COMPILE_OPTIONS|USER_VERSION$|SCHEMA_VERSION$|INTEGRITY_CHECK|QUICK_CHECK|JOURNAL_MODE$|FOREIGN_KEYS$)/.test(
        up
      )
  // T-SQL needs no separator, so a batch can hold a write after anything that reads.
  if (family === 'mssql' && changesTsql(sql, up)) read = false
  const danger = read ? undefined : changesRows(sql, up, first, kind)
  return { read, ...(danger ? { danger } : {}) }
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
