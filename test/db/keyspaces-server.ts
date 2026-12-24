/** A stand-in for Amazon Keyspaces: its sign-in, its refusals and its slow table creation, as the AWS documentation describes them, in front of a real Cassandra 3.11. It is not the service itself. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect as dial, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type TLSSocket } from 'node:tls'
import { sign } from '../../src/worker/drivers/keyspaces.ts'

export const KEY = { accessKeyId: 'AKIDODBTTEST00000001', secretAccessKey: 'odbt/test+secret' },
  SERVICE = { user: 'odbt-at-111122223333', password: 'made by IAM=' }
const NO = [
  /^\s*TRUNCATE\b/i,
  /^\s*(CREATE|DROP|ALTER)\s+(CUSTOM\s+)?(INDEX|MATERIALIZED|FUNCTION|AGGREGATE|TRIGGER|ROLE|USER)\b/i,
  /^\s*(OR REPLACE|GRANT|REVOKE|LIST|DESCRIBE|DESC)\b/i,
  /^\s*SELECT[^']*\b(COUNT|MIN|MAX|SUM|AVG)\s*\(/i,
  /^\s*ALTER\s+TABLE\s+\S+\s+(DROP|RENAME|ALTER)\b/i,
  /\bsystem_schema\.(views|indexes|functions|aggregates|triggers)\b/i,
  /^\s*ALTER\s+TYPE\b/i
]
const str = (s: string) => {
    const b = Buffer.from(s),
      n = Buffer.alloc(2)
    n.writeUInt16BE(b.length)
    return Buffer.concat([n, b])
  },
  bytes = (b: Buffer) => {
    const n = Buffer.alloc(4)
    n.writeInt32BE(b.length)
    return Buffer.concat([n, b])
  },
  int = (v: number) => {
    const b = Buffer.alloc(4)
    b.writeInt32BE(v)
    return b
  }
const frame = (op: number, stream: Buffer, body: Buffer, version = 0x84) =>
  Buffer.concat([Buffer.from([version, 0]), stream, Buffer.from([op]), int(body.length), body])
const fault = (stream: Buffer, message: string, code = 0x2200) => frame(0, stream, Buffer.concat([int(code), str(message)]))
const TEXT = Buffer.from([0, 0x0d]),
  MAP = Buffer.concat([Buffer.from([0, 0x21]), TEXT, Buffer.from([0, 0x21]), TEXT, TEXT])
type Props = Record<string, Record<string, string>>
const map = (o: Record<string, Buffer>) =>
  Buffer.concat([int(Object.keys(o).length), ...Object.entries(o).flatMap(([k, v]) => [bytes(Buffer.from(k)), bytes(v)])])
const props = (p: Props) =>
  map(
    Object.fromEntries(
      Object.entries(p).map(([k, v]) => [k, map(Object.fromEntries(Object.entries(v).map(([n, x]) => [n, Buffer.from(x)])))])
    )
  )
function rows(stream: Buffer, cols: [string, Buffer][], list: Buffer[][]): Buffer {
  return frame(
    8,
    stream,
    Buffer.concat([
      int(2),
      int(1),
      int(cols.length),
      str('system_schema_mcs'),
      str('t'),
      ...cols.flatMap(([n, t]) => [str(n), t]),
      int(list.length),
      ...list.flat().map(bytes)
    ])
  )
}
/** Cuts a stream into frames. */
function frames(on: (f: { op: number; stream: Buffer; body: Buffer; raw: Buffer }) => void): (d: Buffer) => void {
  let b = Buffer.alloc(0)
  return (d) => {
    b = Buffer.concat([b, d])
    while (b.length >= 9 && b.length >= 9 + b.readUInt32BE(5)) {
      const n = 9 + b.readUInt32BE(5),
        raw = Buffer.from(b.subarray(0, n))
      b = b.subarray(n)
      on({ op: raw[4]!, stream: raw.subarray(2, 4), body: raw.subarray(9), raw })
    }
  }
}
const plain = (s: string) => (s.startsWith('"') ? s.slice(1, -1) : s.toLowerCase())

export interface StandIn {
  port: number
  ca: string
  seen: { sql: string; consistency: number }[]
  /** How long a change takes, in ms. */ slow: number
  stop: () => void
}
export async function standIn(upstream: { host: string; port: number }, slow = 700): Promise<StandIn> {
  const dir = mkdtempSync(join(tmpdir(), 'odbt-ks-')),
    ca = join(dir, 'ca.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=odbt',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:cassandra.eu-west-1.amazonaws.com',
      '-keyout',
      join(dir, 'k.pem'),
      '-out',
      ca
    ],
    { stdio: 'ignore' }
  )
  const busy = new Map<string, { until: number; status: string }>(),
    custom = new Map<string, Props>(),
    seen: StandIn['seen'] = [],
    open = new Set<Socket>(),
    me = { slow } as StandIn
  const server = createServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(ca) }, (c: TLSSocket) => {
    const nonce = Math.random().toString(16).slice(2).padEnd(32, '0'),
      up = dial(upstream),
      held: Buffer[] = []
    let ready = false
    for (const s of [c, up]) {
      open.add(s)
      s.on('error', () => {})
      s.on('close', () => {
        open.delete(s)
        c.destroy()
        up.destroy()
      })
    }
    const send = (b: Buffer) => {
      if (ready) up.write(b)
      else held.push(b)
    }
    up.on('connect', () => up.write(frame(1, Buffer.alloc(2), Buffer.concat([Buffer.from([0, 1]), str('CQL_VERSION'), str('3.0.0')]), 4)))
    up.on(
      'data',
      frames((f) => {
        if (ready) {
          c.write(f.raw)
          return
        }
        if (f.op === 3) up.write(frame(0x0f, Buffer.alloc(2), bytes(Buffer.from('\0cassandra\0cassandra')), 4))
        else if (f.op === 0x10) {
          ready = true
          for (const b of held) up.write(b)
        } else c.destroy()
      })
    )
    const status = (ks: string, name: string) => {
      const b = busy.get(`${ks}.${name}`)
      if (b && b.until <= Date.now()) {
        busy.delete(`${ks}.${name}`)
        return undefined
      }
      return b?.status
    }
    let allowed = false
    c.on(
      'data',
      frames((f) => {
        // The driver starts with the newest version it knows and comes down when told.
        if ((f.raw[0]! & 0x7f) > 4) {
          c.write(fault(f.stream, 'Invalid or unsupported protocol version (5); the supported versions are (3/v3, 4/v4)', 0x000a))
          return
        }
        if (f.op === 1) {
          c.write(frame(3, f.stream, str('org.apache.cassandra.auth.PasswordAuthenticator')))
          return
        }
        if (f.op === 0x0f) {
          const said = f.body.subarray(4).toString(),
            done = (good: boolean, m: string) => {
              allowed = good
              c.write(good ? frame(0x10, f.stream, int(-1)) : fault(f.stream, m, 0x0100))
            }
          if (said === 'SigV4\0\0') c.write(frame(0x0e, f.stream, bytes(Buffer.from(`nonce=${nonce}`))))
          else if (said.startsWith('signature=')) {
            const at = /amzdate=([^,]+)/.exec(said)![1]!,
              id = /access_key=([^,]+)/.exec(said)![1]!,
              token = /session_token=(.*)$/.exec(said)?.[1]
            if (id !== KEY.accessKeyId) done(false, `Authentication failure: Access Key not found for the id: ${id}`)
            else
              done(
                said === sign(nonce, 'eu-west-1', { ...KEY, ...(token ? { sessionToken: token } : {}) }, new Date(at)),
                'Authentication failure: The request signature we calculated does not match'
              )
          } else done(said === `\0${SERVICE.user}\0${SERVICE.password}`, 'Provided username and/or password are incorrect')
          return
        }
        if (f.op !== 7) {
          if (allowed || f.op === 5) send(f.raw)
          return
        }
        if (!allowed) {
          c.write(fault(f.stream, 'You have not logged in', 0x2100))
          return
        }
        const n = f.body.readUInt32BE(0),
          sql = f.body.subarray(4, 4 + n).toString(),
          rest = f.body.subarray(4 + n),
          consistency = rest.readUInt16BE(0),
          select = /^\s*SELECT\b/i.test(sql)
        seen.push({ sql, consistency })
        if (!(select ? [1, 6, 10] : [6]).includes(consistency) && !/^\s*USE\b/i.test(sql)) {
          c.write(
            fault(
              f.stream,
              `Consistency level ${consistency} is not supported for this operation. Supported consistency levels are: ${select ? 'ONE, LOCAL_QUORUM, LOCAL_ONE' : 'LOCAL_QUORUM'}`
            )
          )
          return
        }
        if (NO.some((r) => r.test(sql))) {
          c.write(fault(f.stream, 'Unsupported statement for Amazon Keyspaces'))
          return
        }
        const mcs = /FROM\s+system_schema_mcs\.(\w+)/i.exec(sql)
        if (mcs) {
          const [ks = '', name = ''] = [...sql.matchAll(/=\s*'((?:[^']|'')*)'/g)].map((m) => m[1]!.replaceAll("''", "'")),
            what = mcs[1]!.toLowerCase()
          // What is in the real catalog decides whether there is a row at all.
          const real =
            what === 'keyspaces'
              ? `SELECT keyspace_name FROM system_schema.keyspaces WHERE keyspace_name = '${ks}'`
              : `SELECT ${what.slice(0, -1)}_name FROM system_schema.${what} WHERE keyspace_name = '${ks}' AND ${what.slice(0, -1)}_name = '${name}'`
          const side = dial(upstream)
          open.add(side)
          side.on('error', () => {})
          side.on('close', () => open.delete(side))
          side.on('connect', () =>
            side.write(frame(1, Buffer.alloc(2), Buffer.concat([Buffer.from([0, 1]), str('CQL_VERSION'), str('3.0.0')]), 4))
          )
          side.on(
            'data',
            frames((g) => {
              if (g.op === 3) side.write(frame(0x0f, Buffer.alloc(2), bytes(Buffer.from('\0cassandra\0cassandra')), 4))
              else if (g.op === 0x10)
                side.write(frame(7, Buffer.alloc(2), Buffer.concat([bytes(Buffer.from(real)), Buffer.from([0, 1, 0])]), 4))
              else {
                side.destroy()
                const there =
                    g.op === 8 &&
                    g.body.toString('latin1').includes(what === 'keyspaces' ? ks : name) &&
                    g.body.readInt32BE(g.body.length - 4 - Buffer.byteLength(what === 'keyspaces' ? ks : name)) ===
                      Buffer.byteLength(what === 'keyspaces' ? ks : name),
                  now = what === 'keyspaces' ? status('', ks) : status(ks, name)
                const exists = now === 'DELETING' || (there && !(what === 'keyspaces' && now))
                if (/custom_properties/i.test(sql))
                  c.write(
                    rows(
                      f.stream,
                      [['custom_properties', MAP]],
                      exists
                        ? [
                            [
                              props(
                                custom.get(`${ks}.${name}`) ?? {
                                  capacity_mode: {
                                    throughput_mode: 'PAY_PER_REQUEST',
                                    last_update_to_pay_per_request_timestamp: '1719846000000'
                                  }
                                }
                              )
                            ]
                          ]
                        : []
                    )
                  )
                else if (what === 'keyspaces') c.write(rows(f.stream, [['keyspace_name', TEXT]], exists ? [[Buffer.from(ks)]] : []))
                else c.write(rows(f.stream, [['status', TEXT]], exists ? [[Buffer.from(now ?? 'ACTIVE')]] : []))
              }
            })
          )
          return
        }
        const ddl =
          /^\s*(CREATE|DROP|ALTER)\s+(KEYSPACE|TABLE|TYPE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?("[^"]+"|\w+)(?:\.("[^"]+"|\w+))?/i.exec(sql)
        let text = sql
        if (ddl) {
          const word = ddl[1]!.toUpperCase(),
            ks = ddl[2]!.toUpperCase() === 'KEYSPACE' ? '' : plain(ddl[3]!),
            name = plain(ddl[4] ?? ddl[3]!),
            at = `${ks}.${name}`
          if (ks && status(ks, name)) {
            c.write(fault(f.stream, `The table ${at} is being updated, wait until it is ACTIVE`))
            return
          }
          const own = /\s+(WITH|AND)\s+CUSTOM_PROPERTIES\s*=\s*(\{[^{}]*(?:\{[^}]*\}[^{}]*)*\})(\s+AND\b)?/i.exec(text)
          if (own) {
            custom.set(at, { ...JSON.parse(own[2]!.replaceAll("'", '"').replace(/:\s*(\d+)/g, ': "$1"')), ...{} } as Props)
            text = text.replace(own[0], own[1]!.toUpperCase() === 'WITH' && own[3] ? ' WITH' : own[3] ? ' AND' : '')
          }
          text = text.replace(/'class'\s*:\s*'SingleRegionStrategy'/i, "'class': 'SimpleStrategy', 'replication_factor': 1")
          busy.set(at, { until: Date.now() + me.slow, status: word === 'CREATE' ? 'CREATING' : word === 'DROP' ? 'DELETING' : 'UPDATING' })
        } else
          for (const [k] of busy) {
            const [ks, name] = k.split('.') as [string, string]
            if (ks && status(ks, name) === 'CREATING' && new RegExp(`(FROM|INTO|UPDATE)\\s+"?${ks}"?\\."?${name}"?\\b`, 'i').test(sql)) {
              c.write(fault(f.stream, `unconfigured table ${name}`))
              return
            }
          }
        if (text === sql) send(f.raw)
        else {
          const b = Buffer.from(text)
          send(frame(7, f.stream, Buffer.concat([int(b.length), b, rest]), 4))
        }
      })
    )
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return Object.assign(me, {
    port: (server.address() as { port: number }).port,
    ca,
    seen,
    stop: () => {
      for (const s of open) s.destroy()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
