import type { Cell, DataSource, DbKind, ValueKind, Written } from './types.ts'

interface Dialect {
  kind: DbKind
  label: string
  port?: number
  /** What the `database` field means; absent when the kind has none. */
  databaseLabel?: 'database' | 'service' | 'keyspace' | 'index' | 'region' | 'bucket'
  /** Several databases, each needing its own connection. */
  catalogs?: boolean
  schemas: boolean
  defaultSchema?: string
  systemSchemas?: RegExp
  sql: boolean
  transactions: boolean
  explain?: 'plan' | 'plan+analyze'
  /** Structure changes with generated DDL. */
  editStructure: boolean
  foreignKeys: boolean
  types: string[]
  /** CodeMirror dialect. */
  highlight: 'PostgreSQL' | 'MySQL' | 'MariaSQL' | 'MSSQL' | 'SQLite' | 'Cassandra' | 'PLSQL' | 'StandardSQL' | 'none'
  formatter?: string
  quote: [string, string]
}

const PG_TYPES = [
  'integer',
  'bigint',
  'smallint',
  'serial',
  'bigserial',
  'numeric(10,2)',
  'real',
  'double precision',
  'text',
  'varchar(255)',
  'char(1)',
  'boolean',
  'date',
  'time',
  'timestamp',
  'timestamptz',
  'interval',
  'uuid',
  'json',
  'jsonb',
  'bytea',
  'inet',
  'text[]'
]
const MY_TYPES = [
  'int',
  'bigint',
  'smallint',
  'tinyint',
  'tinyint(1)',
  'decimal(10,2)',
  'float',
  'double',
  'varchar(255)',
  'char(1)',
  'text',
  'mediumtext',
  'longtext',
  'date',
  'time',
  'datetime',
  'timestamp',
  'json',
  'blob',
  'binary(16)',
  "enum('a','b')"
]
const CQL_TYPES = [
  'text',
  'int',
  'bigint',
  'uuid',
  'timeuuid',
  'timestamp',
  'date',
  'time',
  'boolean',
  'decimal',
  'double',
  'float',
  'blob',
  'inet',
  'varint',
  'list<text>',
  'set<text>',
  'map<text, text>'
]
const base = { schemas: true, sql: true, transactions: true, editStructure: true, foreignKeys: true, quote: ['"', '"'] as [string, string] }
const pg = {
  ...base,
  catalogs: true,
  databaseLabel: 'database' as const,
  defaultSchema: 'public',
  systemSchemas: /^(pg_.*|information_schema|crdb_internal|gp_toolkit)$/,
  explain: 'plan+analyze' as const,
  types: PG_TYPES,
  highlight: 'PostgreSQL' as const,
  formatter: 'postgresql'
}
const my = {
  ...base,
  databaseLabel: 'database' as const,
  systemSchemas: /^(mysql|sys|performance_schema|information_schema)$/,
  types: MY_TYPES,
  quote: ['`', '`'] as [string, string]
}
const jdbc = {
  ...base,
  kind: 'jdbc' as const,
  label: 'JDBC',
  highlight: 'StandardSQL' as const,
  formatter: 'sql',
  types: ['INTEGER', 'BIGINT', 'VARCHAR(255)', 'DECIMAL(10,2)', 'DOUBLE', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'CLOB', 'BLOB']
}

export const DIALECTS: Record<DbKind, Dialect> = {
  postgres: { ...pg, kind: 'postgres', label: 'PostgreSQL', port: 5432 },
  cockroachdb: { ...pg, kind: 'cockroachdb', label: 'CockroachDB', port: 26257, explain: 'plan' },
  redshift: { ...pg, kind: 'redshift', label: 'Amazon Redshift', port: 5439, explain: 'plan', formatter: 'redshift' },
  greenplum: { ...pg, kind: 'greenplum', label: 'Greenplum', port: 5432 },
  mysql: { ...my, kind: 'mysql', label: 'MySQL', port: 3306, explain: 'plan+analyze', highlight: 'MySQL', formatter: 'mysql' },
  mariadb: { ...my, kind: 'mariadb', label: 'MariaDB', port: 3306, explain: 'plan', highlight: 'MariaSQL', formatter: 'mariadb' },
  sqlserver: {
    ...base,
    kind: 'sqlserver',
    label: 'Microsoft SQL Server',
    port: 1433,
    databaseLabel: 'database',
    catalogs: true,
    defaultSchema: 'dbo',
    systemSchemas: /^(sys|INFORMATION_SCHEMA|guest|db_.*)$/i,
    explain: 'plan',
    highlight: 'MSSQL',
    formatter: 'transactsql',
    quote: ['[', ']'],
    types: [
      'int',
      'bigint',
      'smallint',
      'tinyint',
      'bit',
      'decimal(10,2)',
      'money',
      'float',
      'real',
      'nvarchar(255)',
      'nvarchar(max)',
      'varchar(255)',
      'nchar(1)',
      'date',
      'time',
      'datetime2',
      'datetimeoffset',
      'uniqueidentifier',
      'varbinary(max)',
      'xml'
    ]
  },
  oracle: {
    ...base,
    kind: 'oracle',
    label: 'Oracle Database',
    port: 1521,
    databaseLabel: 'service',
    explain: 'plan',
    highlight: 'PLSQL',
    formatter: 'plsql',
    systemSchemas:
      /^(SYS|SYSTEM|XDB|CTXSYS|MDSYS|OUTLN|DBSNMP|APPQOSSYS|AUDSYS|DBSFWUSER|DVSYS|DVF|GSM.*|LBACSYS|OJVMSYS|OLAPSYS|ORDDATA|ORDSYS|ORDPLUGINS|SI_INFORMTN_SCHEMA|WMSYS|ANONYMOUS|REMOTE_SCHEDULER_AGENT|SYS\$UMF|SYSBACKUP|SYSDG|SYSKM|SYSRAC|XS\$NULL|DGPDB_INT|DIP|GGSYS|ORACLE_OCM|VECSYS|BAASSYS|PDBADMIN|C##.*|OPS\$ORACLE)$/,
    types: [
      'NUMBER',
      'NUMBER(10)',
      'NUMBER(10,2)',
      'VARCHAR2(255)',
      'NVARCHAR2(255)',
      'CHAR(1)',
      'CLOB',
      'BLOB',
      'DATE',
      'TIMESTAMP',
      'TIMESTAMP WITH TIME ZONE',
      'RAW(16)',
      'BINARY_DOUBLE'
    ]
  },
  sqlite: {
    ...base,
    kind: 'sqlite',
    label: 'SQLite',
    explain: 'plan',
    defaultSchema: 'main',
    highlight: 'SQLite',
    formatter: 'sqlite',
    types: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB']
  },
  clickhouse: {
    ...base,
    kind: 'clickhouse',
    label: 'ClickHouse',
    port: 8123,
    databaseLabel: 'database',
    systemSchemas: /^(system|information_schema|INFORMATION_SCHEMA)$/,
    transactions: false,
    foreignKeys: false,
    explain: 'plan',
    highlight: 'StandardSQL',
    formatter: 'clickhouse',
    quote: ['`', '`'],
    types: [
      'Int32',
      'Int64',
      'UInt32',
      'UInt64',
      'Float64',
      'Decimal(10,2)',
      'String',
      'LowCardinality(String)',
      'FixedString(16)',
      'Date',
      'DateTime',
      'DateTime64(3)',
      'UUID',
      'Bool',
      'Array(String)',
      'Nullable(String)'
    ]
  },
  cassandra: {
    ...base,
    kind: 'cassandra',
    label: 'Apache Cassandra',
    port: 9042,
    databaseLabel: 'keyspace',
    systemSchemas: /^system(_.*)?$/,
    transactions: false,
    foreignKeys: false,
    highlight: 'Cassandra',
    types: CQL_TYPES
  },
  keyspaces: {
    ...base,
    kind: 'keyspaces',
    label: 'Amazon Keyspaces',
    port: 9142,
    databaseLabel: 'keyspace',
    systemSchemas: /^system(_.*)?$/,
    transactions: false,
    foreignKeys: false,
    highlight: 'Cassandra',
    types: CQL_TYPES
  },
  mongodb: {
    ...base,
    kind: 'mongodb',
    label: 'MongoDB',
    port: 27017,
    databaseLabel: 'database',
    sql: false,
    transactions: false,
    foreignKeys: false,
    editStructure: false,
    explain: 'plan',
    highlight: 'none',
    types: [],
    systemSchemas: /^(admin|config|local)$/
  },
  redis: {
    ...base,
    kind: 'redis',
    label: 'Redis',
    port: 6379,
    databaseLabel: 'index',
    sql: false,
    transactions: false,
    foreignKeys: false,
    editStructure: false,
    highlight: 'none',
    types: []
  },
  dynamodb: {
    ...base,
    kind: 'dynamodb',
    label: 'Amazon DynamoDB',
    databaseLabel: 'region',
    schemas: false,
    transactions: false,
    foreignKeys: false,
    editStructure: false,
    highlight: 'StandardSQL',
    types: []
  },
  couchbase: {
    ...base,
    kind: 'couchbase',
    label: 'Couchbase',
    port: 8093,
    databaseLabel: 'bucket',
    transactions: false,
    foreignKeys: false,
    editStructure: false,
    explain: 'plan',
    highlight: 'StandardSQL',
    formatter: 'n1ql',
    types: [],
    quote: ['`', '`']
  },
  jdbc,
  jdbcticks: { ...jdbc, kind: 'jdbcticks', quote: ['`', '`'] },
  jdbcms: { ...jdbc, kind: 'jdbcms', highlight: 'MSSQL', formatter: 'transactsql' },
  jdbcpg: { ...jdbc, kind: 'jdbcpg', highlight: 'PostgreSQL', formatter: 'postgresql' },
  jdbcora: { ...jdbc, kind: 'jdbcora', highlight: 'PLSQL', formatter: 'plsql' }
}

export const isPg = (k: DbKind) => k === 'postgres' || k === 'cockroachdb' || k === 'redshift' || k === 'greenplum'
export const isMy = (k: DbKind) => k === 'mysql' || k === 'mariadb'
/** Databases the plugin knows only by their JDBC driver. */
export const isJdbc = (k: DbKind) => k.startsWith('jdbc')
/** The built-in kind that writes values, types and structure as this one does. How its rows and tables are read is up to the JDBC driver. */
export const written = (k: DbKind): DbKind =>
  (({ jdbcms: 'sqlserver', jdbcpg: 'postgres', jdbcora: 'oracle' }) as Partial<Record<DbKind, DbKind>>)[k] ?? k
/** What is behind a JDBC URL, where the plugin knows how to speak with it: how names and texts are written is not in the driver. */
export function spoken(s: DataSource): DataSource {
  if (s.kind !== 'jdbc') return s
  const x =
      /^jdbc:(?:(?:aws-wrapper|p6spy|tracing|otel|log4jdbc|datadirect|weblogic|microsoft):)*([a-z0-9]+)/i
        .exec(s.jdbc?.url ?? '')?.[1]
        ?.toLowerCase() ?? '',
    kind =
      x === 'mariadb'
        ? x
        : /^(mysql|singlestore)$/.test(x)
          ? 'mysql'
          : /^(hive2|spark|databricks|impala|bigquery)$/.test(x)
            ? 'jdbcticks'
            : /^(sqlserver|jtds|sybase)$/.test(x)
              ? 'jdbcms'
              : /^(postgresql|pgsql|edb|opengauss)$/.test(x)
                ? 'jdbcpg'
                : x === 'oracle'
                  ? 'jdbcora'
                  : s.kind
  return kind === s.kind ? s : { ...s, kind, over: 'jdbc' }
}
/** As it is kept and edited. */
export function stored({ over, ...s }: DataSource): DataSource {
  return over ? { ...s, kind: over } : s
}
/** Those that can be reached over SSH hosts of their own: not a file, nor a web service of AWS. */
export const byNetwork = (k: DbKind) => k !== 'sqlite' && k !== 'dynamodb'
/** Whether they are used from the machine a workspace is on. */
export const fromThere = (k: DbKind) => k !== 'dynamodb'
export const isCql = (k: DbKind) => k === 'cassandra' || k === 'keyspaces'
const CQL_NATIVE =
  /^(ascii|bigint|blob|boolean|counter|date|decimal|double|float|inet|int|smallint|text|time|timestamp|tinyint|varchar|varint)\b/i

/** Always quoted: generated SQL must never depend on a name being harmless. */
export function quoteId(kind: DbKind, name: string): string {
  const [open, close] = DIALECTS[kind].quote
  if (name.includes('\0')) throw new Error('Identifier contains a NUL character')
  if (written(kind) === 'oracle' && name.includes('"')) throw new Error('Oracle names cannot contain "')
  // Couchbase and ClickHouse read backslashes inside backticks.
  const safe = kind === 'clickhouse' ? name.replaceAll('\\', '\\\\') : name
  return open + safe.replaceAll(close, close + close) + close
}
export function qualify(kind: DbKind, ref: { catalog?: string; schema?: string; name: string }, quote = quoteId): string {
  const parts = kind === 'couchbase' ? [ref.catalog, ref.schema, ref.name] : kind === 'dynamodb' ? [ref.name] : [ref.schema, ref.name]
  return parts
    .filter((p): p is string => !!p)
    .map((p) => quote(kind, p))
    .join('.')
}
const PLAIN = /^[a-z_][a-z0-9_]*$/
/** For text a person reads and edits: quotes only where the name needs it. */
export function prettyId(kind: DbKind, name: string): string {
  const plain =
    kind === 'oracle'
      ? /^[A-Z][A-Z0-9_$#]*$/
      : isJdbc(kind)
        ? /^[A-Z_][A-Z0-9_]*$/
        : isPg(kind) || isCql(kind)
          ? PLAIN
          : /^[A-Za-z_][A-Za-z0-9_]*$/
  return plain.test(name) && !RESERVED.has(name.toUpperCase()) ? name : quoteId(kind, name)
}
export const prettyRef = (kind: DbKind, ref: { catalog?: string; schema?: string; name: string }): string => qualify(kind, ref, prettyId)
const RESERVED = new Set(
  'ALL ALTER ANALYZE AND ANY AS ASC BETWEEN BY CASE CHECK COLUMN CONSTRAINT CREATE CROSS CURRENT DATE DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FETCH FOR FOREIGN FROM FULL GRANT GROUP HAVING IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LEVEL LIKE LIMIT MODE NATURAL NOT NULL NUMBER OF OFFSET ON OPTION OR ORDER OUTER PRIMARY PROCEDURE RANGE RANK READ REFERENCES RIGHT ROW ROWS SELECT SESSION SET SIZE START TABLE THEN TO TRIGGER TRUE UID UNION UNIQUE UPDATE USER USING VALUE VALUES VIEW WHEN WHERE WINDOW WITH'.split(
    ' '
  )
)

/** A value written into SQL text, for previews, exports and databases without parameters. */
/** Binary data as text. A repeated group in the pattern would run out of stack at a few megabytes. */
export const isHex = (s: string): boolean => s.length % 2 === 0 && /^0x[0-9a-f]*$/i.test(s)

/** What the text of a DynamoDB cell stands for, where that is not the text itself. In a column of several types everything that reads as JSON is what it reads as; text that does so by chance is marked. */
export function dynamoJson(value: string, type: string): unknown {
  const mixed = type.includes(' | ')
  if (!mixed && !/^(boolean|list|map|.* set)$/.test(type)) return undefined
  try {
    const j: unknown = JSON.parse(value)
    // With the digits that were written.
    if (typeof j === 'number') return { $number: value.trim() }
    return !mixed && / set$/.test(type) && Array.isArray(j) ? { $set: j } : j
  } catch (e) {
    if (mixed) return value
    throw e
  }
}
function partiql(v: any): string {
  if (typeof v === 'string') return text('dynamodb', v)
  if (Array.isArray(v)) return `[${v.map(partiql).join(', ')}]`
  if (v === null || typeof v !== 'object') return String(v)
  if (v.$string) return text('dynamodb', v.$string)
  if (v.$number) return v.$number
  if (v.$binary) return literal('dynamodb', v.$binary, 'binary', 'binary')
  if (Array.isArray(v.$set)) return `<<${v.$set.map(partiql).join(', ')}>>`
  return `{${Object.entries(v)
    .map(([k, x]) => `${text('dynamodb', k)}: ${partiql(x)}`)
    .join(', ')}}`
}

export function literal(kind: DbKind, value: Cell | Written, type?: string, valueKind?: ValueKind): string {
  kind = written(kind)
  if (value === null) return 'NULL'
  if (typeof value === 'object') return value.sql
  if (typeof value === 'boolean')
    return kind === 'sqlserver' || kind === 'oracle' || kind === 'sqlite' ? (value ? '1' : '0') : value ? 'TRUE' : 'FALSE'
  // A plain number is a NUMBER to Oracle, which ends at 1e126.
  if (kind === 'oracle' && /^BINARY_(DOUBLE|FLOAT)/i.test(type ?? '')) {
    const s = String(value)
    return /^-?Infinity$/i.test(s)
      ? `${s.startsWith('-') ? '-' : ''}BINARY_DOUBLE_INFINITY`
      : /^NaN$/i.test(s)
        ? 'BINARY_DOUBLE_NAN'
        : /^[+-]?[\d.]+(e[+-]?\d+)?$/i.test(s)
          ? `${s}d`
          : text(kind, s)
  }
  if (kind === 'oracle' && typeof value === 'string' && /^INTERVAL/i.test(type ?? ''))
    return `${/YEAR/i.test(type!) ? 'TO_YMINTERVAL' : 'TO_DSINTERVAL'}(${text(kind, value)})`
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : text(kind, String(value))
  if (kind === 'dynamodb') {
    const j = dynamoJson(value, type ?? '')
    if (j !== undefined) return partiql(j)
  }
  if (isCql(kind) && /^(float|double)\b/i.test(type ?? '') && /^(NaN|-?Infinity)$/.test(value)) return value
  // Any SQLite column can hold text: 007 without quotes would become 7. Its numbers arrive as numbers, except long ones.
  if (kind === 'sqlite' && (valueKind === 'number' || !type)) return /^-?[1-9]\d{15,18}$/.test(value) ? value : text(kind, value)
  if (valueKind === 'number' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) return value
  // A quoted number is a string of digits to a MySQL bit column.
  if (isMy(kind) && /^bit\b/i.test(type ?? '') && /^\d+$/.test(value)) return value
  if (valueKind === 'bool' && /^(true|false)$/i.test(value)) return literal(kind, value.toLowerCase() === 'true')
  if (valueKind === 'binary' && isHex(value)) {
    const hex = value.slice(2)
    if (isPg(kind)) return `'\\x${hex}'`
    if (isMy(kind) || kind === 'sqlserver' || isCql(kind)) return hex ? `0x${hex}` : !isMy(kind) ? '0x' : "''"
    if (kind === 'oracle') return `HEXTORAW('${hex}')`
    if (kind === 'clickhouse') return `unhex('${hex}')`
    return `X'${hex}'`
  }
  if (kind === 'oracle' && valueKind === 'date') {
    if (/^\d{4}-\d\d-\d\d( \d\d:\d\d:\d\d)?$/.test(value))
      return value.length === 10 ? `DATE '${value}'` : `TO_DATE('${value}', 'YYYY-MM-DD HH24:MI:SS')`
    if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+( ?[+-]\d\d:\d\d)?| ?[+-]\d\d:\d\d)$/.test(value)) return `TIMESTAMP '${value}'`
  }
  // Neither do collections and types someone made take quotes.
  if (
    isCql(kind) &&
    type &&
    (/^(uuid|timeuuid|list|set|map|tuple|duration|frozen|vector)\b/i.test(type) || (!CQL_NATIVE.test(type) && /^\s*\{/.test(value)))
  )
    return value
  return text(kind, value)
}
/** Something the text does not have. Plain ASCII means the same in every character set; the private area of Unicode is only for text that holds all of it. */
function standIn(s: string, odd: string[] = []): string {
  for (const c of '~^|`#@%$!*0123456789\x01\x02\x03\x04\x05\x06\x07\x08') if (!s.includes(c) && !odd.includes(c)) return c
  let n = 0xe000
  while (s.includes(String.fromCharCode(n))) n++
  return String.fromCharCode(n)
}
/** Text without some characters, and the REPLACE calls around it that bring them back. `quote` writes the stand-in the way the database reads it. */
export function without(
  s: string,
  odd: string[],
  back: (c: string) => string,
  quote = (c: string) => `'${c}'`
): { text: string; open: string; close: string } {
  let open = '',
    close = ''
  for (const c of odd)
    if (s.includes(c)) {
      const f = standIn(s, odd)
      s = s.replaceAll(c, f)
      open += 'REPLACE('
      close += `, ${quote(f)}, ${back(c)})`
    }
  return { text: s, open, close }
}
function text(kind: DbKind, s: string): string {
  // Transact-SQL drops a backslash at the end of a line, each time in another way: with the line's end, without it, or not at all in long text. So none is written there.
  if (kind === 'sqlserver' && /\\[\r\n]/.test(s)) {
    const f = standIn(s)
    return `REPLACE(${text(kind, s.replace(/\\(?=[\r\n])/g, f))} COLLATE Latin1_General_BIN2, N'${f}', N'\\')`
  }
  // One of these reads '' as two texts.
  if (kind === 'jdbcticks') return `'${s.replace(/[\\']/g, '\\$&').replaceAll('\n', '\\n').replaceAll('\r', '\\r')}'`
  if (isMy(kind) || kind === 'clickhouse' || kind === 'couchbase') s = s.replaceAll('\\', '\\\\')
  // The mysql and sqlite3 clients drop carriage returns when they read a file, and stop at some control characters.
  if (isMy(kind)) s = s.replace(/[\0\r\x1a]/g, (c) => ({ '\0': '\\0', '\r': '\\r' })[c] ?? '\\Z')
  if (kind === 'sqlite') {
    const x = without(s, ['\0', '\r'], (c) => `char(${c.charCodeAt(0)})`)
    if (x.open) return `${x.open}'${x.text.replaceAll("'", "''")}'${x.close}`
  }
  const q = `'${s.replaceAll("'", "''")}'`
  // N marks Unicode; without it SQL Server turns such text into question marks. Long text needs it as well: next to an N'…' of another row it would be cut to 4000 characters.
  return kind === 'sqlserver' && (s.length > 4000 || /[^\x00-\x7f]/.test(s))
    ? `N${q}`
    : isPg(kind) && kind === 'redshift' && s.includes('\\')
      ? `'${s.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
      : q
}

/** The least a server can be asked. The others answer each request on its own and keep no connection. */
export const ping = (kind: DbKind): string | undefined =>
  written(kind) === 'oracle'
    ? 'SELECT 1 FROM dual'
    : kind === 'redis'
      ? 'PING'
      : kind === 'mongodb'
        ? 'db.version()'
        : isCql(kind)
          ? 'SELECT now() FROM system.local'
          : ['sqlite', 'clickhouse', 'dynamodb', 'couchbase'].includes(kind)
            ? undefined
            : 'SELECT 1'
/** One page of a query; `orderBy` is required by some databases for OFFSET, so a neutral one is supplied. */
export function paginate(kind: DbKind, select: string, orderBy: string, offset: number, limit: number): string {
  const order = orderBy ? ` ORDER BY ${orderBy}` : ''
  switch (kind) {
    case 'sqlserver':
      return `${select}${order || ' ORDER BY (SELECT NULL)'} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
    case 'oracle':
      return `${select}${order} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
    case 'jdbc':
    case 'jdbcticks':
    case 'jdbcms':
    case 'jdbcpg':
    case 'jdbcora':
      return `${select}${order}`
    case 'cassandra':
    case 'keyspaces':
      return `${select}${order} LIMIT ${offset + limit}`
    case 'dynamodb':
      return `${select}${order}`
    default:
      return `${select}${order} LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}`
  }
}

/** The type that decides how values are read and written. */
/** Whether the table numbers the column itself. */
export const numbered = (c: { auto?: boolean; default?: string | null }): boolean => !!c.auto || /^nextval\(/.test(c.default ?? '')
export const baseType = (c: { type: string; base?: string }): string => c.base ?? c.type
export function kindOfType(type: string, kind?: DbKind): ValueKind {
  const t = type.toLowerCase()
  if (/^(array|map|tuple|nested|list|set)\b|\[\]$|^_|json|variant|object\b/.test(t)) return 'json'
  if (/^(nullable|lowcardinality)\((.*)\)$/.test(t)) return kindOfType(t.replace(/^\w+\(/, '').replace(/\)$/, ''), kind)
  // One bit of PostgreSQL is a text of one digit, and no yes or no.
  if (/^bit\b/.test(t) && kind && isPg(written(kind))) return 'text'
  if (/^bool|^bit$|^bit\(1\)$/.test(t)) return 'bool'
  if (/interval|point|range/.test(t)) return 'text'
  if (
    /^(u?int|integer|bigint|smallint|tinyint|mediumint|serial|bigserial|smallserial|numeric|decimal|dec\b|number|float|double|real|money|smallmoney|binary_(float|double)|varint|counter|long$|short$|decfloat|year)/.test(
      t
    )
  )
    return 'number'
  if (/^(date|time|timestamp|datetime|smalldatetime)/.test(t)) return 'date'
  if (/blob|binary|bytea|^raw|^image$|^rowversion|^long raw|bytes/.test(t)) return 'binary'
  return 'text'
}
