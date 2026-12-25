import { isMy, isPg } from './dialects.ts'
import { type DataSource, type DbKind, MASK } from './types.ts'

const SCHEMES: Record<string, DbKind> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  cockroachdb: 'cockroachdb',
  redshift: 'redshift',
  mysql: 'mysql',
  mysql2: 'mysql',
  mariadb: 'mariadb',
  sqlserver: 'sqlserver',
  mssql: 'sqlserver',
  oracle: 'oracle',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  file: 'sqlite',
  clickhouse: 'clickhouse',
  cassandra: 'cassandra',
  keyspaces: 'keyspaces',
  greenplum: 'greenplum',
  dynamodb: 'dynamodb',
  mongodb: 'mongodb',
  'mongodb+srv': 'mongodb',
  redis: 'redis',
  rediss: 'redis',
  couchbase: 'couchbase'
}

/** Options that are secrets by their name, or for the session token MongoDB takes within another option: kept apart from the source, and in no URL. */
export const isSecret = (option: string, value: string): boolean =>
  value === MASK ||
  /\bAWS_SESSION_TOKEN:/i.test(value) ||
  (!!value &&
    /pass|pwd|secret|token|credential|private[-_]?key|api[-_]?key|access[-_]?key(?![-_]?id)/i.test(option) &&
    !/^(true|false)$/i.test(value))

/** A DynamoDB source saved without a user name means the AWS settings of this computer. */
export const signIn = (s: DataSource): NonNullable<DataSource['aws']> =>
  s.aws ?? { auth: s.kind === 'dynamodb' && !s.user ? 'profile' : 'key' }

/** Amazon Keyspaces has one address per region, which is also part of how it is signed in to. */
export const keyspacesHost = (region: string): string => `cassandra.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`
export const keyspacesRegion = (host: string): string | undefined =>
  /(?:^|\.)cassandra(?:-fips)?\.([a-z]{2}(?:-[a-z]+)+-\d+)\.(?:vpce\.)?(?:amazonaws\.com(?:\.cn)?|api\.aws)\.?$/i
    .exec(host.split(',')[0]!.trim())?.[1]
    ?.toLowerCase()

/** Reads a connection URL (native or jdbc:) into a data source; the password comes back apart. Null when it is not one. */
export function parseUrl(input: string): { source: Partial<DataSource> & { kind: DbKind }; password?: string } | null {
  const raw = input.trim().replace(/^(["'])(.*)\1$/s, '$2')
  const jdbc = /^jdbc:/i.test(raw)
  const s = raw.replace(/^jdbc:/i, '')
  const scheme = /^([a-z][a-z0-9+]*):/i.exec(s)?.[1]?.toLowerCase()
  if (!scheme) return null
  const kind = SCHEMES[scheme.replace(/\+(?!srv).*$/, '')]
  if (!kind) return jdbc ? { source: { kind: 'jdbc', name: scheme, jdbc: { url: raw } } } : null
  if (kind === 'sqlite') {
    const file = decodeURIComponent(s.replace(/^[a-z0-9]+:(\/\/(?=\/|[^/]))?/i, '').replace(/\?.*$/, ''))
    return file ? { source: { kind, name: file.split(/[\\/]/).pop() || file, file } } : null
  }
  if (kind === 'sqlserver' && jdbc) {
    const m = /^\w+:\/\/([^;:\\/]+)(?::(\d+))?(;.*)?$/.exec(s)
    if (!m) return null
    const p = Object.fromEntries(
      (m[3] ?? '')
        .split(';')
        .filter(Boolean)
        .map((x) => {
          const e = x.indexOf('=')
          return [x.slice(0, e).toLowerCase(), x.slice(e + 1)]
        })
    )
    const database = p['databasename'] ?? p['database']
    return {
      source: {
        kind,
        name: database ?? m[1]!,
        host: m[1]!,
        port: Number(m[2] ?? 1433),
        ...(database ? { database } : {}),
        ...(p['user'] ? { user: p['user'] } : {})
      },
      ...(p['password'] ? { password: p['password'] } : {})
    }
  }
  if (kind === 'oracle' && jdbc) {
    const m = /^oracle:thin:(?:([^/@]*)\/([^@]*))?@(?:\/\/)?([^:/]+)(?::(\d+))?[:/](.+)$/i.exec(s)
    return m
      ? {
          source: { kind, name: m[5]!, host: m[3]!, port: Number(m[4] ?? 1521), database: m[5]!, ...(m[1] ? { user: m[1] } : {}) },
          ...(m[2] ? { password: m[2] } : {})
        }
      : null
  }
  let u: URL
  // URL() applies the host rules only to schemes it knows.
  try {
    u = new URL(s.replace(/^[a-z0-9+]+:/i, 'http:'))
  } catch {
    return null
  }
  if (!u.hostname) return null
  const database = decodeURIComponent(u.pathname.replace(/^\//, '')) || undefined
  const q = Object.fromEntries(u.searchParams)
  const user = decodeURIComponent(u.username) || q['user'],
    password = decodeURIComponent(u.password) || q['password']
  const mode = (q['sslmode'] ?? q['ssl-mode'] ?? q['sslMode'] ?? '').toLowerCase()
  const ssl = /^disabled?$/.test(mode)
    ? 'disable'
    : /^verify/.test(mode) || q['tlsInsecure'] === 'false'
      ? 'verify'
      : scheme === 'rediss' ||
          scheme === 'mongodb+srv' ||
          q['ssl'] === 'true' ||
          q['tls'] === 'true' ||
          /^(require|required|prefer)$/.test(mode)
        ? 'require'
        : undefined
  if (kind === 'dynamodb') {
    const { profile, ...options } = q
    return {
      source: {
        kind,
        name: `DynamoDB ${u.hostname}`,
        database: u.hostname,
        ...(user ? { user } : { aws: { auth: 'profile', ...(profile ? { profile } : {}) } }),
        ...(Object.keys(options).length ? { options } : {})
      },
      ...(password ? { password } : {})
    }
  }
  const region = keyspacesRegion(u.hostname)
  if (kind === 'keyspaces' || (kind === 'cassandra' && region)) {
    const { profile, sslmode: _, ...options } = q
    return {
      source: {
        kind: 'keyspaces',
        name: database ?? `Keyspaces ${region ?? u.hostname}`,
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port: Number(u.port || 9142),
        ssl: { mode: /^require/.test(mode) ? 'require' : 'verify' },
        aws: {
          auth: !user ? 'profile' : /^(AKIA|ASIA)[A-Z0-9]{12,}$/.test(user) ? 'key' : 'password',
          ...(profile && !user ? { profile } : {})
        },
        ...(Object.keys(options).length ? { options } : {}),
        ...(database ? { database } : {}),
        ...(user ? { user } : {})
      },
      ...(password ? { password } : {})
    }
  }
  const options = Object.fromEntries(
    Object.entries(q).filter(([k]) => !/^(user|password|ssl|tls|tlsInsecure|sslmode|ssl-mode|sslMode)$/.test(k))
  )
  if (scheme === 'mongodb+srv') options['srv'] = 'true'
  return {
    source: {
      kind,
      name: database ?? u.hostname,
      host: u.hostname.replace(/^\[|\]$/g, ''),
      ...(u.port ? { port: Number(u.port) } : {}),
      ...(database ? { database } : {}),
      ...(user ? { user } : {}),
      ...(ssl ? { ssl: { mode: ssl } } : {}),
      ...(Object.keys(options).length ? { options } : {})
    },
    ...(password ? { password } : {})
  }
}

/** The other way round: a URL that parseUrl reads back into the same source. Empty when the source has nothing to say yet. The password, options that are secrets, tunnels and certificate files have no place in it. */
export function toUrl(s: DataSource): string {
  if (s.kind === 'jdbc') return s.jdbc?.url ?? ''
  if (s.kind === 'sqlite')
    return s.file ? `sqlite:${s.file.startsWith('/') ? '//' : ''}${encodeURI(s.file).replace(/[?#]/g, encodeURIComponent)}` : ''
  const e = encodeURIComponent,
    mode = s.ssl?.mode,
    q = new Map<string, string>(),
    srv = s.kind === 'mongodb' && s.options?.['srv'] === 'true'
  for (const [k, v] of Object.entries(s.options ?? {})) if (v && !isSecret(k, v) && !(srv && k === 'srv')) q.set(k, v)
  const aws = s.kind === 'keyspaces' || s.kind === 'dynamodb' ? signIn(s) : undefined
  if (aws?.auth === 'profile' && aws.profile) q.set('profile', aws.profile)
  const who = aws?.auth === 'profile' || !s.user ? '' : `${e(s.user)}@`,
    end = () => (q.size ? `?${[...q].map(([k, v]) => `${e(k)}=${e(v)}`).join('&')}` : '')
  if (s.kind === 'dynamodb') return `dynamodb://${who}${s.database || 'us-east-1'}${end()}`
  if (!s.host) return ''
  const own = s.kind === 'keyspaces',
    known = own && !!keyspacesRegion(s.host),
    tls = { prefer: '', disable: 'DISABLED', require: 'REQUIRED', verify: 'VERIFY_CA' }
  if (own) {
    if (mode === 'require') q.set('sslmode', 'require')
  } else if (s.kind === 'mongodb') {
    if (mode === 'require' || mode === 'verify') q.set('tls', 'true')
    if (mode === 'verify') q.set('tlsInsecure', 'false')
  } else if (isMy(s.kind)) {
    if (mode && tls[mode]) q.set('ssl-mode', tls[mode])
  } else if (mode === 'verify') q.set('sslmode', isPg(s.kind) ? 'verify-full' : 'verify')
  // Said only where leaving it out would mean something else.
  else if (
    mode === 'require' ? s.kind !== 'redis' && s.kind !== 'sqlserver' : mode === 'disable' && (isPg(s.kind) || s.kind === 'sqlserver')
  )
    q.set('sslmode', mode!)
  const scheme = own
    ? known
      ? 'cassandra'
      : 'keyspaces'
    : s.kind === 'postgres'
      ? 'postgresql'
      : s.kind === 'redis' && (mode === 'require' || mode === 'verify')
        ? 'rediss'
        : srv
          ? 'mongodb+srv'
          : s.kind
  const host = s.host.includes(':') && !s.host.includes(',') && !s.host.startsWith('[') ? `[${s.host}]` : s.host
  return `${scheme}://${who}${host}${s.port && !srv ? `:${s.port}` : ''}${s.database ? `/${e(s.database)}` : q.size ? '/' : ''}${end()}`
}
