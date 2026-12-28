import mysql from 'mysql2'
import type { Cell, Column, ObjInfo, PlanNode } from '../../shared/types.ts'
import { quoteId } from '../../shared/dialects.ts'
import {
  DbError,
  LOST,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  exactNumber,
  hex,
  insist,
  lacks,
  keyed,
  planFromJson,
  planFromText,
  query,
  part,
  unhex, ready,
  partly
} from './base.ts'

const T = (mysql as any).Types as Record<string, number>
const NAME = new Map<number, string>(
  Object.entries({
    DECIMAL: 'decimal',
    NEWDECIMAL: 'decimal',
    TINY: 'tinyint',
    SHORT: 'smallint',
    LONG: 'int',
    FLOAT: 'float',
    DOUBLE: 'double',
    NULL: 'null',
    TIMESTAMP: 'timestamp',
    LONGLONG: 'bigint',
    INT24: 'mediumint',
    DATE: 'date',
    NEWDATE: 'date',
    TIME: 'time',
    DATETIME: 'datetime',
    YEAR: 'year',
    BIT: 'bit',
    JSON: 'json',
    ENUM: 'enum',
    SET: 'set',
    GEOMETRY: 'geometry'
  }).map(([k, v]) => [T[k]!, v])
)
const INTS = new Set(['tinyint', 'smallint', 'int', 'bigint', 'mediumint', 'year'])

interface Field {
  name: string
  columnType: number
  characterSet: number
  columnLength: number
  flags: number
  decimals: number
}

function column(f: Field): Column {
  const name = NAME.get(f.columnType),
    binary = f.characterSet === 63
  if (f.flags & 256) return { name: f.name, type: 'enum', kind: 'text' }
  if (name === 'bit') return { name: f.name, type: `bit(${f.columnLength})`, kind: f.columnLength === 1 ? 'bool' : 'number' }
  if (name === 'geometry') return { name: f.name, type: name, kind: 'binary' }
  if (name === 'json') return { name: f.name, type: name, kind: 'json' }
  if (name && INTS.has(name)) return { name: f.name, type: name, kind: 'number' }
  if (name === 'decimal' || name === 'float' || name === 'double') return { name: f.name, type: name, kind: 'number' }
  if (name && /^(date|time|datetime|timestamp)$/.test(name)) return { name: f.name, type: name, kind: 'date' }
  const blob = f.columnType >= 249 && f.columnType <= 252
  return binary
    ? { name: f.name, type: blob ? 'blob' : 'varbinary', kind: 'binary' }
    : { name: f.name, type: blob ? 'text' : 'varchar', kind: 'text' }
}
/** MySQL lists expressions with quotes and backslashes escaped once more. */
const plain = (s: string) => s.replace(/\\([\s\S])/g, '$1')
function convert(v: Buffer | null, c: Column): Cell {
  if (v === null || v === undefined) return null
  if (c.type.startsWith('bit')) {
    const n = BigInt('0x' + (v.toString('hex') || '0'))
    return c.kind === 'bool' ? n === 1n : exactNumber(n.toString())
  }
  if (c.kind === 'binary') return hex(v)
  const s = v.toString('utf8')
  return c.kind === 'number' ? (c.type === 'float' || c.type === 'double' ? Number(s) : exactNumber(s)) : s
}

/** Generated SQL escapes backslashes, so they have to be escapes, whichever way it goes. */
export const ESCAPES = "SET SESSION sql_mode = REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', '')"
class MyConnection implements Connection {
  version = ''
  open = true
  private limit = 0
  /** Ends what runs when the connection goes: the library then reports to nobody. */
  private lost: (() => void) | undefined
  private constructor(
    readonly conn: any,
    private readonly config: object
  ) {}
  static async connect(cfg: ConnectConfig): Promise<MyConnection> {
    const config = {
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password ?? '',
      ...(cfg.database ? { database: cfg.database } : {}),
      ...(cfg.tls ? { ssl: cfg.tls } : {}),
      connectTimeout: cfg.timeoutMs,
      charset: 'utf8mb4',
      multipleStatements: false,
      typeCast: false,
      rowsAsArray: true,
      enableKeepAlive: true,
      // LOAD DATA LOCAL lets a server ask for any file on this computer.
      flags: ['-LOCAL_FILES'],
      ...(cfg.options['allowPublicKeyRetrieval'] === 'true' ? { allowPublicKeyRetrieval: true } : {})
    }
    const conn = mysql.createConnection(config as any)
    const c = new MyConnection(conn, config)
    conn.on('error', () => {
      c.open = false
    })
    conn.on('end', () => {
      c.open = false
    })
    ;(conn as any).stream?.on('close', () => {
      c.open = false
      c.lost?.()
    })
    await new Promise<void>((ok, fail) => conn.connect((e) => (e ? fail(e) : ok())))
    return ready(c, async () => {
      await c.plain(ESCAPES)
      if (cfg.source.readOnly) await c.plain('SET SESSION TRANSACTION READ ONLY')
      c.version = String(Object.values((await query(c, 'SELECT VERSION() AS v'))[0]!)[0])
    })
  }
  /** The library also takes what is asked on a closed line, and never answers. */
  private async ask<T>(f: (ok: (x: T) => void, fail: (e: unknown) => void) => void): Promise<T> {
    // A stop that is still on its way was meant for the one before.
    this.spare?.()
    while (this.killing) await this.killing
    if (!this.open) return Promise.reject(new DbError(LOST, { code: 'LOST' }))
    return new Promise<T>((ok, fail) => {
      this.lost = () => fail(new DbError(LOST, { code: 'LOST' }))
      f(ok, (e: any) => {
        // The line broke, which the library says before the line itself does.
        if (e?.fatal) this.open = false
        fail(e)
      })
    }).finally(() => {
      this.lost = undefined
    })
  }
  private plain(sql: string): Promise<void> {
    return this.ask((ok, fail) => this.conn.query(sql, (e: any) => (e ? fail(e) : ok())))
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    // The driver would take it and never answer.
    if (!this.open) throw new DbError(LOST, { code: 'LOST' })
    this.going = ++this.count
    return this.go(sql, sink, o).finally(() => {
      this.going = 0
      // Where only the line is gone, the server still has it.
      if (this.open) this.spare?.()
    })
  }
  /** What runs now, and how many did. */
  private going = 0
  private count = 0
  private killing: Promise<void> | undefined
  private async go(sql: string, sink: Sink, o: RunOptions): Promise<RunInfo> {
    // The server stops by itself, instead of sending rows nobody keeps.
    const limit = o.maxRows && Number.isFinite(o.maxRows) && /^[\s(]*(select|with|table|values)\b/i.test(sql) ? o.maxRows : 0
    if (limit !== this.limit) {
      await this.plain(`SET SESSION SQL_SELECT_LIMIT = ${limit || 'DEFAULT'}`)
      this.limit = limit
    }
    return this.ask<RunInfo>((ok, fail) => {
      let cols: Column[] = [],
        batch: Cell[][] = [],
        left = o.maxRows ?? Infinity,
        stop = false,
        busy: Promise<void> = Promise.resolve(),
        failed: unknown
      let affected: number | undefined
      const flush = () => {
        const rows = batch
        batch = []
        if (!rows.length || stop) return
        this.conn.pause()
        busy = busy
          .then(async () => {
            if (!stop && !failed && !(await sink.rows(rows))) stop = true
          })
          .catch((e) => {
            failed = e
            stop = true
          })
          .then(() => this.conn.resume())
      }
      const q = this.conn.query({
        sql,
        values: o.params?.map((p) => (p.value !== null && p.kind === 'binary' ? unhex(String(p.value)) : p.value)) ?? undefined
      })
      q.on('fields', (f: Field[] | undefined) => {
        if (!f) return
        flush()
        cols = f.map(column)
        left = o.maxRows ?? Infinity
        const now = cols
        busy = busy.then(() => sink.columns(now))
      })
      q.on('result', (row: any) => {
        if (!Array.isArray(row)) {
          if (row && typeof row.affectedRows === 'number') affected = (affected ?? 0) + row.affectedRows
          return
        }
        if (left <= 0) return
        left--
        batch.push(row.map((v: Buffer | null, i: number) => convert(v, cols[i]!)))
        if (batch.length >= 500) flush()
      })
      q.on('error', (e: any) => {
        if (e.fatal) this.open = false
        failed ??= new DbError(e.sqlMessage ?? e.message, {
          code: e.code,
          pos: position(sql, e.sqlMessage),
          theirs: e.sqlMessage,
          lost: e.code === 'ER_QUERY_INTERRUPTED' && partly(sql)
        })
      })
      const settle = () => busy.then(() => (failed ? fail(failed) : ok(affected !== undefined && !cols.length ? { affected } : {})), fail)
      q.on('end', () => {
        flush()
        void settle()
      })
      this.lost = () => {
        failed ??= new DbError(LOST, { code: 'LOST' })
        fail(failed)
      }
    })
  }
  async cancel(): Promise<void> {
    const mine = this.going
    if (mine) insist(() => this.kill(), () => this.open && this.going === mine)
    await this.kill()
  }
  /** One after the other, so that whoever waits for the last has waited for all. */
  private kill(): Promise<void> {
    const mine = this.going,
      // Not for one that has ended meanwhile.
      all = (this.killing ?? Promise.resolve()).then(() => (mine && this.going !== mine ? undefined : this.end()))
    const quiet = all
      .catch(() => {})
      .then(() => {
        if (this.killing === quiet) this.killing = undefined
      })
    this.killing = quiet
    return all
  }
  /** Gives up a stop that was not sent yet. */
  private spare: (() => void) | undefined
  private async end(): Promise<void> {
    const c = mysql.createConnection(this.config as any)
    c.on('error', () => {})
    let t: NodeJS.Timeout | undefined
    try {
      await new Promise<void>((ok, fail) => {
        // What comes next waits for it, and not for ever.
        t = setTimeout(() => {
          fail(new DbError('The server does not answer'))
          c.destroy()
        }, 5000)
        this.spare = () => {
          ok()
          c.destroy()
        }
        c.connect((e) => {
          if (e) return fail(e)
          this.spare = undefined
          c.query(`KILL QUERY ${Number(this.conn.threadId)}`, (e: any) => (e ? fail(e) : ok()))
        })
      })
    } finally {
      this.spare = undefined
      clearTimeout(t)
      c.end()
    }
  }
  async close(): Promise<void> {
    this.open = false
    await new Promise<void>((ok) => {
      const t = setTimeout(() => {
        this.conn.destroy()
        ok()
      }, 1000)
      this.conn.end(() => {
        clearTimeout(t)
        ok()
      })
    })
  }
  async begin(isolation?: string): Promise<void> {
    if (isolation) await this.plain(`SET TRANSACTION ISOLATION LEVEL ${isolation}`)
    await this.plain('START TRANSACTION')
  }
  commit(): Promise<void> {
    return this.plain('COMMIT')
  }
  rollback(): Promise<void> {
    return this.plain('ROLLBACK')
  }
  use(schema: string): Promise<void> {
    return this.plain(`USE ${quoteId('mysql', schema)}`)
  }
}
/** MySQL quotes the text from the error on, instead of giving an offset. */
function position(sql: string, message = ''): number {
  const near = /near '([\s\S]*)' at line (\d+)$/.exec(message)
  if (!near) return 0
  const from = sql
    .split('\n')
    .slice(0, Number(near[2]) - 1)
    .join('\n').length
  const at = near[1] ? sql.indexOf(near[1], Math.max(0, from)) : sql.length - 1
  return at < 0 ? 0 : at + 1
}

/** SHOW CREATE leaves the database out of the names, so the statement would work on whichever is the default. */
function placed(sql: string, schema: string): string {
  const id = '(?:`(?:[^`]|``)+`|[\\w$]+)',
    at = (n: string) => (/^(`(?:[^`]|``)+`|[\w$]+)\s*\./.test(n) ? n : `${quoteId('mysql', schema)}.${n}`),
    name = `${id}(?:\\s*\\.\\s*${id})?`
  const trigger = new RegExp(
    `^(CREATE\\b.*?\\sTRIGGER\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)(${name})(\\s+(?:BEFORE|AFTER)\\s+(?:INSERT|UPDATE|DELETE)\\s+ON\\s+)(${name})`,
    'is'
  )
  if (trigger.test(sql)) return sql.replace(trigger, (_, a: string, n: string, b: string, t: string) => a + at(n) + b + at(t))
  return sql.replace(
    new RegExp(`^(CREATE\\b.*?\\s(?:TABLE|VIEW|FUNCTION|PROCEDURE|SEQUENCE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)(${name})`, 'is'),
    (_, a: string, n: string) => a + at(n)
  )
}
/** Releases in which a check is read and forgotten. */
const NO_CHECKS = /^((MySQL|MariaDB) )?(5\.5\.5-(?=1\d\.))?(?!5\.5\.5-1\d\.)(5\.\d+\.|8\.0\.(\d|1[0-5])\b|10\.[01]\.)/
export const mysqlDriver: Driver = {
  denied: /^ER_(DB|TABLE|COLUMN|SPECIFIC_)ACCESS_DENIED_ERROR$/,
  params: 'question',
  connect: (cfg) => MyConnection.connect(cfg),
  async schemas(c) {
    return (await query(c, 'SELECT schema_name AS name, schema_name = DATABASE() AS cur FROM information_schema.schemata ORDER BY 1')).map(
      (r) => ({ name: r['name'], current: r['cur'] === 1 })
    )
  },
  async objects(c, schema) {
    const out: ObjInfo[] = []
    for (const r of await query(
      c,
      'SELECT table_name AS name, table_type AS k, table_comment AS cm FROM information_schema.tables WHERE table_schema = ? ORDER BY 1',
      [schema]
    )) {
      if (r['k'] === 'SEQUENCE') out.push({ name: r['name'], kind: 'sequence' })
      else
        out.push({
          name: r['name'],
          kind: /VIEW/.test(r['k']) ? 'view' : 'table',
          ...(r['cm'] && r['cm'] !== 'VIEW' ? { comment: r['cm'] } : {})
        })
    }
    for (const r of await query(
      c,
      'SELECT routine_name AS name, routine_type AS k FROM information_schema.routines WHERE routine_schema = ? ORDER BY 1',
      [schema]
    ))
      out.push({ name: r['name'], kind: r['k'] === 'PROCEDURE' ? 'procedure' : 'function' })
    for (const r of await query(
      c,
      'SELECT trigger_name AS name, event_object_table AS t FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY 1',
      [schema]
    ))
      out.push({ name: r['name'], kind: 'trigger', detail: r['t'] })
    return out
  },
  async describe(c, schema, table) {
    const set = new TableSet(schema),
      p = table === undefined ? [schema] : [schema, table],
      maria = /maria/i.test(c.version),
      collation = new Map<string, string>()
    const and = (col: string) => (table === undefined ? '' : ` AND ${col} = ?`)
    for (const r of await query(
      c,
      `SELECT table_name AS name, table_type AS k, table_comment AS cm, table_collation AS co FROM information_schema.tables WHERE table_schema = ?${and('table_name')} ORDER BY 1`,
      p
    )) {
      if (r['k'] === 'SEQUENCE') continue
      const t = set.get(r['name'], /VIEW/.test(r['k']) ? 'view' : 'table')
      if (r['cm'] && r['cm'] !== 'VIEW') t.comment = r['cm']
      collation.set(r['name'], r['co'])
    }
    for (const r of await query(
      c,
      `SELECT table_name AS t, column_name AS name, column_type AS type, is_nullable AS n, column_default AS d, extra AS e, column_comment AS cm, generation_expression AS g, collation_name AS co FROM information_schema.columns WHERE table_schema = ?${and('table_name')} ORDER BY table_name, ordinal_position`,
      p
    )) {
      const extra = String(r['e']),
        gen = !!r['g']
      let def: string | null = r['d'] === null || (maria && r['d'] === 'NULL') ? null : String(r['d'])
      // MariaDB already keeps the default as SQL; MySQL keeps the bare text.
      if (
        def !== null &&
        !maria &&
        !/DEFAULT_GENERATED/i.test(extra) &&
        !/^(bit|b')/.test(r['type']) &&
        !(/^(int|bigint|smallint|tinyint|mediumint|decimal|float|double)/.test(r['type']) && /^-?[\d.]+$/.test(def)) &&
        !/^current_timestamp/i.test(def)
      )
        def = `'${def.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
      else if (def !== null && /DEFAULT_GENERATED/i.test(extra) && !/^(current_timestamp|now)/i.test(def)) def = `(${plain(def)})`
      const onUpdate = /on update current_timestamp(\(\d*\))?/i.exec(extra)
      if (def !== null && onUpdate) def += ` ON UPDATE CURRENT_TIMESTAMP${onUpdate[1] ?? ''}`
      set
        .find(r['t'])
        ?.columns.push({
          name: r['name'],
          type: r['type'],
          ...(r['co'] && r['co'] !== collation.get(r['t']) ? { collation: r['co'] } : {}),
          nullable: r['n'] === 'YES',
          default: gen ? (maria ? String(r['g']) : plain(String(r['g']))) : def,
          ...(r['cm'] ? { comment: r['cm'] } : {}),
          ...(/auto_increment/i.test(extra) ? { auto: true } : {}),
          ...(gen ? { generated: true } : {}),
          ...(/\bINVISIBLE\b/i.test(extra) ? { invisible: true } : {})
        })
    }
    const stats = (x: string) =>
      `SELECT table_name AS t, index_name AS name, column_name AS col, non_unique AS nu, index_type AS ty, sub_part AS sp, collation AS dir, ${x} AS ex FROM information_schema.statistics WHERE table_schema = ?${and('table_name')} ORDER BY table_name, index_name, seq_in_index`
    // Only MySQL 8 has expressions in indexes.
    const parts = new Map<string, string[]>(),
      special = new Set<string>()
    for (const r of maria
      ? await query(c, stats('NULL'), p)
      : await query(c, stats('expression'), p).catch(() => query(c, stats('NULL'), p))) {
      const t = set.find(r['t'])
      if (!t) continue
      if (r['name'] === 'PRIMARY') keyed(t, r['col'], r['dir'] === 'D')
      else {
        const ex = r['ex'] === null ? undefined : `(${plain(String(r['ex']))})`,
          id = `${r['t']}\0${r['name']}`,
          cut = r['sp'] !== null && r['ty'] !== 'SPATIAL' && r['ty'] !== 'FULLTEXT'
        set.index(r['t'], r['name'], r['col'] ?? ex ?? '(expression)', Number(r['nu']) === 0, r['ty'])
        if (ex || cut || r['dir'] === 'D') special.add(id)
        parts.set(id, [
          ...(parts.get(id) ?? []),
          `${ex ?? quoteId('mysql', r['col'])}${cut ? `(${r['sp']})` : ''}${r['dir'] === 'D' ? ' DESC' : ''}`
        ])
      }
    }
    for (const t of set.all())
      for (const i of t.indexes) if (special.has(`${t.name}\0${i.name}`)) i.body = `(${parts.get(`${t.name}\0${i.name}`)!.join(', ')})`
    for (const r of await query(
      c,
      `SELECT k.table_name AS t, k.constraint_name AS name, k.column_name AS col, k.referenced_table_schema AS rs, k.referenced_table_name AS rt, k.referenced_column_name AS rc, r.delete_rule AS del, r.update_rule AS upd
      FROM information_schema.key_column_usage k LEFT JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
      WHERE k.table_schema = ?${and('k.table_name')} AND k.referenced_table_name IS NOT NULL ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
      p
    )) {
      set.foreignKey(r['t'], r['name'], {
        column: r['col'],
        refSchema: r['rs'],
        refTable: r['rt'],
        refColumn: r['rc'],
        onDelete: r['del'],
        onUpdate: r['upd']
      })
      // MariaDB tells who may only read of the key, but not of what it does.
      if (r['del'] === null) lacks(set.all().filter((t) => t.name === r['t']), ['foreign keys'])
    }
    // MariaDB's own checks on JSON columns come back with the column.
    await part(c, set, ['checks'], async () => {
      const ask = (level: boolean) =>
        query(
          c,
          maria
            ? // Its table_constraints tells nothing to who may only read, and this one names the table itself.
              `SELECT k.table_name AS t, k.constraint_name AS name, k.check_clause AS def FROM information_schema.check_constraints k WHERE k.constraint_schema = ?${and('k.table_name')}${level ? " AND k.level = 'Table'" : ''} ORDER BY 1, 2`
            : `SELECT t.table_name AS t, k.constraint_name AS name, k.check_clause AS def FROM information_schema.table_constraints t JOIN information_schema.check_constraints k ON k.constraint_schema = t.constraint_schema AND k.constraint_name = t.constraint_name
      WHERE t.table_schema = ?${and('t.table_name')} AND t.constraint_type = 'CHECK' ORDER BY 1, 2`,
          p
        )
      const rows = await ask(true).catch(async (e) => {
        // Before version 10.5.10 it does not say which belong to a column. Those have its name.
        if (maria && /^(ER_BAD_FIELD_ERROR|42S22)$/.test(e.code))
          return (await ask(false)).filter((r) => !set.find(r['t'])?.columns.some((x) => x.name === r['name']))
        if (!/^(ER_UNKNOWN_TABLE|42S02)$/.test(e.code)) throw e
        // There are some that nobody is told of.
        if (!NO_CHECKS.test(c.version)) lacks(set.all(), ['checks'])
        return []
      })
      for (const r of rows) {
        const t = set.find(r['t'])
        if (t) (t.checks ??= []).push({ name: r['name'], expression: maria ? r['def'] : plain(String(r['def'])) })
      }
    })
    // InnoDB makes an index of the same name for every foreign key; DDL brings it back by itself.
    for (const t of set.all())
      t.indexes = t.indexes.filter((i) => !t.foreignKeys.some((f) => f.name === i.name && f.columns.join() === i.columns.join()))
    return set.all()
  },
  async ddl(c, ref) {
    const q = `${ref.schema ? quoteId('mysql', ref.schema) + '.' : ''}${quoteId('mysql', ref.name)}`
    const word = { table: 'TABLE', view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER', sequence: 'SEQUENCE' }[
      ref.kind as string
    ]
    if (!word) return undefined
    const r = (await query(c, `SHOW CREATE ${word} ${q}`))[0]
    const k = r && Object.keys(r).find((x) => /^create |^sql original/i.test(x))
    return !k
      ? undefined
      : r[k] === null
        ? '-- The current user may not read this definition'
        : ref.schema
          ? placed(String(r[k]), ref.schema)
          : String(r[k])
  },
  async explain(c, sql, analyze): Promise<PlanNode[]> {
    if (analyze) return planFromText(String(Object.values((await query(c, `EXPLAIN ANALYZE ${sql}`))[0]!)[0]))
    const r = await query(c, `EXPLAIN FORMAT=JSON ${sql}`)
    const j = JSON.parse(String(Object.values(r[0]!)[0]))
    return [planFromJson('query_block', j.query_block ?? j)]
  }
}
