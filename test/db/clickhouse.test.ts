import { PW, at } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'ClickHouse 24.8',
  source: { kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' },
  password: PW,
  schema: 'odbt',
  version: /ClickHouse 24\.8/,
  transactional: false,
  editable: false,
  makeSchema: (s) => [`CREATE DATABASE \`${s}\``],
  dropSchema: (s) => [`DROP DATABASE IF EXISTS \`${s}\` SYNC`],
  idType: 'Int32',
  textType: 'String',
  slow: 'SELECT count() FROM numbers(1000000000000) WHERE sipHash64(number) = 1',
  types: [
    ['big', 'Nullable(UInt64)', '18446744073709551615', '18446744073709551615'],
    ['num', 'Nullable(Decimal(38,10))', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['b', 'Nullable(Bool)', true, true],
    ['ts', "Nullable(DateTime64(3, 'UTC'))", '2024-02-29 12:34:56.123', '2024-02-29 12:34:56.123']
  ]
})
