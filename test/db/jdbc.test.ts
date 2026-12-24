import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before } from 'node:test'
import { start } from '../host.ts'
import { type Case, relational } from './relational.ts'
// Needs Java 11 or newer: set JAVA_HOME. Fetches the pinned drivers from Maven Central on the first run.
const dir = mkdtempSync(join(tmpdir(), 'odbt-jdbc-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
before(async () => {
  const h = await start()
  for (const preset of ['h2', 'hsqldb', 'derby']) {
    const s = await h.wait(await h.m['jdbc.download']({ preset }))
    if (s.error) throw new Error(s.error)
  }
  await h.service.stop()
})
const c = (title: string, preset: string, url: string, version: RegExp, user: string, extra: Partial<Case>): Case => ({
  title,
  source: { kind: 'jdbc', user, jdbc: { preset, url } },
  password: '',
  schema: 'ODBT',
  version,
  idType: 'INTEGER',
  textType: 'VARCHAR(255)',
  explain: false,
  makeSchema: (s) => [`CREATE SCHEMA ${s}`],
  dropSchema: (s) => [`DROP SCHEMA ${s} CASCADE`],
  types: [
    ['big', 'BIGINT', '9007199254740993', '9007199254740993'],
    ['num', 'DECIMAL(31,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['f', 'DOUBLE', 0.1, 0.1],
    ['b', 'BOOLEAN', true, true],
    ['d', 'DATE', '2024-02-29', '2024-02-29'],
    ['bin', 'VARBINARY(20)', '0x00ff10', '0x00ff10']
  ],
  ...extra
})
// Each file database allows one process at a time, so these use one that several connections can share.
relational(c('H2 over JDBC', 'h2', `jdbc:h2:file:${join(dir, 'h2')};AUTO_SERVER=TRUE;DB_CLOSE_DELAY=-1`, /H2/, 'sa', {}))
