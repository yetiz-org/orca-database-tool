import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type DataSource, MASK } from '../../src/shared/types.ts'
import { isSecret, parseUrl, toUrl } from '../../src/shared/url.ts'

const src = (o: Partial<DataSource> & Pick<DataSource, 'kind'>): DataSource => ({ id: 'i', name: 'n', ...o })
/** As somebody would paste it: the URLs made here never have a password. */
const typed = (s: DataSource, password: string) =>
  toUrl(s).replace(/^(\w+:\/\/)(?:([^@/]*)@)?/, (_, scheme, user = '') => `${scheme}${user}:${encodeURIComponent(password)}@`)
test('a URL reads back into the source it was made from', () => {
  const user = 'a@b:c/d',
    database = 'my db?',
    host = 'h.example.com',
    port = 1234,
    password = 'p@s:s/w#%é'
  for (const kind of [
    'postgres',
    'cockroachdb',
    'redshift',
    'greenplum',
    'mysql',
    'mariadb',
    'sqlserver',
    'oracle',
    'clickhouse',
    'cassandra',
    'mongodb',
    'redis',
    'couchbase'
  ] as const)
    for (const mode of [undefined, 'require', 'verify'] as const) {
      const s = src({ kind, user, database, host, port, ...(mode ? { ssl: { mode } } : {}), options: { x: 'a&b=c', secretToken: MASK } }),
        url = typed(s, password),
        back = parseUrl(url)!
      assert.ok(back, url)
      const { name: _, ...r } = back.source
      const said = !mode || (kind === 'sqlserver' && mode === 'require') ? {} : { ssl: { mode } }
      assert.deepEqual([r, back.password], [{ kind, user, database, host, port, ...said, options: { x: 'a&b=c' } }, password], url)
      assert.ok(!url.includes('••'))
      assert.equal(parseUrl(toUrl(s))!.password, undefined)
    }
  for (const kind of ['postgres', 'mysql', 'sqlserver'] as const)
    assert.deepEqual(parseUrl(toUrl(src({ kind, host, ssl: { mode: 'disable' } })))!.source.ssl, { mode: 'disable' })
})
test('no URL has a secret option, saved or only just typed', () => {
  const s = src({
    kind: 'keyspaces',
    host: 'cassandra.eu-west-1.amazonaws.com',
    port: 9142,
    user: 'AKIAIOSFODNN7EXAMPLE',
    aws: { auth: 'key' },
    options: { sessionToken: 'NEW', sslpassword: 'x', api_key: 'y', consistency: 'one', useTokens: 'true' }
  })
  assert.deepEqual(parseUrl(toUrl(s))!.source.options, { consistency: 'one', useTokens: 'true' })
  for (const [k, v, secret] of [
    ['authMechanismProperties', 'AWS_SESSION_TOKEN:abc', true],
    ['authMechanismProperties', 'SERVICE_NAME:mongodb', false],
    ['authMechanismProperties', MASK, true],
    ['access_key', 'abc', true],
    ['accessKeyId', 'abc', false],
    ['authMechanismProperties', 'ENVIRONMENT:azure,TOKEN_RESOURCE:api://app', false],
    ['access-key', 'abc', true],
    ['options', '-c search_path=compass -c password_encryption=md5', false],
    ['endpoint', 'https://token-store.example.com:8443', false],
    ['connectString', 'passport-db:1521/X', false],
    ['query_context', 'tokens:main.x', false]
  ] as const)
    assert.equal(isSecret(k, v), secret, `${k}=${v}`)
  assert.equal(parseUrl("postgres://h/d?x=it's'")!.source.options!['x'], "it's'")
  assert.equal(parseUrl(`'postgres://h/d'`)!.source.database, 'd')
  assert.equal(
    parseUrl(toUrl(src({ kind: 'keyspaces', host: '::1', port: 9142, user: 'a', aws: { auth: 'password' } })))!.source.host,
    '::1'
  )
})
test('URLs other tools know, and the odd ones', () => {
  assert.equal(
    toUrl(src({ kind: 'postgres', host: 'db', port: 5432, user: 'me', database: 'app', ssl: { mode: 'prefer' } })),
    'postgresql://me@db:5432/app'
  )
  assert.equal(
    toUrl(src({ kind: 'mysql', host: 'db', port: 3306, database: 'app', ssl: { mode: 'require' } })),
    'mysql://db:3306/app?ssl-mode=REQUIRED'
  )
  assert.equal(toUrl(src({ kind: 'redis', host: 'r', port: 6380, database: '2', ssl: { mode: 'require' } })), 'rediss://r:6380/2')
  assert.equal(toUrl(src({ kind: 'postgres', host: '::1', port: 5432 })), 'postgresql://[::1]:5432')
  assert.equal(
    toUrl(src({ kind: 'mongodb', host: 'c.example.net', port: 27017, user: 'u', database: 'd', options: { srv: 'true' } })),
    'mongodb+srv://u@c.example.net/d'
  )
  assert.equal(toUrl(src({ kind: 'jdbc', jdbc: { url: 'jdbc:h2:mem:x' } })), 'jdbc:h2:mem:x')
  assert.equal(toUrl(src({ kind: 'postgres' })), '')
  assert.equal(toUrl(src({ kind: 'sqlite' })), '')
  for (const file of ['/data/a b.db', '~/x/ü#1?.db', 'rel.db', '/100%.db'])
    assert.equal(parseUrl(toUrl(src({ kind: 'sqlite', file })))!.source.file, file)
  const back = (o: Partial<DataSource> & Pick<DataSource, 'kind'>) => {
    const { name: _, ...r } = parseUrl(toUrl(src(o)))!.source
    return r
  }
  const ks = {
    kind: 'keyspaces' as const,
    host: 'cassandra.eu-west-1.amazonaws.com',
    port: 9142,
    database: 'k',
    ssl: { mode: 'verify' as const }
  }
  for (const o of [
    { ...ks, user: 'AKIAIOSFODNN7EXAMPLE', aws: { auth: 'key' as const } },
    { ...ks, user: 'bob-at-1', aws: { auth: 'password' as const } },
    { ...ks, aws: { auth: 'profile' as const, profile: 'dev' } },
    { ...ks, host: 'db.internal', user: 'bob-at-1', aws: { auth: 'password' as const }, options: { region: 'eu-west-1' } },
    { kind: 'dynamodb' as const, user: 'AKIAIOSFODNN7EXAMPLE', database: 'us-west-2', options: { endpoint: 'http://localhost:8000' } }
  ] as (Partial<DataSource> & Pick<DataSource, 'kind'>)[])
    assert.deepEqual(back(o), o)
})
