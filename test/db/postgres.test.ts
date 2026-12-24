import { PW, at } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'PostgreSQL 17',
  source: { kind: 'postgres', ...at('postgres', 5432), user: 'postgres', database: 'postgres' },
  password: PW,
  schema: 'Odd Schema',
  version: /PostgreSQL 17/,
  makeSchema: (s) => [`CREATE SCHEMA "${s}"`],
  dropSchema: (s) => [`DROP SCHEMA "${s}" CASCADE`],
  idType: 'integer',
  textType: 'text',
  slow: 'SELECT pg_sleep(30)',
  types: [
    ['big', 'bigint', '9007199254740993', '9007199254740993'],
    ['num', 'numeric(30,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['f', 'double precision', 0.1, 0.1],
    ['b', 'boolean', false, false],
    ['d', 'date', '2024-02-29', '2024-02-29'],
    ['ts', 'timestamptz', '2024-02-29 12:34:56.123456+00', '2024-02-29 12:34:56.123456+00'],
    ['j', 'jsonb', '{"a": [1, "x"]}', '{"a": [1, "x"]}'],
    ['u', 'uuid', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
    ['bin', 'bytea', '0x00ff10', '0x00ff10'],
    ['arr', 'text[]', '{a,"b c"}', '{a,"b c"}'],
    ['iv', 'interval', '1 day 02:00:00', '1 day 02:00:00']
  ]
})
