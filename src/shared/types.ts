/** Contracts shared by the worker and the frames. No Orca, Node or DOM imports here. */

export type DbKind =
  | 'postgres'
  | 'cockroachdb'
  | 'redshift'
  | 'greenplum'
  | 'mysql'
  | 'mariadb'
  | 'sqlserver'
  | 'oracle'
  | 'sqlite'
  | 'clickhouse'
  | 'cassandra'
  | 'keyspaces'
  | 'mongodb'
  | 'redis'
  | 'dynamodb'
  | 'couchbase'
  | 'jdbc'
  /** One of those over JDBC that write names in backticks, like Hive and BigQuery. Never chosen nor stored: see `spoken`. */
  | 'jdbcticks'
  /** SQL Server and Sybase over JDBC: T-SQL, which needs nothing between two statements. */
  | 'jdbcms'
  /** PostgreSQL and those made from it, over JDBC: bodies in $$ … $$. */
  | 'jdbcpg'
  /** Oracle over JDBC: blocks of PL/SQL, which have semicolons of their own. */
  | 'jdbcora'

/** Stands in the saved options for a value kept with the passwords. */
export const MASK = '••••••'

/** 'prefer' encrypts when the server can, without checking who it is. */
export type SslMode = 'disable' | 'prefer' | 'require' | 'verify'

/** A project of Orca. All its worktrees share one, on whichever computer they are. */
export interface Project {
  key: string
  name: string
  /** Host and path of its Git remote, which is the same on every computer; the key is not. */
  git?: string
}
/** A file in the shared folder that is not simply a connection: a second copy, as sync programs make when two computers changed one, or one that cannot be read. */
export interface OddFile {
  file: string
  reason?: string
  /** Of the connection in it. */ name?: string
  /** What is different from the connection now, and in the copy; left out when there is no such connection now. */
  differs?: [field: string, now: string, copy: string][]
}
/** Up to 0.2.0 a key began with the host, which Orca does not tell for every workspace. */
export const bareKey = (key: string): string => key.replace(/^[^|]*\|(?!path:)/, '')

export interface DataSource {
  id: string
  name: string
  kind: DbKind
  host?: string
  port?: number
  /** Database, service name, keyspace, Redis index or AWS region, depending on the kind. */
  database?: string
  user?: string
  /** SQLite file. */
  file?: string
  ssl?: { mode: SslMode; ca?: string; cert?: string; key?: string }
  ssh?: {
    enabled: boolean
    host: string
    port: number
    user: string
    auth: 'password' | 'key' | 'agent'
    keyPath?: string
    /** A host of ~/.ssh/config: everything else then comes from there. */ alias?: string
    /** Connects whatever key the SSH hosts show, so an impostor is not noticed. */ ignoreHostKey?: boolean
  }
  /** Driver options, passed through as given. */
  options?: Record<string, string>
  /** Amazon Keyspaces: an access key (the default), a user name and password made for this service alone, or whatever the AWS settings of this computer say. */
  aws?: { auth: 'key' | 'password' | 'profile'; profile?: string }
  /** It speaks as its kind, but is reached over JDBC. Never stored. */
  over?: 'jdbc'
  jdbc?: { preset?: string; url: string; driverClass?: string; jars?: string; java?: string }
  session?: {
    /** One connection for all consoles, tables and the explorer; without it each console has its own. */
    shared?: boolean
    /** Minutes without use after which it is closed; 0 for never. */
    idle?: number
    /** Seconds between questions that keep it from being closed on the way. */
    alive?: number
    /** SQL that runs first on every new connection. */
    startup?: string
  }
  color?: string
  folder?: string
  /** Of its group. All in the group have it, since a group is nothing by itself. */
  folderColor?: string
  /** Always goes out from the computer Orca runs on, also in a workspace on another machine. */
  direct?: boolean
  /** The projects it belongs to; without any it is there in every project. */
  projects?: Project[]
  /** The only databases to list, besides the one it connects to; schemas or keyspaces where those are the top level. */
  databases?: string[]
  readOnly?: boolean
  /** What is in it matters: consoles begin with manual commits, and what deletes has to be confirmed by its name. */
  careful?: boolean
}

export interface Secrets {
  password?: string
  sshPassword?: string
  sshPassphrase?: string
  /** JSON of the driver options that are secrets. */ options?: string
}

export type ValueKind = 'number' | 'text' | 'bool' | 'date' | 'binary' | 'json'

export interface Column {
  name: string
  type: string
  kind: ValueKind
}

/** A cell as it travels: binary is '0x…' hex, exact numerics and dates are strings. */
export type Cell = string | number | boolean | null
/** A value the way its database writes it, where a cell could stand for more than one. */
export interface Written {
  sql: string
}

export interface ObjRef {
  catalog?: string
  schema?: string
  name: string
  kind: ObjKind
  /** Routine signature or trigger table. */ detail?: string
}

export type ObjKind =
  | 'table'
  | 'view'
  | 'matview'
  | 'function'
  | 'procedure'
  | 'sequence'
  | 'trigger'
  | 'type'
  | 'synonym'
  | 'collection'
  | 'key'
  | 'package'
  | 'aggregate'

export interface ObjInfo {
  name: string
  kind: ObjKind
  comment?: string
  detail?: string
}

export interface ColumnInfo {
  name: string
  type: string
  /** The built-in type behind a type someone made (SQL Server). */
  base?: string
  /** Only where it is not what a new column would get: changing the column without it converts the text, silently in SQL Server. */
  collation?: string
  nullable: boolean
  default?: string | null
  comment?: string
  /** Identity / auto increment. */
  auto?: boolean
  /** Computed by the database, so never written. */
  generated?: boolean
  /** Left out of `SELECT *`, so it has to be named. */
  invisible?: boolean
}
export interface IndexInfo {
  name: string
  columns: string[]
  unique: boolean
  type?: string
  /** Full statement, for indexes that are more than a column list. */ def?: string
  /** What follows the table name, for the same reason where the database keeps no statement. */ body?: string
  /** Name of the UNIQUE constraint it belongs to: such an index comes and goes with the constraint. */ constraint?: string
}
export interface ForeignKeyInfo {
  name: string
  columns: string[]
  refSchema?: string
  refTable: string
  refColumns: string[]
  onDelete?: string
  onUpdate?: string
}
export interface CheckInfo {
  name: string
  expression: string
}
/** `direction`: which columns of the primary key run downwards. */
export type Unread = 'indexes' | 'primary key' | 'direction' | 'foreign keys' | 'checks' | 'partitions'
export interface TableInfo {
  schema?: string
  name: string
  kind: 'table' | 'view' | 'matview' | 'collection'
  comment?: string
  columns: ColumnInfo[]
  primaryKey?: { name?: string; columns: string[]; /** Those that run downwards. */ desc?: string[] }
  indexes: IndexInfo[]
  /** What could not be read, so that nobody knows how it is. */ unknown?: Unread[]
  /** Only as its JDBC driver has no word for that. */ spare?: boolean
  foreignKeys: ForeignKeyInfo[]
  checks?: CheckInfo[]
  /** ClickHouse engine clause, Cassandra table options … appended to CREATE TABLE. */
  suffix?: string
  /** A PostgreSQL partition: made from its parent, which brings all but its `own` indexes and constraints. */
  childOf?: { schema: string; name: string; bound: string; own: string[] }
  /** Its rows are in the partitions. */ parted?: boolean
  /** Lives somewhere else, as a foreign table does. */
  external?: boolean
  /** Cassandra: how many primary key columns form the partition key. */
  partition?: number
  /** Cassandra: the order of rows within a partition, where one of the columns runs downwards. */
  clustering?: string
}

/** A column of a copy, and where it comes from. One that is not listed is not copied. */
export interface ColumnMap {
  from: string
  to: string
  /** Of a new table; the nearest one when left out. */
  type?: string
}

export interface ResultSet {
  id: string
  columns: Column[]
  rowCount: number
  /** True when the row limit cut the result. */
  truncated: boolean
}
export interface StatementResult {
  sql: string
  ms: number
  /** Rows changed, when the statement reports it. */
  affected?: number
  result?: ResultSet
  messages?: string[]
  error?: string
  /** The part of the error that the database itself said, which is not translated. */
  theirs?: string
  /** 1-based offset of the error inside `sql`, when the database reports it. */
  errorPos?: number
}
export type TxMode = 'auto' | 'manual'
export interface JobState {
  id: string
  done: boolean
  statements: StatementResult[]
  /** Statement running now, 0-based. */
  current: number
  total: number
  error?: string
  theirs?: string
  /** Free-form progress for exports, imports and searches. */
  progress?: string
  value?: unknown
  inTransaction?: boolean
}

export interface PlanNode {
  label: string
  detail?: string
  cost?: number
  rows?: number
  time?: number
  children: PlanNode[]
}

export interface HistoryItem {
  at: number
  ds: string
  dsName: string
  sql: string
  ms: number
  ok: boolean
  rows?: number
  /** An agent asked for it. */ agent?: boolean
}

/** The table behind a result, and which of its columns stand where. */
export interface EditableResult {
  ref: ObjRef
  key: string[]
  /** Where the key stands in the result. */ keyAt: number[]
  /** By place in the result: null for what cannot be edited. */ columns: ((Column & { nullable: boolean }) | null)[]
}
/** A query with a name, kept on this computer. */
export interface SavedQuery {
  id: string
  name: string
  sql: string
  ds?: string
  catalog?: string
  schema?: string
  at: number
}
/** `ds` is without the place it is used from. */
export interface Marks {
  pins: { ds: string; ref: ObjRef }[]
  /** The latest first. */ recent: { ds: string; ref: ObjRef }[]
  queries: SavedQuery[]
}
/** How a person left a table: kept for the next time it is opened. */
export interface TableLook {
  widths?: Record<string, number>
  hidden?: string[]
  /** The columns up to this one stay in sight. '' for none. */ frozen?: string
  /** Filters used before, the latest first. */ past?: string[]
}

/** One row edit in a data grid. */
export interface RowChange {
  type: 'insert' | 'update' | 'delete'
  /** Key column values that name the row (update, delete). */
  key?: Record<string, Cell>
  values?: Record<string, Cell | { default: true }>
}

export interface PageRequest {
  ref: ObjRef
  offset: number
  limit: number
  where?: string
  orderBy?: string
  /** Reads the table's structure again too. */ fresh?: boolean
}
export interface PageResult {
  columns: Column[]
  rows: Cell[][]
  /** 'row,col' pairs whose text was shortened. */
  cut: string[]
  hasMore: boolean
  /** Columns that name one row; empty means updates and deletes are off. */
  key: string[]
  readOnlyReason?: string
  sql: string
  table?: TableInfo
  ms: number
}

export type ExportFormat =
  | 'csv'
  | 'tsv'
  | 'json'
  | 'ndjson'
  | 'sql-insert'
  | 'sql-rows'
  | 'sql-update'
  | 'sql-where'
  | 'list'
  | 'pandas'
  | 'markdown'
  | 'table'
  | 'html'
  | 'xml'
  | 'xlsx'
  | 'template'
