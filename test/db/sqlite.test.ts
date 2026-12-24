import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relational } from './relational.ts'
const dir = mkdtempSync(join(tmpdir(), 'odbt-sqlite-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
relational({
  title: 'SQLite',
  source: { kind: 'sqlite', file: join(dir, 'a.db'), options: { create: 'true' } },
  password: '',
  schema: 'main',
  version: /SQLite 3/,
  idType: 'INTEGER',
  textType: 'TEXT',
  types: [
    ['big', 'INTEGER', '9007199254740993', '9007199254740993'],
    ['f', 'REAL', 0.1, 0.1],
    ['bin', 'BLOB', '0x00ff10', '0x00ff10'],
    ['d', 'TEXT', '2024-02-29', '2024-02-29']
  ]
})
