import oracledb from 'oracledb'
// @ts-expect-error internal module without types
import { BaseBuffer } from 'oracledb/lib/impl/datahandlers/buffer.js'
// @ts-expect-error internal module without types
import { NetworkSession } from 'oracledb/lib/thin/sqlnet/networkSession.js'
import type { Cell, Column, ObjInfo } from '../../shared/types.ts'
import { quoteId } from '../../shared/dialects.ts'
import { holds } from '../../shared/split.ts'
import {
  DbError,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  exactNumber,
  hex,
  oracleText,
  pad,
  planTree,
  query,
  tryQuery,
  unhex,
  quoted,
  ready
} from './base.ts'
import { oracleIndexes } from './indexes.ts'

const db = oracledb as any
// The driver turns every time into a Date, which has no room for nanoseconds or a time zone. The bytes it reads do.
interface OraDate extends Date {
  nanos?: number
  zone?: number
}
const parse = BaseBuffer.prototype.parseOracleDate as (b: Buffer, local?: boolean, db?: boolean) => OraDate
if (typeof parse !== 'function') throw new Error('This version of oracledb is not supported')
BaseBuffer.prototype.parseOracleDate = function (b: Buffer, useLocal?: boolean, useDb?: boolean): OraDate {
  const d = parse.call(this, b, useLocal, useDb)
  if (b.length >= 11) d.nanos = b.readUInt32BE(7)
  // A named region has only its number here, so its moment is given in UTC. The high bit marks one.
  if (b.length >= 13) d.zone = b[11]! & 0x80 ? 0 : (b[11]! - 20) * 60 + (b[12]! - 60)
  return d
}
/** A sign-in that failed is swept up with the memory it took, which says goodbye through a line that may be gone. The error of that has nobody to go to, and would end the worker (26.1.0). */
const { disconnect } = NetworkSession.prototype,
  AT_ONCE = 0x40
NetworkSession.prototype.disconnect = function (how?: number) {
  return disconnect.call(this, this.ntAdapter && !this.ntAdapter.connected ? AT_ONCE : how)
}
const offset = (min: number) => ` ${min < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`
/** `zoned`: 'own' shows the value's own offset, 'here' the one of this computer, for local time zone columns. */
const timeText = (d: OraDate | null, zoned?: 'own' | 'here') => {
  if (!d) return null
  const at = zoned === 'own' ? new Date(d.getTime() + (d.zone ?? 0) * 60_000) : d,
    y = zoned === 'own' ? at.getUTCFullYear() : at.getFullYear()
  const p =
    zoned === 'own'
      ? [at.getUTCMonth() + 1, at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds()]
      : [at.getMonth() + 1, at.getDate(), at.getHours(), at.getMinutes(), at.getSeconds()]
  const [mo, da, h, mi, s] = p.map((x) => pad(x)),
    frac = d.nanos ? '.' + pad(d.nanos, 9).replace(/0+$/, '') : ''
  return `${y < 0 ? '-' : ''}${pad(Math.abs(y), 4)}-${mo}-${da} ${h}:${mi}:${s}${frac}${zoned === 'own' ? offset(d.zone ?? 0) : zoned === 'here' ? offset(-d.getTimezoneOffset()) : ''}`
}
const typeOf = (m: any): string => {
  const n = String(m.dbTypeName ?? '')
  if (n === 'NUMBER' && m.precision > 0)
    return m.scale > 0 ? `NUMBER(${m.precision},${m.scale})` : m.scale === 0 ? `NUMBER(${m.precision})` : 'NUMBER'
  return /^(N?VARCHAR2|N?CHAR|RAW)$/.test(n) && m.byteSize ? `${n}(${n.startsWith('N') ? m.byteSize / 2 : m.byteSize})` : n
}
const kindOf = (type: string): Column['kind'] =>
  /^(NUMBER|BINARY_)/.test(type)
    ? 'number'
    : /^(DATE|TIMESTAMP)/.test(type)
      ? 'date'
      : /^(BLOB|RAW|LONG RAW|BFILE)/.test(type)
        ? 'binary'
        : type === 'JSON'
          ? 'json'
          : 'text'

/** Too many cursors: a line of the server, and not of an error that somebody wrote. */
const FULL = /^(?!ORA-20\d{3}:)(?:[\s\S]*\n)?ORA-01000:/,
  /** From so many stops on, their cursors may be why. */ SOME = 10

class OraConnection implements Connection {
  version = ''
  open = true
  private tx = false
  /** What runs now can be stopped. What ends a transaction cannot: nobody would know how it ended. */ private busy = false
  private stopped = false
  /** Stops since the lost cursors were closed, and the highest number of a cursor that was seen. */ private stops = 0
  private top = 0
  private asked = 0
  private constructor(readonly conn: any) {}
  static async connect(cfg: ConnectConfig): Promise<OraConnection> {
    const service = cfg.database || 'FREEPDB1'
    const connectString =
      cfg.options['connectString'] ||
      (cfg.options['sid']
        ? `(DESCRIPTION=(CONNECT_TIMEOUT=${Math.ceil(cfg.timeoutMs / 1000)})(ADDRESS=(PROTOCOL=${cfg.tls ? 'TCPS' : 'TCP'})(HOST=${cfg.host})(PORT=${cfg.port}))(CONNECT_DATA=(SID=${cfg.options['sid']})))`
        : `${cfg.tls ? 'tcps' : 'tcp'}://${cfg.host}:${cfg.port}/${service}?connect_timeout=${Math.ceil(cfg.timeoutMs / 1000)}`)
    const privilege = { SYSDBA: db.SYSDBA, SYSOPER: db.SYSOPER }[(cfg.options['role'] ?? '').toUpperCase() as 'SYSDBA']
    const conn = await db.getConnection({
      user: cfg.user,
      password: cfg.password ?? '',
      connectString,
      ...(privilege ? { privilege } : {}),
      ...(cfg.tls && !cfg.tls.rejectUnauthorized ? { sslServerDNMatch: false } : {})
    })
    const c = new OraConnection(conn)
    c.version = `Oracle ${conn.oracleServerVersionString}`
    return ready(c, async () => {
      // Text the grid shows goes back in the same form.
      await conn.execute(
        "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' NLS_NUMERIC_CHARACTERS = '.,'"
      )
      await conn.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;').catch(() => {})
    })
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const bare = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, ''),
      plsql = /^(begin|declare|call|create)\b/i.test(bare)
    const text = oracleText(sql)
    const binds = (o.params ?? []).map((p) =>
      p.value !== null && p.kind === 'binary'
        ? unhex(String(p.value))
        : p.value !== null && /^BINARY_(DOUBLE|FLOAT)/i.test(p.type ?? '') && !Number.isNaN(Number(p.value))
          ? { val: Number(p.value), type: oracledb.DB_TYPE_BINARY_DOUBLE }
          : typeof p.value === 'boolean'
            ? Number(p.value)
            : p.value
    )
    // SET TRANSACTION begins one; with a commit after every statement it would end at once.
    const begins = /^set\s+transaction\b/i.test(bare)
    let types: string[] = []
    this.stopped = false
    this.busy = !/^(commit|rollback)\b/i.test(bare)
    try {
      const options = {
        resultSet: true,
        outFormat: db.OUT_FORMAT_ARRAY,
        // It is committed below, by itself: whoever stops it then knows that nothing was saved.
        autoCommit: false,
        extendedMetaData: true,
        fetchArraySize: 500,
        prefetchRows: 0,
        fetchTypeHandler: (m: any) => {
          if (m.dbType === db.DB_TYPE_NUMBER) return { type: db.STRING }
          if (m.dbType === db.DB_TYPE_CLOB || m.dbType === db.DB_TYPE_NCLOB || m.dbType === db.DB_TYPE_LONG) return { type: db.STRING }
          if (m.dbType === db.DB_TYPE_BLOB) return { type: db.BUFFER }
          if (m.dbType === db.DB_TYPE_DATE) return { converter: (v: Date | null) => timeText(v) }
          if (/TIMESTAMP/.test(m.dbTypeName))
            return {
              converter: (v: Date | null) =>
                timeText(v, /LOCAL/.test(m.dbTypeName) ? 'here' : /ZONE|TZ/.test(m.dbTypeName) ? 'own' : undefined)
            }
          return undefined
        }
      }
      const r = await this.conn.execute(text, binds, options).catch(async (e: any) => {
        if (this.stops < SOME || this.stopped || !FULL.test(e.message)) throw e
        await this.closeLost()
        // A block may have committed on its way. Of all else nothing is left.
        if (/ORA-06512/.test(e.message)) throw e
        return this.conn.execute(text, binds, options)
      })
      if (begins) this.tx = true
      if (/^(commit|rollback)\b(?!\s+(work\s+)?to\b)/i.test(bare)) this.tx = false
      const messages: string[] = []
      if (r.resultSet) {
        const rs = r.resultSet
        try {
          types = (rs.metaData as any[]).map(typeOf)
          const columns: Column[] = (rs.metaData as any[]).map((m, i) => ({ name: m.name, type: types[i]!, kind: kindOf(types[i]!) }))
          sink.columns(columns)
          let left = o.maxRows ?? Infinity
          for (;;) {
            const rows = (await rs.getRows(Math.min(500, left))) as any[][]
            if (!rows.length) break
            left -= rows.length
            if (!(await sink.rows(rows.map((x) => x.map((v, i) => convert(v, columns[i]!))))) || left <= 0) break
          }
        } finally {
          await rs.close()
        }
        if (!begins) await this.settle()
        return {}
      }
      if (!begins) await this.settle()
      if (r.warning) messages.push(String(r.warning.message ?? r.warning))
      if (/^\s*create\b/i.test(text) && r.warning)
        for (const e of await tryQuery(
          this,
          "SELECT name, type, line, position AS pos, text FROM user_errors WHERE attribute = 'ERROR' ORDER BY sequence"
        ))
          messages.push(`${e['type']} ${e['name']} ${e['line']}:${e['pos']} ${e['text']}`)
      if (plsql) {
        for (let n = 0; n < 10; n++) {
          const l = await this.conn
            .execute('BEGIN DBMS_OUTPUT.GET_LINES(:lines, :n); END;', {
              lines: { dir: db.BIND_OUT, type: db.STRING, maxArraySize: 100, maxSize: 32767 },
              n: { dir: db.BIND_INOUT, type: db.NUMBER, val: 100 }
            })
            .catch(() => null)
          if (!l) break
          messages.push(...(l.outBinds.lines as (string | null)[]).slice(0, l.outBinds.n).map((x) => x ?? ''))
          if (l.outBinds.n < 100) break
        }
      }
      return {
        ...(typeof r.rowsAffected === 'number' && !plsql ? { affected: r.rowsAffected } : {}),
        ...(messages.length ? { messages } : {})
      }
    } catch (e: any) {
      this.busy = false
      this.look()
      if (this.open && (this.stopped || (!this.tx && this.conn.transactionInProgress))) await this.undo()
      // All else commits by itself, or may do so on its way.
      if (this.stopped && /ORA-01013|^Cancelled$/.test(e.message))
        throw new DbError('Cancelled', { code: e.code ?? '', lost: !holds(bare, 'oracle') })
      const text = String(e.message).replace(/\nHelp: .*$/s, '')
      throw new DbError(text, {
        ...quoted(e, text),
        code: e.code ?? '',
        pos: typeof e.offset === 'number' && e.offset > 0 ? e.offset + 1 : 0
      })
    }
  }
  /** After a statement that went well. One that was stopped all the same is taken back where that is still possible. */
  private async settle(): Promise<void> {
    this.busy = false
    if (this.tx || !this.conn.transactionInProgress) return this.stopped ? this.calm() : undefined
    if (this.stopped) throw new DbError('Cancelled')
    await this.conn.commit()
  }
  /** A stop that came too late for its statement meets the next one. */
  private async calm(): Promise<void> {
    for (let n = 0; n < 3; n++)
      try {
        await this.conn.ping()
        if (++this.stops % 20 === 0) await this.note().catch(() => this.look())
        return
      } catch (e: any) {
        if (!/^ORA-01013/.test(e.message)) return this.look()
      }
  }
  /** The server keeps the cursor of a statement that was stopped in its first run, and tells nobody its number. So the highest one is noted, and what is below it and not known here is closed. A cursor that a package keeps open cannot be told from it, so that is only done when nothing else would run any more. */
  private async note(): Promise<void> {
    const text = `SELECT ${++this.asked} FROM dual`
    try {
      await this.conn.execute(text)
      this.top = Math.max(this.top, this.conn._impl.statementCache._cachedStatements.get(text)?.cursorId ?? 0)
    } catch (e: any) {
      if (!FULL.test(e.message)) throw e
      if (this.stops >= SOME) await this.closeLost()
    }
  }
  private async closeLost(): Promise<void> {
    const cache = this.conn._impl.statementCache,
      known = new Set<number>([...cache._openCursors, ...cache._cachedStatements.values()].map((x) => x.cursorId))
    this.top = Math.max(this.top, ...known)
    // One that is free already may be closed again, but never one that was not given out yet.
    const lost = Array.from({ length: this.top }, (_, n) => n).filter((n) => n && !known.has(n))
    for (let n = 0; ; n++) {
      for (const x of lost) cache._cursorsToClose.add(x)
      try {
        // It takes them along, and loses them when a late stop meets it.
        await this.conn.ping()
        // Should that not be enough, it can be done again.
        this.stops = SOME
        return
      } catch (e: any) {
        if (n > 1 || !/^ORA-01013/.test(e.message)) throw e
      }
    }
  }
  /** Without a transaction, nothing is left of a statement that failed or was stopped. */
  private async undo(): Promise<void> {
    if (this.stopped) await this.calm()
    if (this.tx || !this.open) return
    // The server takes it back as well when the connection ends.
    await this.conn.rollback().catch(() => this.close())
  }
  /** After an error: nothing else says that the line is gone. */
  private look(): void {
    if (!this.conn.isHealthy()) this.open = false
  }
  async cancel(): Promise<void> {
    if (!this.busy) return
    this.stopped = true
    await this.conn.break()
  }
  async close(): Promise<void> {
    this.open = false
    await this.conn.close().catch(() => {})
  }
  async begin(isolation?: string): Promise<void> {
    if (isolation) await this.conn.execute(`SET TRANSACTION ISOLATION LEVEL ${isolation}`)
    this.tx = true
  }
  inTx(): boolean {
    return this.tx
  }
  async commit(): Promise<void> {
    try {
      await this.conn.commit()
    } catch (e) {
      this.look()
      throw e
    } finally {
      // One that is refused, by a deferred constraint, is rolled back.
      this.tx = false
    }
  }
  async rollback(): Promise<void> {
    await this.conn.rollback()
    this.tx = false
  }
  async use(schema: string): Promise<void> {
    await this.conn.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteId('oracle', schema)}`)
  }
}
function convert(v: any, c: Column): Cell {
  if (v === null || v === undefined) return null
  if (v instanceof Uint8Array) return hex(v)
  if (c.kind === 'number' && typeof v === 'string') return exactNumber(v)
  if (/^INTERVAL/.test(c.type) && typeof v === 'object') {
    const n = (v.days ?? v.years) || v.hours || v.minutes || v.seconds || v.fseconds || v.months || 0,
      two = (x: number) => String(Math.abs(x)).padStart(2, '0'),
      sign = n < 0 ? '-' : ''
    return 'years' in v
      ? `${sign}${Math.abs(v.years)}-${Math.abs(v.months)}`
      : `${sign}${Math.abs(v.days)} ${two(v.hours)}:${two(v.minutes)}:${two(v.seconds)}${v.fseconds ? `.${String(Math.abs(v.fseconds)).padStart(9, '0').replace(/0+$/, '')}` : ''}`
  }
  if (typeof v === 'object') return JSON.stringify(v)
  return v
}

export const oracle: Driver = {
  params: 'colon',
  denied: /^ORA-(01031|41900)$/,
  connect: (cfg) => OraConnection.connect(cfg),
  async schemas(c) {
    return (
      await query(
        c,
        "SELECT username AS name, CASE WHEN username = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') THEN 1 ELSE 0 END AS cur FROM all_users ORDER BY username"
      )
    ).map((r) => ({ name: r['name'], current: r['cur'] === 1 }))
  },
  async objects(c, schema) {
    const KIND: Record<string, ObjInfo['kind']> = {
      TABLE: 'table',
      VIEW: 'view',
      'MATERIALIZED VIEW': 'matview',
      FUNCTION: 'function',
      PROCEDURE: 'procedure',
      PACKAGE: 'package',
      SEQUENCE: 'sequence',
      TRIGGER: 'trigger',
      SYNONYM: 'synonym',
      TYPE: 'type'
    }
    const rows = await query(
      c,
      `SELECT o.object_name AS name, o.object_type AS k, t.comments AS cm, g.table_name AS trg FROM all_objects o LEFT JOIN all_tab_comments t ON t.owner = o.owner AND t.table_name = o.object_name AND o.object_type IN ('TABLE','VIEW')
      LEFT JOIN all_triggers g ON g.owner = o.owner AND g.trigger_name = o.object_name AND o.object_type = 'TRIGGER'
      WHERE o.owner = :1 AND o.object_type IN ('TABLE','VIEW','MATERIALIZED VIEW','FUNCTION','PROCEDURE','PACKAGE','SEQUENCE','TRIGGER','SYNONYM','TYPE') AND o.object_name NOT LIKE 'BIN$%' AND o.object_name NOT LIKE 'ISEQ$$%' AND o.secondary = 'N' ORDER BY 1`,
      [schema]
    )
    // A materialized view also shows up as its container table.
    const mv = new Set(rows.filter((r) => r['k'] === 'MATERIALIZED VIEW').map((r) => r['name']))
    return rows
      .filter((r) => !(r['k'] === 'TABLE' && mv.has(r['name'])))
      .map((r) => ({
        name: r['name'],
        kind: KIND[r['k']]!,
        ...(r['cm'] ? { comment: r['cm'] } : {}),
        ...(r['trg'] ? { detail: r['trg'] } : {})
      }))
  },
  async describe(c, schema, table) {
    const set = new TableSet(schema),
      p: Cell[] = table === undefined ? [schema] : [schema, table]
    // Small queries joined here: the dictionary views take seconds to parse when joined to each other.
    const two = (x: string) => (table === undefined ? '' : ` AND ${x} = :2`)
    const notes = new Map(
      (
        await query(
          c,
          `SELECT table_name AS t, column_name AS c, comments AS cm FROM all_col_comments WHERE owner = :1${two('table_name')} AND comments IS NOT NULL`,
          p
        )
      ).map((r) => [`${r['t']}\0${r['c']}`, r['cm']])
    )
    const heads = new Map(
      (
        await query(
          c,
          `SELECT table_name AS t, table_type AS tt, comments AS cm FROM all_tab_comments WHERE owner = :1${two('table_name')}`,
          p
        )
      ).map((r) => [r['t'], r])
    )
    for (const r of await query(
      c,
      `SELECT table_name AS t, column_name AS name, data_type AS ty, data_length AS len, char_length AS clen, data_precision AS pr, data_scale AS sc, nullable AS n, data_default AS def, identity_column AS ident, virtual_column AS virt, hidden_column AS hid
      FROM all_tab_cols WHERE owner = :1${two('table_name')} AND (hidden_column = 'NO' OR user_generated = 'YES') AND table_name NOT LIKE 'BIN$%' ORDER BY table_name, column_id NULLS LAST, internal_column_id`,
      p
    )) {
      r['cm'] = notes.get(`${r['t']}\0${r['name']}`)
      r['tcm'] = heads.get(r['t'])?.['cm']
      r['tt'] = heads.get(r['t'])?.['tt']
      const ty = String(r['ty'])
      const type =
        ty === 'NUMBER'
          ? r['pr'] === null
            ? r['sc'] === 0
              ? 'INTEGER'
              : 'NUMBER'
            : Number(r['sc'])
              ? `NUMBER(${r['pr']},${r['sc']})`
              : `NUMBER(${r['pr']})`
          : /CHAR/.test(ty)
            ? `${ty}(${r['clen']})`
            : ty === 'RAW'
              ? `RAW(${r['len']})`
              : ty
      const t = set.get(r['t'], r['tt'] === 'VIEW' ? 'view' : 'table')
      if (r['tcm']) t.comment = r['tcm']
      const def = r['def'] === null ? null : String(r['def']).trim()
      t.columns.push({
        name: r['name'],
        type,
        nullable: r['n'] === 'Y',
        default: r['ident'] === 'YES' || /^null$/i.test(def ?? '') ? null : def,
        ...(r['cm'] ? { comment: r['cm'] } : {}),
        ...(r['ident'] === 'YES' ? { auto: true } : {}),
        ...(r['virt'] === 'YES' ? { generated: true } : {}),
        ...(r['hid'] === 'YES' ? { invisible: true } : {})
      })
    }
    const keys = await query(
      c,
      `SELECT table_name AS t, constraint_name AS name, constraint_type AS ty, search_condition_vc AS chk, delete_rule AS del, index_name AS ix, r_owner AS ro, r_constraint_name AS rn, generated AS gen FROM all_constraints WHERE owner = :1${two('table_name')} AND constraint_type IN ('P','R','C','U') ORDER BY table_name, constraint_name`,
      p
    )
    const members = new Map<string, { t: string; cols: string[] }>()
    const add = (id: string, r: Record<string, any>) => {
      const m = members.get(id) ?? { t: r['t'] as string, cols: [] }
      m.cols.push(r['col'])
      members.set(id, m)
    }
    const load = async (owner: string, only?: string) => {
      for (const r of await query(
        c,
        `SELECT constraint_name AS name, table_name AS t, column_name AS col FROM all_cons_columns WHERE owner = :1${only === undefined ? '' : ' AND table_name = :2'} ORDER BY constraint_name, position`,
        only === undefined ? [owner] : [owner, only]
      ))
        add(`${owner}\0${r['name']}`, r)
    }
    await load(schema, table)
    // Foreign keys may point at another table, or another schema.
    for (const k of keys)
      if (k['ty'] === 'R' && !members.has(`${k['ro']}\0${k['rn']}`))
        for (const r of await query(
          c,
          'SELECT table_name AS t, column_name AS col FROM all_cons_columns WHERE owner = :1 AND constraint_name = :2 ORDER BY position',
          [k['ro'], k['rn']]
        ))
          add(`${k['ro']}\0${k['rn']}`, r)
    for (const r of keys) {
      const t = set.find(r['t']),
        mine = members.get(`${schema}\0${r['name']}`)?.cols ?? []
      if (!t) continue
      if (r['ty'] === 'P') t.primaryKey = { name: r['name'], columns: mine }
      else if (r['ty'] === 'R') {
        const to = members.get(`${r['ro']}\0${r['rn']}`)
        if (to)
          t.foreignKeys.push({
            name: r['name'],
            columns: mine,
            refSchema: r['ro'],
            refTable: to.t,
            refColumns: to.cols,
            onDelete: r['del'] ?? ''
          })
      } else if (r['ty'] === 'C' && !/^"[^"]+" IS NOT NULL$/.test(r['chk'] ?? ''))
        (t.checks ??= []).push({ name: /^GENERATED/.test(r['gen'] ?? '') ? '' : r['name'], expression: r['chk'] })
    }
    await oracleIndexes(c, set, schema, table, keys)
    return set.all()
  },
  async ddl(c, ref) {
    const type = {
      table: 'TABLE',
      view: 'VIEW',
      matview: 'MATERIALIZED_VIEW',
      function: 'FUNCTION',
      procedure: 'PROCEDURE',
      package: 'PACKAGE',
      sequence: 'SEQUENCE',
      trigger: 'TRIGGER',
      synonym: 'SYNONYM',
      type: 'TYPE'
    }[ref.kind as string]
    if (!type) return undefined
    await c.run(
      "BEGIN DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'STORAGE', false); DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SEGMENT_ATTRIBUTES', false); DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', true); END;",
      { columns() {}, rows: () => true }
    )
    const r = await query(c, `SELECT DBMS_METADATA.GET_DDL('${type}', :1, :2) AS d FROM dual`, [ref.name, ref.schema ?? null])
    let ddl = String(r[0]?.['d'] ?? '').trim()
    if (ref.kind === 'table') {
      const of = [ref.name, ref.schema ?? null]
      // Those of keys come with the table.
      for (const i of await query(
        c,
        "SELECT i.index_name AS n, i.owner AS o FROM all_indexes i WHERE i.table_name = :1 AND i.table_owner = :2 AND i.index_type <> 'LOB' AND NOT EXISTS (SELECT 1 FROM all_constraints k WHERE k.owner = i.table_owner AND k.table_name = i.table_name AND k.constraint_type IN ('P', 'U') AND k.index_name = i.index_name AND NVL(k.index_owner, k.owner) = i.owner) ORDER BY i.index_name",
        of
      ))
        ddl += `\n\n${await query(c, "SELECT DBMS_METADATA.GET_DDL('INDEX', :1, :2) AS d FROM dual", [i['n'], i['o']]).then(
          (r) => String(r[0]!['d']).trim(),
          (e) => `-- The index ${i['n']} is not shown: ${e.message}`.replace(/\s+/g, ' ')
        )}`
      // Where there is none, this is an error.
      const [x] = await tryQuery(c, "SELECT DBMS_METADATA.GET_DEPENDENT_DDL('COMMENT', :1, :2) AS d FROM dual", of)
      if (x?.['d']) ddl += `\n\n${String(x['d']).trim()}`
    }
    return ddl
  },
  async explain(c, sql) {
    const id = `ORCA_${Date.now().toString(36)}`
    await c.run(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${sql.replace(/;\s*$/, '')}`, { columns() {}, rows: () => true })
    const rows = await query(
      c,
      'SELECT id, parent_id AS pid, operation AS op, options AS opt, object_name AS obj, cost, cardinality AS card, access_predicates AS ap, filter_predicates AS fp FROM plan_table WHERE statement_id = :1 ORDER BY id',
      [id]
    )
    await tryQuery(c, 'DELETE FROM plan_table WHERE statement_id = :1', [id])
    return planTree<Record<string, any>>(
      rows,
      (r) => r['id'],
      (r) => r['pid'],
      (r) => ({
        label: [r['op'], r['opt'], r['obj'] && `on ${r['obj']}`].filter(Boolean).join(' '),
        ...(r['ap'] || r['fp']
          ? { detail: [r['ap'] && `Access: ${r['ap']}`, r['fp'] && `Filter: ${r['fp']}`].filter(Boolean).join('; ') }
          : {}),
        ...(r['cost'] !== null ? { cost: Number(r['cost']) } : {}),
        ...(r['card'] !== null ? { rows: Number(r['card']) } : {}),
        children: []
      })
    )
  }
}
