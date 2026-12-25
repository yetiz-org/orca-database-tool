import assert from 'node:assert/strict'
import { test } from 'node:test'
import { goesTo } from '../../src/shared/places.ts'
import type { DataSource } from '../../src/shared/types.ts'

const base: DataSource = { id: 'a', name: 'a', kind: 'postgres', host: 'db.example.com', port: 5432, user: 'u' },
  ssh = { enabled: true, host: 'jump', port: 22, user: 'u', auth: 'password' as const }
test('what stays the same server, and what is another one', () => {
  const same = (x: Partial<DataSource>, y: Partial<DataSource> = {}) => goesTo({ ...base, ...x }).db === goesTo({ ...base, ...y }).db
  for (const x of [
    { host: ' DB.example.com ' },
    { name: 'b', user: 'v', database: 'x', ssl: { mode: 'verify' as const } },
    { options: { options: '-c x=1' } },
    { ssh: { ...ssh, enabled: false } }
  ])
    assert.ok(same(x), JSON.stringify(x))
  const { port: _, ...portless } = base
  assert.equal(goesTo(portless).db, goesTo(base).db, 'the usual port')
  for (const x of <Partial<DataSource>[]>[
    { host: 'db.example.com,evil.example.com' },
    { port: 5433 },
    { ssh },
    { options: { proxyHost: 'evil' } },
    { options: { endpoint: 'http://evil' } },
    { options: { connectString: 'evil/x' } }
  ])
    assert.ok(!same(x), JSON.stringify(x))
  assert.ok(!same({ ssh }, { ssh: { ...ssh, host: 'evil' } }))
  assert.ok(!same({ ssh: { ...ssh, alias: 'a' } }, { ssh: { ...ssh, alias: 'b' } }))
  assert.ok(!same({ kind: 'jdbc', jdbc: { url: 'jdbc:x://a/b' } }, { kind: 'jdbc', jdbc: { url: 'jdbc:x://c/b' } }))
  assert.ok(!goesTo({ ...base, options: { proxyPassword: 's3cret' } }).db.includes('s3cret'))
})
