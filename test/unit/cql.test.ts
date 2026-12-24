import assert from 'node:assert/strict'
import { test } from 'node:test'
import { grant } from '../../src/shared/admin.ts'
import { literal } from '../../src/shared/dialects.ts'
import { splitStatements } from '../../src/shared/split.ts'
import { cql } from '../../src/worker/drivers/cassandra.ts'
import { createTable, dropObject } from '../../src/shared/sqlgen.ts'
import { keyspacesHost, keyspacesRegion, parseUrl } from '../../src/shared/url.ts'
import { changed, sign } from '../../src/worker/drivers/keyspaces.ts'

test('the AWS signature is the one of the official AWS plugin', () => {
  // Values from the tests of aws-sigv4-auth-cassandra-nodejs-driver-plugin.
  const k = { accessKeyId: 'UserID-1', secretAccessKey: 'UserSecretKey-1' },
    nonce = '91703fdc2ef562e19fbdab0f58e42fe5',
    at = new Date(1591742511000),
    made = 'signature=7f3691c18a81b8ce7457699effbfae5b09b4e0714ab38c1292dbdf082c9ddd87,access_key=UserID-1,amzdate=2020-06-09T22:41:51.000Z'
  assert.equal(sign(nonce, 'us-west-2', k, at), made)
  assert.equal(sign(nonce, 'us-west-2', { ...k, sessionToken: 'sess-token-1' }, at), `${made},session_token=sess-token-1`)
})
test('regions and addresses of Amazon Keyspaces', () => {
  for (const [host, region] of [
    ['cassandra.us-east-1.amazonaws.com', 'us-east-1'],
    ['cassandra-fips.us-gov-west-1.amazonaws.com', 'us-gov-west-1'],
    ['cassandra.ap-south-2.api.aws', 'ap-south-2'],
    ['cassandra.cn-north-1.amazonaws.com.cn', 'cn-north-1'],
    ['vpce-0a1b-xyz.cassandra.eu-west-1.vpce.amazonaws.com', 'eu-west-1'],
    ['cassandra.example.com', undefined],
    ['cassandra.us-east-1.amazonaws.com.evil.example', undefined]
  ] as const)
    assert.equal(keyspacesRegion(host), region, host)
  assert.equal(keyspacesRegion(keyspacesHost('cn-northwest-1')), 'cn-northwest-1')
  const p = parseUrl('cassandra://bob-at-1111:p%2Fw@cassandra.eu-west-1.amazonaws.com:9142/shop')!
  assert.deepEqual(
    [p.password, p.source.kind, p.source.port, p.source.database, p.source.ssl, p.source.aws, p.source.user],
    ['p/w', 'keyspaces', 9142, 'shop', { mode: 'verify' }, { auth: 'password' }, 'bob-at-1111']
  )
  assert.deepEqual(parseUrl('jdbc:cassandra://cassandra.us-east-1.amazonaws.com/shop')!.source.aws, { auth: 'profile' })
  assert.equal(parseUrl('cassandra://db1.example.com/shop')!.source.kind, 'cassandra')
})
test('statements that Keyspaces finishes later', () => {
  assert.deepEqual(changed('-- x\nCREATE TABLE IF NOT EXISTS "My ""K"."T" (a int)'), {
    word: 'TABLE',
    gone: false,
    keyspace: 'My "K',
    name: 'T'
  })
  assert.deepEqual(changed('drop keyspace if exists Shop;'), { word: 'KEYSPACE', gone: true, name: 'shop' })
  assert.deepEqual(changed('ALTER TABLE orders ADD x int'), { word: 'TABLE', gone: false, name: 'orders' })
  for (const s of ["INSERT INTO t (a) VALUES ('CREATE TABLE x')", 'SELECT * FROM t', 'CREATE INDEX i ON t (a)'])
    assert.equal(changed(s), undefined)
})
test('CQL text', () => {
  assert.equal(cql({ 'a"b': 1, ok: 'x', New: null }), '{"a""b": 1, ok: \'x\', "New": null}')
  assert.equal(cql(NaN), 'NaN')
  assert.equal(literal('cassandra', '-Infinity', 'double', 'number'), '-Infinity')
  assert.equal(
    splitStatements('BEGIN BATCH INSERT INTO t (a) VALUES (1); APPLY /* it; */ -- x\n BATCH; SELECT 1; SELECT 2', 'cassandra').length,
    3
  )
  const l = (v: string, type: string) => literal('cassandra', v, type)
  assert.deepEqual(
    [
      l("{a: 'x'}", 'person'),
      l('x', 'person'),
      l("{'a'}", 'text'),
      l('[1, 2]', 'vector<float, 2>'),
      l('1h', 'duration'),
      l("it's", 'inet'),
      l('{1}', 'frozen<set<int>> static')
    ],
    ["{a: 'x'}", "'x'", "'{''a''}'", '[1, 2]', '1h', "'it''s'", '{1}']
  )
  assert.equal(
    dropObject('cassandra', { schema: 'k', name: 'f', kind: 'function', detail: 'int, text' }),
    'DROP FUNCTION "k"."f"(int, text)'
  )
  assert.equal(dropObject('cassandra', { schema: 'k', name: 'f', kind: 'aggregate', detail: 'int' }), 'DROP AGGREGATE "k"."f"(int)')
  assert.equal(dropObject('cassandra', { schema: 'k', name: 'g', kind: 'trigger', detail: 't' }), 'DROP TRIGGER "g" ON "k"."t"')
  assert.deepEqual(grant('cassandra', true, ['SELECT', 'CREATE'], { schema: 'k', table: 't' }, { name: 'r' }), [
    'GRANT SELECT ON TABLE "k"."t" TO "r"'
  ])
  assert.deepEqual(
    createTable('cassandra', {
      schema: 'k',
      name: 't',
      kind: 'table',
      comment: "it's",
      columns: [
        { name: 'a', type: 'int', nullable: false },
        { name: 'b', type: 'int', nullable: false },
        { name: 'c', type: 'int', nullable: false }
      ],
      primaryKey: { columns: ['a', 'b', 'c'] },
      partition: 2,
      clustering: '"c" DESC',
      indexes: [],
      foreignKeys: []
    }),
    [
      'CREATE TABLE "k"."t" (\n  "a" int,\n  "b" int,\n  "c" int,\n  PRIMARY KEY (("a", "b"), "c")\n) WITH CLUSTERING ORDER BY ("c" DESC)\n  AND comment = \'it\'\'s\''
    ]
  )
})
