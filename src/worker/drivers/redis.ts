import { Redis } from 'ioredis'
import type { Cell, Column, ObjInfo } from '../../shared/types.ts'
import { DbError, type ConnectConfig, type Connection, type Driver, type RunInfo, type RunOptions, type Sink, quoted } from './base.ts'

/** A command line split the way redis-cli does it. */
function splitCommand(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    while (/\s/.test(line[i] ?? '')) i++
    if (i >= line.length) break
    let cur = ''
    const q = line[i]
    if (q === '"' || q === "'") {
      i++
      for (;;) {
        const c = line[i++]
        if (c === undefined) throw new DbError('Unclosed quote')
        if (c === q) break
        if (q === '"' && c === '\\') {
          const e = line[i++] ?? ''
          if (e === 'x' && /^[\da-f]{2}/i.test(line.slice(i, i + 2))) {
            cur += String.fromCharCode(parseInt(line.slice(i, i + 2), 16))
            i += 2
          } else cur += ({ n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' } as Record<string, string>)[e] ?? e
        } else if (q === "'" && c === '\\' && line[i] === "'") {
          cur += "'"
          i++
        } else cur += c
      }
    } else while (i < line.length && !/\s/.test(line[i]!)) cur += line[i++]
    out.push(cur)
  }
  return out
}
const text = (v: unknown): Cell =>
  v === null || v === undefined
    ? null
    : typeof v === 'number'
      ? v
      : Buffer.isBuffer(v)
        ? buf(v)
        : Array.isArray(v)
          ? JSON.stringify(v.map(text))
          : String(v)
const buf = (b: Buffer): string => {
  const s = b.toString('utf8')
  return s.includes('\ufffd') && !Buffer.from(s, 'utf8').equals(b) ? '0x' + b.toString('hex') : s
}
const T = (name: string, type = 'string'): Column => ({ name, type, kind: type === 'number' ? 'number' : 'text' })
const PAIRS = /^(HGETALL|CONFIG)$/

class RedisConnection implements Connection {
  version = ''
  open = true
  constructor(readonly redis: Redis) {}
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const args = splitCommand(sql)
    if (!args.length) return {}
    const cmd = args[0]!.toUpperCase()
    if (/^(SUBSCRIBE|PSUBSCRIBE|SSUBSCRIBE|MONITOR|SYNC|PSYNC|QUIT|SHUTDOWN|REPLICAOF|SLAVEOF)$/.test(cmd))
      throw new DbError(`${cmd} is not available here`)
    let r: unknown
    try {
      r = await (this.redis as any).callBuffer(args[0]!, ...args.slice(1))
    } catch (e: any) {
      // Anything else than an answer means that the line is gone, though the event that says so may still come.
      if (e.name !== 'ReplyError') this.open = false
      throw new DbError(e.message, quoted(e))
    }
    if (Array.isArray(r)) {
      let rows: Cell[][]
      const scores = args.some((a) => /^withscores$/i.test(a))
      if (cmd === 'SCAN' || cmd === 'HSCAN' || cmd === 'SSCAN' || cmd === 'ZSCAN') {
        const [cursor, items] = r as [Buffer, Buffer[]]
        sink.columns([T('cursor'), T('item')])
        rows = items.map((x) => [text(cursor), text(x)])
      } else if (PAIRS.test(cmd) || scores) {
        sink.columns([T(scores ? 'member' : 'field'), T(scores ? 'score' : 'value')])
        rows = []
        for (let i = 0; i < r.length; i += 2) rows.push([text(r[i]), text(r[i + 1])])
      } else {
        sink.columns([T('#', 'number'), T('value')])
        rows = r.map((x, i) => [i + 1, text(x)])
      }
      rows = rows.slice(0, o.maxRows ?? Infinity)
      if (rows.length) await sink.rows(rows)
      return {}
    }
    const v = text(r)
    if (cmd === 'INFO' && typeof v === 'string') {
      sink.columns([T('name'), T('value')])
      await sink.rows(
        v
          .split(/\r?\n/)
          .filter((l) => l && !l.startsWith('#'))
          .map((l) => {
            const i = l.indexOf(':')
            return [l.slice(0, i), l.slice(i + 1)]
          })
      )
      return {}
    }
    if (v === 'OK') return { messages: ['OK'] }
    sink.columns([T('result', typeof v === 'number' ? 'number' : 'string')])
    await sink.rows([[v]])
    return {}
  }
  async cancel(): Promise<void> {
    this.open = false
    this.redis.disconnect()
  }
  async close(): Promise<void> {
    this.open = false
    this.redis.disconnect()
  }
  async use(schema: string): Promise<void> {
    await this.redis.select(Number(schema.replace(/^db/, '')))
  }
}

const MAX_KEYS = 5000
export const redis: Driver = {
  params: 'inline',
  async connect(cfg: ConnectConfig) {
    const client = new Redis({
      host: cfg.host,
      port: cfg.port,
      ...(cfg.user ? { username: cfg.user } : {}),
      ...(cfg.password ? { password: cfg.password } : {}),
      db: Number(cfg.database || 0),
      ...(cfg.tls ? { tls: cfg.tls } : {}),
      lazyConnect: true,
      connectTimeout: cfg.timeoutMs,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      enableOfflineQueue: false,
      connectionName: 'orca-database-tool'
    } as any)
    let last: Error | undefined
    client.on('error', (e: Error) => {
      last = e
    })
    try {
      await client.connect()
    } catch (e: any) {
      client.disconnect()
      throw new DbError((last ?? e).message)
    }
    const c = new RedisConnection(client)
    client.on('close', () => {
      c.open = false
    })
    try {
      c.version = `Redis ${/redis_version:(\S+)/.exec(await client.info('server'))?.[1] ?? ''}`
    } catch (e: any) {
      client.disconnect()
      throw new DbError(e.message)
    }
    return c
  },
  async schemas(c) {
    const r = (c as RedisConnection).redis,
      counts = new Map([...(await r.info('keyspace')).matchAll(/^db(\d+):/gm)].map((m) => [m[1]!, true]))
    const n = await r.config('GET', 'databases').then(
        (x: any) => Number(x[1]) || 16,
        () => 16
      ),
      now = String((r as any).condition?.select ?? 0)
    return Array.from({ length: n }, (_, i) => String(i))
      .filter((i) => counts.has(i) || i === now || i === '0')
      .map((i) => ({ name: `db${i}`, current: i === now }))
  },
  async objects(c, schema) {
    const r = (c as RedisConnection).redis,
      keys: string[] = []
    await c.use!(schema)
    let cursor = '0'
    // SCAN never blocks the server the way KEYS does.
    do {
      const [next, found] = await r.scan(cursor, 'COUNT', 1000)
      cursor = next
      keys.push(...found)
    } while (cursor !== '0' && keys.length < MAX_KEYS)
    keys.sort()
    const types = await Promise.all(keys.map((k) => r.type(k)))
    return keys.map((name, i): ObjInfo => ({ name, kind: 'key', detail: types[i]! }))
  },
  async describe() {
    return []
  },
  async browse(c, ref, o) {
    const r = (c as RedisConnection).redis,
      k = ref.name
    await c.use!(ref.schema ?? 'db0')
    const type = await r.type(k),
      end = o.offset + o.limit,
      q = JSON.stringify(k)
    const page = (columns: Column[], rows: Cell[][], statement: string, hasMore = false) => ({
      columns,
      rows,
      hasMore,
      key: [],
      statement,
      readOnlyReason: 'redis'
    })
    // Members of a hash or set have no order to page by, so walk until the page is full.
    const walk = async (scan: (cur: string) => Promise<[string, string[]]>, width: number): Promise<{ rows: Cell[][]; more: boolean }> => {
      const all: string[] = []
      let cur = '0'
      do {
        const [n, items] = await scan(cur)
        cur = n
        all.push(...items)
      } while (cur !== '0' && all.length < (end + 1) * width)
      const rows: Cell[][] = []
      for (let i = o.offset * width; i < Math.min(all.length, end * width); i += width) rows.push(all.slice(i, i + width))
      return { rows, more: all.length > end * width }
    }
    switch (type) {
      case 'string':
        return page([T('value')], [[text(await r.getBuffer(k))]], `GET ${q}`)
      case 'hash': {
        const w = await walk((x) => r.hscan(k, x, 'COUNT', 500), 2)
        return page([T('field'), T('value')], w.rows, `HGETALL ${q}`, w.more)
      }
      case 'set': {
        const w = await walk((x) => r.sscan(k, x, 'COUNT', 500), 1)
        return page([T('member')], w.rows, `SMEMBERS ${q}`, w.more)
      }
      case 'list': {
        const l = await r.lrange(k, o.offset, end)
        return page(
          [T('index', 'number'), T('value')],
          l.slice(0, o.limit).map((v, i) => [o.offset + i, v]),
          `LRANGE ${q} ${o.offset} ${end - 1}`,
          l.length > o.limit
        )
      }
      case 'zset': {
        const l = await r.zrange(k, o.offset, end, 'WITHSCORES'),
          rows: Cell[][] = []
        for (let i = 0; i < l.length; i += 2) rows.push([l[i]!, l[i + 1]!])
        return page(
          [T('member'), T('score', 'number')],
          rows.slice(0, o.limit),
          `ZRANGE ${q} ${o.offset} ${end - 1} WITHSCORES`,
          rows.length > o.limit
        )
      }
      case 'stream': {
        const l = (await r.xrange(k, '-', '+', 'COUNT', end + 1)) as [string, string[]][]
        return page(
          [T('id'), T('fields')],
          l.slice(o.offset, end).map(([id, f]) => {
            const m: Record<string, string> = {}
            for (let i = 0; i < f.length; i += 2) m[f[i]!] = f[i + 1]!
            return [id, JSON.stringify(m)]
          }),
          `XRANGE ${q} - + COUNT ${o.limit}`,
          l.length > end
        )
      }
      case 'none':
        throw new DbError('This key no longer exists')
      default:
        throw new DbError(`Keys of type ${type} are not shown; use the console`)
    }
  },
  async ddl(c, ref) {
    const r = (c as RedisConnection).redis
    await c.use!(ref.schema ?? 'db0')
    const [type, ttl, enc, mem] = await Promise.all([
      r.type(ref.name),
      r.ttl(ref.name),
      r.object('ENCODING', ref.name).catch(() => ''),
      (r as any).call('MEMORY', 'USAGE', ref.name).catch(() => '')
    ])
    return `# type: ${type}\n# ttl: ${ttl === -1 ? 'none' : ttl}\n# encoding: ${enc}\n# memory: ${mem} bytes`
  }
}
