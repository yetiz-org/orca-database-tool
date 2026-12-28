import {
  DescribeTableCommand,
  DynamoDBClient,
  ExecuteStatementCommand,
  ListTablesCommand,
  type AttributeValue,
  type TableDescription
} from '@aws-sdk/client-dynamodb'
import type { Cell, Column, ColumnInfo, TableInfo } from '../../shared/types.ts'
import { dynamoJson, isHex, qualify, quoteId } from '../../shared/dialects.ts'
import { awsKeys } from './aws.ts'
import { DbError, type Connection, type Driver, type RunInfo, type RunOptions, type Sink, exactNumber, hex, unhex, quoted } from './base.ts'

type Attr = AttributeValue
/** As JSON. What JSON has no form for says so itself, so that an edited value goes back as what it was. */
const json = (a: Attr): unknown => {
  if (a.S !== undefined) return a.S
  if (a.N !== undefined) return String(Number(a.N)) === a.N ? Number(a.N) : { $number: a.N }
  if (a.BOOL !== undefined) return a.BOOL
  if (a.B) return { $binary: hex(a.B) }
  if (a.L) return a.L.map(json)
  if (a.M) return Object.fromEntries(Object.entries(a.M).map(([k, v]) => [k, json(v)]))
  const set = a.SS?.map((S) => ({ S })) ?? a.NS?.map((N) => ({ N })) ?? a.BS?.map((B) => ({ B }))
  return set ? { $set: set.map(json) } : null
}
const MIXED = ' | '
/** Where a column holds one type only, its name says enough. In any other, each value has to show by itself what it is. */
const cell = (a: Attr, mixed: boolean): Cell => {
  if (a.N !== undefined) return exactNumber(a.N)
  if (!mixed && a.B) return hex(a.B)
  if (mixed && a.S !== undefined && dynamoJson(a.S, MIXED) !== a.S) return JSON.stringify({ $string: a.S })
  const v = json(a) as any
  return v !== null && typeof v === 'object' ? JSON.stringify(mixed ? v : (v.$set ?? v)) : v
}
const typeOf = (a: Attr) => Object.keys(a)[0] ?? 'NULL'
const KIND: Record<string, Column['kind']> = {
  N: 'number',
  BOOL: 'bool',
  B: 'binary',
  L: 'json',
  M: 'json',
  SS: 'json',
  NS: 'json',
  BS: 'json'
}
const NAME: Record<string, string> = {
  S: 'string',
  N: 'number',
  BOOL: 'boolean',
  B: 'binary',
  L: 'list',
  M: 'map',
  SS: 'string set',
  NS: 'number set',
  BS: 'binary set',
  NULL: 'null'
}
const bytes = (v: string) => {
  if (!isHex(v)) throw new DbError(`Binary values are written as 0x and hexadecimal digits: ${v.slice(0, 40)}`)
  return unhex(v)
}
function toAttr(v: any, type = ''): Attr {
  if (v === null || v === undefined) return { NULL: true }
  if (typeof v === 'string') {
    const j = dynamoJson(v, type)
    if (j !== undefined) return toAttr(j)
    return type === 'number' ? { N: v } : type === 'binary' ? { B: bytes(v) } : { S: v }
  }
  if (typeof v === 'number') return { N: String(v) }
  if (typeof v === 'boolean') return { BOOL: v }
  if (Array.isArray(v)) return { L: v.map((x) => toAttr(x)) }
  if (v.$string) return { S: v.$string }
  if (v.$number) return { N: v.$number }
  if (v.$binary) return { B: bytes(v.$binary) }
  if (Array.isArray(v.$set)) {
    if (!v.$set.length) throw new DbError('DynamoDB has no empty sets')
    const of = v.$set.map((x: unknown) => toAttr(x)) as any[],
      t = typeOf(of[0])
    return { [`${t}S`]: of.map((x) => x[t]) } as unknown as Attr
  }
  return { M: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toAttr(x)])) }
}
function tabulate(items: Record<string, Attr>[], first: string[] = []): { columns: Column[]; rows: Cell[][] } {
  const types = new Map<string, Set<string>>(first.map((n) => [n, new Set()]))
  for (const it of items)
    for (const [k, v] of Object.entries(it)) {
      if (!types.has(k)) types.set(k, new Set())
      if (!v.NULL) types.get(k)!.add(typeOf(v))
    }
  const names = [...types.keys()]
  return {
    columns: names.map((name) => {
      const t = [...types.get(name)!]
      return { name, type: t.map((x) => NAME[x]).join(MIXED) || 'null', kind: t.length === 1 ? (KIND[t[0]!] ?? 'text') : 'text' }
    }),
    rows: items.map((it) => names.map((n) => (it[n] ? cell(it[n]!, types.get(n)!.size > 1) : null)))
  }
}

const READS = /^\s*(select|exists)/i

class DynamoConnection implements Connection {
  version = 'Amazon DynamoDB'
  open = true
  private abort: AbortController | undefined
  /** Where the last page ended: reading a table from its start again for every page would be paid for again. */
  private next: { statement: string; at: number; token: string } | undefined
  /** `once` sends what writes: sent again after an answer that did not come, it could be done twice. */
  constructor(
    readonly client: DynamoDBClient,
    private readonly once: DynamoDBClient
  ) {}
  private async send(command: ExecuteStatementCommand, statement: string, abortSignal: AbortSignal) {
    if (READS.test(statement)) return this.client.send(command, { abortSignal })
    return this.once.send(command, { abortSignal }).catch((e) => {
      // This one was refused, not done.
      if (!/^(ProvisionedThroughputExceeded|Throttling|RequestLimitExceeded)/.test(e.name)) throw e
      return new Promise((ok) => setTimeout(ok, 200)).then(() => this.once.send(command, { abortSignal }))
    })
  }
  async items(statement: string, params: Attr[], max: number, skip = 0): Promise<{ items: Record<string, Attr>[]; more: boolean }> {
    const items: Record<string, Attr>[] = []
    let NextToken = this.next?.statement === statement && this.next.at === skip ? this.next.token : undefined
    const from = skip
    if (NextToken) skip = 0
    const end = skip + max
    this.abort = new AbortController()
    try {
      do {
        const r = await this.send(
          new ExecuteStatementCommand({
            Statement: statement,
            // With a filter it would count the rows looked at.
            ...(/\bwhere\b/i.test(statement) ? {} : { Limit: Math.min(end - items.length, 1000) }),
            ...(params.length ? { Parameters: params } : {}),
            ...(NextToken ? { NextToken } : {})
          }),
          statement,
          this.abort.signal
        )
        items.push(...(r.Items ?? []))
        NextToken = r.NextToken
      } while (NextToken && items.length < end)
    } catch (e: any) {
      const status = e.$metadata?.httpStatusCode
      throw new DbError(e.name === 'AbortError' ? 'Cancelled' : e.message, {
        code: e.name,
        ...(e.name === 'AbortError' ? {} : quoted(e)),
        lost: status ? status >= 500 || status === 408 : !/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/.test(e.code)
      })
    } finally {
      this.abort = undefined
    }
    // Only where it ended exactly there; a filtered page may have read past its end.
    this.next = NextToken && items.length === end ? { statement, at: from + max, token: NextToken } : undefined
    return { items: items.slice(skip, end), more: items.length > end || !!NextToken }
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const params = (o.params ?? []).map(({ value, type = '', kind }) => {
      if (/^(string|number|boolean|binary|list|map|null|.* set|.* \| .*)$/.test(type)) return toAttr(value, type)
      // Copied from another database, whose numbers may be more than DynamoDB takes for one: money, NaN, over 38 digits.
      return toAttr(value, kind === 'number' && !/^-?0*\.?0*(\d\.?){1,38}(e[+-]?\d+)?$/i.test(String(value)) ? 'string' : kind)
    })
    const { items } = await this.items(sql.replace(/;\s*$/, ''), params, o.maxRows && Number.isFinite(o.maxRows) ? o.maxRows : 1e9)
    if (!items.length && !READS.test(sql)) return { affected: 1 }
    const t = tabulate(items)
    sink.columns(t.columns.length ? t.columns : [{ name: 'result', type: '', kind: 'text' }])
    for (let i = 0; i < t.rows.length && t.columns.length; i += 500) if (!(await sink.rows(t.rows.slice(i, i + 500)))) break
    return {}
  }
  async cancel(): Promise<void> {
    this.abort?.abort()
  }
  async close(): Promise<void> {
    this.open = false
    this.client.destroy()
    this.once.destroy()
  }
}

const tableOf = async (c: Connection, TableName: string) =>
  (await (c as DynamoConnection).client.send(new DescribeTableCommand({ TableName }))).Table!
const keyOf = (t: TableDescription) => [...(t.KeySchema ?? [])].sort((a) => (a.KeyType === 'HASH' ? -1 : 1)).map((k) => k.AttributeName!)

/** Only keys have a type of their own, those of the table and of its indexes. */
const keyTypes = (t: TableDescription) => new Map((t.AttributeDefinitions ?? []).map((a) => [a.AttributeName!, NAME[a.AttributeType!]!]))

export const dynamodb: Driver = {
  params: 'question',
  async connect(cfg) {
    const endpoint = cfg.options['endpoint'] || (cfg.source.host ? `${cfg.tls ? 'https' : 'http'}://${cfg.host}:${cfg.port}` : undefined)
    const usual = {
      region: cfg.database || cfg.options['region'] || 'us-east-1',
      ...(endpoint ? { endpoint } : {}),
      credentials: await awsKeys(cfg)
    }
    const client = new DynamoDBClient({ ...usual, maxAttempts: 2 }),
      once = new DynamoDBClient({ ...usual, maxAttempts: 1 })
    try {
      await client.send(new ListTablesCommand({ Limit: 1 }), { abortSignal: AbortSignal.timeout(cfg.timeoutMs) })
    } catch (e: any) {
      // An account may be allowed its own tables and not the list of all.
      if (e.name !== 'AccessDeniedException') {
        client.destroy()
        throw new DbError(e.message, { code: e.name })
      }
    }
    const { line } = cfg
    if (line)
      for (const x of [client, once]) {
        const send = x.send.bind(x) as (...a: unknown[]) => unknown
        x.send = ((...a: unknown[]) => line.open(() => send(...a))) as typeof x.send
      }
    return new DynamoConnection(client, once)
  },
  async schemas() {
    return [{ name: '', current: true }]
  },
  async objects(c) {
    const out: string[] = []
    let start: string | undefined
    do {
      const r = await (c as DynamoConnection).client.send(new ListTablesCommand(start ? { ExclusiveStartTableName: start } : {}))
      out.push(...(r.TableNames ?? []))
      start = r.LastEvaluatedTableName
    } while (start)
    return out.map((name) => ({ name, kind: 'table' as const }))
  },
  async describe(c, _schema, table) {
    const d = c as DynamoConnection,
      out: TableInfo[] = []
    for (const name of table === undefined ? (await dynamodb.objects(c, '')).slice(0, 100).map((x) => x.name) : [table]) {
      const t = await tableOf(d, name),
        key = keyOf(t),
        defs = keyTypes(t)
      const sample = tabulate((await d.items(`SELECT * FROM ${quoteId('dynamodb', name)}`, [], 25)).items, key)
      const columns: ColumnInfo[] = sample.columns.map((x) => ({
        name: x.name,
        type: defs.get(x.name) ?? x.type,
        nullable: !key.includes(x.name)
      }))
      for (const [n, type] of defs) if (!columns.some((x) => x.name === n)) columns.push({ name: n, type, nullable: true })
      out.push({
        name,
        kind: 'table',
        columns,
        primaryKey: { columns: key },
        foreignKeys: [],
        indexes: [...(t.GlobalSecondaryIndexes ?? []), ...(t.LocalSecondaryIndexes ?? [])].map((i) => ({
          name: i.IndexName!,
          columns: (i.KeySchema ?? []).map((k) => k.AttributeName!),
          unique: false
        }))
      })
    }
    return out
  },
  async ddl(c, ref) {
    const t = await tableOf(c, ref.name)
    return JSON.stringify(
      {
        TableName: t.TableName,
        AttributeDefinitions: t.AttributeDefinitions,
        KeySchema: t.KeySchema,
        BillingModeSummary: t.BillingModeSummary,
        ProvisionedThroughput: t.ProvisionedThroughput,
        GlobalSecondaryIndexes: t.GlobalSecondaryIndexes,
        LocalSecondaryIndexes: t.LocalSecondaryIndexes,
        ItemCount: t.ItemCount,
        TableSizeBytes: t.TableSizeBytes,
        TableStatus: t.TableStatus
      },
      null,
      2
    )
  },
  async browse(c, ref, o) {
    const key = keyOf(await tableOf(c, ref.name)),
      statement = `SELECT * FROM ${qualify('dynamodb', ref)}${o.where?.trim() ? ` WHERE ${o.where.trim()}` : ''}${o.orderBy?.trim() ? ` ORDER BY ${o.orderBy.trim()}` : ''}`
    const { items, more } = await (c as DynamoConnection).items(statement, [], o.limit, o.offset)
    return { ...tabulate(items, key), hasMore: more, key, statement }
  },
  async cell(c, ref, key, column, type = '') {
    const types = keyTypes(await tableOf(c, ref.name)),
      names = Object.keys(key)
    const where = names.map((n) => `${quoteId('dynamodb', n)} = ?`).join(' AND ')
    const { items } = await (c as DynamoConnection).items(
      `SELECT * FROM ${qualify('dynamodb', ref)} WHERE ${where}`,
      names.map((n) => toAttr(key[n], types.get(n))),
      1
    )
    const a = items[0]?.[column]
    return a ? cell(a, type.includes(MIXED)) : null
  },
  async count(c, ref, where) {
    const key = keyOf(await tableOf(c, ref.name))[0]!,
      from = `SELECT ${quoteId('dynamodb', key)} FROM ${qualify('dynamodb', ref)}`
    return (await (c as DynamoConnection).items(where ? `${from} WHERE ${where}` : from, [], Infinity)).items.length
  }
}
