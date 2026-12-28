import { randomUUID } from 'node:crypto'
import type { Cell, Column, ObjInfo } from '../../shared/types.ts'
import { kindOfType, literal, quoteId } from '../../shared/dialects.ts'
import { httpRequest, readAll, readLines } from '../http.ts'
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
  planFromText,
  query,
  lacks
} from './base.ts'

class ChConnection implements Connection {
  version = ''
  open = true
  private readonly session = randomUUID()
  private database: string
  private running: { id: string; abort: AbortController } | undefined
  /** Asks for an error half way as plain text. It would otherwise look like one more row. */
  plain = false
  /** Where that may not be asked for, the server finishes before it answers. */
  wait = false
  constructor(private readonly cfg: ConnectConfig) {
    this.database = cfg.database || 'default'
  }
  private request(sql: string, id: string, signal?: AbortSignal, session = true) {
    const q = new URLSearchParams({
      database: this.database,
      query_id: id,
      default_format: 'JSONCompactEachRowWithNamesAndTypes',
      output_format_json_quote_64bit_integers: '1',
      output_format_json_quote_decimals: '1',
      output_format_json_quote_denormals: '1',
      ...(session ? { session_id: this.session, session_timeout: '3600' } : {}),
      ...(this.cfg.source.readOnly ? { readonly: '2' } : {}),
      ...this.cfg.options,
      ...(this.plain ? { http_write_exception_in_output_format: '0' } : {}),
      // Text in a format of its own cannot be told from an error, so the server has to finish before it answers.
      ...(this.wait || [sql, sql.replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, ' ')].some((s) => /\bformat\s+[a-z]\w*/i.test(s))
        ? { wait_end_of_query: '1' }
        : {})
    })
    return httpRequest(this.cfg, `/?${q}`, {
      body: sql,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'X-ClickHouse-User': this.cfg.user || 'default',
        'X-ClickHouse-Key': this.cfg.password ?? ''
      },
      ...(signal ? { signal } : {})
    })
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const id = randomUUID(),
      abort = new AbortController()
    this.running = { id, abort }
    try {
      let r = await this.request(sql, id, abort.signal)
      // A cancelled query holds the session until the server notices.
      for (let n = 0; r.status !== 200; n++) {
        const e = chError(await readAll(r.stream))
        if (e.code !== '373' || n >= 40) throw e
        await new Promise((ok) => setTimeout(ok, 250))
        r = await this.request(sql, id, abort.signal)
      }
      const format = String(r.headers['x-clickhouse-format'] ?? ''),
        summary = r.headers['x-clickhouse-summary']
      if (format && format !== 'JSONCompactEachRowWithNamesAndTypes') {
        // The statement asked for its own FORMAT: show that text.
        const text = await readAll(r.stream)
        if (text) {
          sink.columns([{ name: format, type: 'String', kind: 'text' }])
          await sink.rows([[text]])
        }
        return {}
      }
      let names: string[] | undefined,
        cols: Column[] | undefined,
        batch: Cell[][] = [],
        left = o.maxRows ?? Infinity
      // Every row starts with a bracket. Anything else is the error that ended the query, which may take several lines.
      let wrong: string | undefined
      try {
        for await (const line of readLines(r.stream)) {
          if (wrong !== undefined) {
            if (wrong.length < 20000) wrong += `\n${line}`
            continue
          }
          if (!line) continue
          if (line[0] !== '[') {
            wrong = line
            continue
          }
          let v: unknown[]
          try {
            v = JSON.parse(line)
          } catch {
            if (/DB::(Net)?Exception/.test(line)) {
              wrong = line
              continue
            }
            throw new DbError('The answer ended in the middle of a row')
          }
          if (!names) {
            names = v as string[]
            continue
          }
          if (!cols) {
            cols = names.map((name, i) => ({ name, type: v[i] as string, kind: kindOfType(v[i] as string) }))
            sink.columns(cols)
            continue
          }
          const c = cols
          batch.push(v.map((x, i) => cell(x, c[i]!)))
          if (batch.length >= 500 || batch.length >= left) {
            left -= batch.length
            const more = await sink.rows(batch)
            batch = []
            if (!more || left <= 0) {
              r.stream.destroy()
              return {}
            }
          }
        }
      } catch (e) {
        if (wrong === undefined) throw e
      }
      if (wrong !== undefined) throw chError(wrong)
      if (batch.length) await sink.rows(batch)
      if (cols || !summary) return {}
      const written = Number(JSON.parse(String(summary)).written_rows ?? 0)
      return written ? { affected: written } : {}
    } catch (e: any) {
      if (abort.signal.aborted) throw new DbError('Cancelled', { lost: e.lost })
      throw e
    } finally {
      this.running = undefined
    }
  }
  async cancel(): Promise<void> {
    const r = this.running
    if (!r) return
    r.abort.abort()
    const k = await this.request(`KILL QUERY WHERE query_id = '${r.id}' ASYNC`, randomUUID(), undefined, false)
    await readAll(k.stream)
  }
  async close(): Promise<void> {
    this.open = false
    this.running?.abort.abort()
  }
  async use(schema: string): Promise<void> {
    this.database = schema
  }
}
function chError(text: string): DbError {
  const m = /Code: (\d+)\. DB::(?:Exception|NetException): ([\s\S]*)/.exec(text)
  const theirs = (m?.[2] ?? text)
    .replace(/\r?\n\d+ \w+\r?\n__exception__\s*$/, '')
    .trim()
    .slice(0, 4000)
  return new DbError(theirs || 'The answer ended early', {
    code: m?.[1] ?? '',
    pos: Number(/failed at position (\d+)/.exec(text)?.[1] ?? 0),
    theirs,
    // Something in between answered for it.
    lost: !m
  })
}
function cell(v: unknown, c: Column): Cell {
  if (v === null) return null
  if (typeof v === 'object') return JSON.stringify(v)
  if (typeof v === 'string' && c.kind === 'number') return exactNumber(v)
  return v as Cell
}
const lit = (s: string) => literal('clickhouse', s)

export const clickhouse: Driver = {
  params: 'inline',
  denied: /^497$/,
  async connect(cfg) {
    const c = new ChConnection(cfg)
    c.version = `ClickHouse ${(await query(c, 'SELECT version() AS v'))[0]!['v']}`
    c.plain = true
    // Releases that do not know this setting always write plain text. Someone else may have fixed it.
    await query(c, 'SELECT 1 AS x').catch(async (e) => {
      c.plain = false
      c.wait = e.code !== '115'
      await query(c, 'SELECT 1 AS x')
    })
    return c
  },
  async schemas(c) {
    return (await query(c, 'SELECT name, name = currentDatabase() AS cur FROM system.databases ORDER BY name')).map((r) => ({
      name: r['name'],
      current: !!r['cur']
    }))
  },
  async objects(c, schema) {
    const out: ObjInfo[] = (
      await query(
        c,
        `SELECT name, engine, comment FROM system.tables WHERE database = ${lit(schema)} AND NOT startsWith(name, '.inner') AND NOT is_temporary ORDER BY name`
      )
    ).map((r) => ({
      name: r['name'],
      kind: r['engine'] === 'View' ? 'view' : r['engine'] === 'MaterializedView' ? 'matview' : 'table',
      detail: r['engine'],
      ...(r['comment'] ? { comment: r['comment'] } : {})
    }))
    return out
  },
  async describe(c, schema, table) {
    const set = new TableSet(schema),
      and = (k: string) => (table === undefined ? '' : ` AND ${k} = ${lit(table)}`)
    for (const r of await query(
      c,
      `SELECT name, engine, engine_full, comment, primary_key AS pk FROM system.tables WHERE database = ${lit(schema)}${and('name')} AND NOT startsWith(name, '.inner') ORDER BY name`
    )) {
      const t = set.get(r['name'], r['engine'] === 'View' ? 'view' : r['engine'] === 'MaterializedView' ? 'matview' : 'table')
      if (r['comment']) t.comment = r['comment']
      if (r['engine_full']) t.suffix = `ENGINE = ${r['engine_full']}`
    }
    for (const r of await query(
      c,
      `SELECT table, name, type, default_kind AS dk, default_expression AS de, comment, is_in_primary_key AS pk FROM system.columns WHERE database = ${lit(schema)}${and('table')} ORDER BY table, position`
    )) {
      const t = set.find(r['table'])
      if (!t) continue
      t.columns.push({
        name: r['name'],
        type: r['type'],
        nullable: /^(LowCardinality\()?Nullable\(/.test(r['type']),
        default: r['de'] || null,
        ...(r['comment'] ? { comment: r['comment'] } : {}),
        ...(/MATERIALIZED|ALIAS/.test(r['dk']) ? { generated: true } : {})
      })
      if (r['pk']) (t.primaryKey ??= { columns: [] }).columns.push(r['name'])
    }
    for (const r of await query(
      c,
      `SELECT table, name, expr, type_full AS ty, granularity AS g FROM system.data_skipping_indices WHERE database = ${lit(schema)}${and('table')} ORDER BY table, name`
    ).catch((e) => {
      // Few accounts may see these, and the tables are of use without them.
      if (e.code !== '497') throw e
      lacks(set.all(), ['indexes'])
      return []
    }))
      set
        .find(r['table'])
        ?.indexes.push({
          name: r['name'],
          columns: String(r['expr']).split(/,\s*/),
          unique: false,
          type: r['ty'],
          def: `ALTER TABLE ${quoteId('clickhouse', schema)}.${quoteId('clickhouse', r['table'])} ADD INDEX ${quoteId('clickhouse', r['name'])} (${r['expr']}) TYPE ${r['ty']} GRANULARITY ${r['g']}`
        })
    return set.all()
  },
  async ddl(c, ref) {
    return (
      await query(
        c,
        `SELECT create_table_query AS d FROM system.tables WHERE database = ${lit(ref.schema ?? 'default')} AND name = ${lit(ref.name)}`
      )
    )[0]?.['d']
  },
  async explain(c, sql) {
    return planFromText((await query(c, `EXPLAIN indexes = 1 ${sql}`)).map((r) => String(Object.values(r)[0])).join('\n'))
  }
}
