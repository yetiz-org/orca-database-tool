import { PW, at } from './env.ts'
import { relational, type Case } from './relational.ts'
const my = (title: string, kind: 'mysql' | 'mariadb', version: RegExp): Case => ({
  title,
  source: { kind, ...at(kind, 3306), user: 'root', ssl: { mode: 'prefer' } },
  password: PW,
  schema: 'odbt_test',
  version,
  makeSchema: (s) => [`CREATE DATABASE \`${s}\``],
  dropSchema: (s) => [`DROP DATABASE \`${s}\``],
  idType: 'int',
  textType: 'varchar(255)',
  slow: 'SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c',
  types: [
    ['big', 'bigint', '9007199254740993', '9007199254740993'],
    ['num', 'decimal(40,10)', '12345678901234567890.0123456789', '12345678901234567890.0123456789'],
    ['f', 'double', 0.1, 0.1],
    ['d', 'date', '2024-02-29', '2024-02-29'],
    ['ts', 'datetime(6)', '2024-02-29 12:34:56.123456', '2024-02-29 12:34:56.123456'],
    ['bin', 'varbinary(20)', '0x00ff10', '0x00ff10'],
    ['bits', 'bit(1)', true, true],
    ['e', "enum('a','b')", 'b', 'b'],
    ['blobby', 'blob', '0xc3', '0xc3'],
    ['j', 'json', '{"a": 1}', '{"a": 1}']
  ]
})
relational(my('MySQL 8.4', 'mysql', /^8\.4/))
relational(my('MariaDB 10.11', 'mariadb', /MariaDB/))
