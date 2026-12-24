import { PW, at } from './env.ts'
import { relational } from './relational.ts'
relational({
  title: 'Oracle 23',
  source: { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
  password: PW,
  schema: 'ODBT',
  version: /Oracle 23/,
  makeSchema: (s) => [`CREATE USER ${s} IDENTIFIED BY x QUOTA UNLIMITED ON USERS`],
  dropSchema: (s) => [`DROP USER ${s} CASCADE`],
  idType: 'NUMBER(10)',
  textType: 'VARCHAR2(255)',
  slow: 'SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c',
  types: [
    ['big', 'NUMBER(20)', '9007199254740993', '9007199254740993'],
    ['num', 'NUMBER(38,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['d', 'DATE', '2024-02-29 12:34:56', '2024-02-29 12:34:56'],
    ['ts', 'TIMESTAMP(6)', '2024-02-29 12:34:56.123', '2024-02-29 12:34:56.123'],
    ['bin', 'RAW(20)', '0x00ff10', '0x00ff10'],
    ['c', 'CLOB', 'long text', 'long text']
  ]
})
