/** Amazon Keyspaces: the protocol of Cassandra with rules of its own. */
import cassandraDriver from 'cassandra-driver'
import { createHash, createHmac } from 'node:crypto'
import { quoteId } from '../../shared/dialects.ts'
import { keyspacesRegion } from '../../shared/url.ts'
import type { ObjInfo, ObjRef } from '../../shared/types.ts'
import { createTable } from '../../shared/sqlgen.ts'
import { type AwsKeys, awsKeys } from './aws.ts'
import { type ConnectConfig, DbError, type Driver, type RunInfo, type RunOptions, type Sink } from './base.ts'
import { CqlConnection, describeCql, level, listTypes, schemasOf, typeDdl } from './cassandra.ts'

const { auth } = cassandraDriver as any
const text = (s: string) => `'${s.replaceAll("'", "''")}'`

/** Answers the server's challenge: a signed request that is never sent, made for this one nonce. */
export function sign(nonce: string, region: string, k: AwsKeys, now = new Date()): string {
  const at = now.toISOString(),
    day = at.slice(0, 10).replaceAll('-', ''),
    scope = `${day}/${region}/cassandra/aws4_request`
  const sha = (s: string) => createHash('sha256').update(s).digest('hex'),
    mac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest()
  const asked = [
    'X-Amz-Algorithm=AWS4-HMAC-SHA256',
    `X-Amz-Credential=${encodeURIComponent(`${k.accessKeyId}/${scope}`)}`,
    `X-Amz-Date=${encodeURIComponent(at)}`,
    'X-Amz-Expires=900'
  ].join('&')
  const request = `PUT\n/authenticate\n${asked}\nhost:cassandra\n\nhost\n${sha(nonce)}`
  const key = mac(mac(mac(mac(`AWS4${k.secretAccessKey}`, day), region), 'cassandra'), 'aws4_request')
  return `signature=${mac(key, `AWS4-HMAC-SHA256\n${at}\n${scope}\n${sha(request)}`).toString('hex')},access_key=${k.accessKeyId},amzdate=${at}${k.sessionToken ? `,session_token=${k.sessionToken}` : ''}`
}
class SigV4 extends (auth.AuthProvider as new () => object) {
  constructor(
    readonly region: string,
    readonly keys: () => Promise<AwsKeys>
  ) {
    super()
  }
  newAuthenticator() {
    const { region, keys } = this
    return {
      initialResponse: (done: (e: unknown, b?: Buffer) => void) => done(null, Buffer.from('SigV4\0\0')),
      evaluateChallenge: (b: Buffer, done: (e: unknown, b?: Buffer) => void) => {
        const nonce = /nonce=([^,]*)/.exec(b.toString())?.[1]
        if (!nonce) return done(new Error('The server did not ask for an AWS signature'))
        keys().then((k) => done(null, Buffer.from(sign(nonce, region, k))), done)
      },
      onAuthenticationSuccess() {}
    }
  }
}

/** What a statement makes or removes. Keyspaces answers before the work is done, and until then the table cannot be used. */
export function changed(sql: string): { word: 'KEYSPACE' | 'TABLE' | 'TYPE'; gone: boolean; keyspace?: string; name: string } | undefined {
  const name = '("(?:[^"]|"")+"|\\w+)',
    m = new RegExp(
      `^\\s*(?:(?:--|//)[^\\n]*\\n\\s*|/\\*[\\s\\S]*?\\*/\\s*)*(CREATE|DROP|ALTER|RESTORE)\\s+(KEYSPACE|SCHEMA|TABLE|COLUMNFAMILY|TYPE)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${name}(?:\\s*\\.\\s*${name})?`,
      'i'
    ).exec(sql)
  if (!m) return undefined
  const plain = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase()),
    w = m[2]!.toUpperCase()
  return {
    word: w === 'SCHEMA' ? 'KEYSPACE' : w === 'COLUMNFAMILY' ? 'TABLE' : (w as 'TABLE'),
    gone: m[1]!.toUpperCase() === 'DROP',
    ...(m[4] ? { keyspace: plain(m[3]!) } : {}),
    name: plain(m[4] ?? m[3]!)
  }
}
const WAIT = 10 * 60_000

class KeyspacesConnection extends CqlConnection {
  private ended = false
  private wake: (() => void) | undefined
  private waiting = false
  override async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const c = changed(sql)
    if (!c) return super.run(sql, sink, o)
    this.ended = false
    this.waiting = true
    try {
      const r = await super.run(sql, sink, o)
      await this.settled(c)
      return r
    } finally {
      this.waiting = false
      this.wake = undefined
    }
  }
  private async settled(c: NonNullable<ReturnType<typeof changed>>): Promise<void> {
    const keyspace = c.keyspace ?? String(this.client.keyspace ?? '').replace(/^"(.*)"$/, '$1'),
      end = Date.now() + WAIT
    const ask =
      c.word === 'KEYSPACE'
        ? `SELECT keyspace_name FROM system_schema_mcs.keyspaces WHERE keyspace_name = ${text(c.name)}`
        : `SELECT status FROM system_schema_mcs.${c.word.toLowerCase()}s WHERE keyspace_name = ${text(keyspace)} AND ${c.word.toLowerCase()}_name = ${text(c.name)}`
    for (let nap = 250; ; nap = Math.min(nap * 1.5, 3000)) {
      let row: Record<string, any> | undefined
      // The statement itself has worked. An account that may not see how far it is does not have to wait for nothing.
      try {
        row = (await this.all(ask))[0]
      } catch {
        return
      }
      if (c.gone ? !row : row && (c.word === 'KEYSPACE' || !row['status'] || String(row['status']).toUpperCase() === 'ACTIVE')) return
      if (this.ended) throw new DbError(`Stopped waiting. Amazon Keyspaces goes on with ${c.name} in the background.`)
      if (Date.now() > end)
        throw new DbError(
          `Amazon Keyspaces is still working on ${c.name}${row?.['status'] ? ` (${row['status']})` : ''}. Refresh later to see whether it is done.`
        )
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, nap)
        this.wake = () => {
          clearTimeout(t)
          ok()
        }
      })
    }
  }
  override async cancel(): Promise<void> {
    if (!this.waiting) return super.cancel()
    this.ended = true
    this.wake?.()
  }
}

/** The settings that make a table what it is, without what the service notes down by itself. */
function custom(m: unknown): string {
  const map = (x: unknown): [string, any][] => (x instanceof Map ? [...x] : Object.entries((x as object) ?? {})),
    num = /^\d+$/
  const kept = map(m)
    .map(([k, v]) => [k, map(v).filter(([n]) => !/timestamp|^last_/.test(n))] as const)
    .filter(
      ([k, v]) =>
        v.length && /^(capacity_mode|client_side_timestamps|encryption_specification|point_in_time_recovery|ttl|cdc_specification)$/.test(k)
    )
  return kept.length
    ? `CUSTOM_PROPERTIES = {${kept.map(([k, v]) => `${text(k)}: {${v.map(([n, x]) => `${text(n)}: ${num.test(String(x)) ? x : text(String(x))}`).join(', ')}}`).join(', ')}}`
    : ''
}

export const keyspaces: Driver = {
  params: 'inline',
  denied: /^8448$/,
  async connect(cfg: ConnectConfig) {
    if (!cfg.tls) throw new DbError('Amazon Keyspaces only accepts encrypted connections; choose one under SSL / SSH')
    const how = cfg.source.aws?.auth ?? 'key',
      { user, ...rest } = cfg
    let authProvider: unknown
    if (how === 'password') {
      if (!user) throw new DbError('Enter the user name and password that IAM made for Amazon Keyspaces')
      authProvider = new auth.PlainTextAuthProvider(user, cfg.password ?? '')
    } else {
      const region = cfg.options['region'] || keyspacesRegion(cfg.source.host ?? '')
      if (!region) throw new DbError('The AWS region cannot be read from the host name; add the driver option region=…')
      authProvider = new SigV4(region, await awsKeys(cfg))
    }
    const c = await CqlConnection.connect(
      rest,
      { authProvider, queryOptions: { consistency: level(cfg.options['consistency'] || 'LOCAL_QUORUM') } },
      KeyspacesConnection
    )
    c.version = `Amazon Keyspaces (${c.version})`
    return c
  },
  async schemas(c) {
    return schemasOf(
      c as CqlConnection,
      (await (c as CqlConnection).all('SELECT keyspace_name FROM system_schema.keyspaces')).map((r) => r['keyspace_name'] as string)
    )
  },
  async objects(x, schema) {
    const c = x as CqlConnection,
      tables = await c.all(`SELECT table_name, comment FROM system_schema.tables WHERE keyspace_name = ${text(schema)}`)
    return [
      ...tables.map((r): ObjInfo => ({ name: r['table_name'], kind: 'table', ...(r['comment'] ? { comment: r['comment'] } : {}) })),
      ...(await listTypes(c, schema))
    ]
  },
  async describe(x, schema, table) {
    return (await describeCql(x as CqlConnection, schema, table)).set.all()
  },
  async ddl(x, ref: ObjRef) {
    const c = x as CqlConnection
    if (ref.kind === 'type') return typeDdl(c, ref)
    const t = (await describeCql(c, ref.schema!, ref.name)).set.find(ref.name)
    if (ref.kind !== 'table' || !t) return undefined
    const own = custom(
      (
        await c.some(
          `SELECT custom_properties FROM system_schema_mcs.tables WHERE keyspace_name = ${text(ref.schema!)} AND table_name = ${text(ref.name)}`
        )
      )[0]?.['custom_properties']
    )
    return (
      createTable('keyspaces', { ...t, ...(own || t.suffix ? { suffix: [own, t.suffix].filter(Boolean).join('\n  AND ') } : {}) }).join(
        ';\n'
      ) + ';'
    )
  },
  /** There is no COUNT; the rows are counted here, which reads (and is billed for) all of them. */
  async count(x, ref, where) {
    const c = x as CqlConnection,
      t = (await describeCql(c, ref.schema!, ref.name)).set.find(ref.name)
    let n = 0
    await c.run(
      `SELECT ${t?.primaryKey ? quoteId('keyspaces', t.primaryKey.columns[0]!) : '*'} FROM ${quoteId('keyspaces', ref.schema!)}.${quoteId('keyspaces', ref.name)}${where ? ` WHERE ${where} ALLOW FILTERING` : ''}`,
      {
        columns() {},
        rows: (r) => {
          n += r.length
          return true
        }
      }
    )
    return n
  }
}
