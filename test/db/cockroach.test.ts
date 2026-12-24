import { at } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'CockroachDB 24.3',
  source: { kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root', database: 'defaultdb' },
  password: '',
  schema: 'odbt',
  version: /CockroachDB/,
  makeSchema: (s) => [`CREATE SCHEMA "${s}"`],
  dropSchema: (s) => [`DROP SCHEMA "${s}" CASCADE`],
  idType: 'bigint',
  textType: 'text',
  slow: 'SELECT pg_sleep(30)',
  types: [
    ['big', 'bigint', '9007199254740993', '9007199254740993'],
    ['num', 'numeric(30,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['b', 'boolean', true, true],
    ['j', 'jsonb', '{"a": 1}', '{"a": 1}'],
    ['bin', 'bytea', '0x00ff10', '0x00ff10']
  ]
})
