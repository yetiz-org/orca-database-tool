import type { DbKind } from '../../shared/types.ts'
import type { Driver } from './base.ts'

/** Loaded on first use, so a worker that only talks to one database does not start them all. */
const LOAD: Record<string, () => Promise<Driver>> = {
  postgres: async () => (await import('./postgres.ts')).postgres,
  mysql: async () => (await import('./mysql.ts')).mysqlDriver,
  sqlserver: async () => (await import('./sqlserver.ts')).sqlserver,
  oracle: async () => (await import('./oracle.ts')).oracle,
  sqlite: async () => (await import('./sqlite.ts')).sqlite,
  clickhouse: async () => (await import('./clickhouse.ts')).clickhouse,
  cassandra: async () => (await import('./cassandra.ts')).cassandra,
  keyspaces: async () => (await import('./keyspaces.ts')).keyspaces,
  mongodb: async () => (await import('./mongodb.ts')).mongodb,
  redis: async () => (await import('./redis.ts')).redis,
  dynamodb: async () => (await import('./dynamodb.ts')).dynamodb,
  couchbase: async () => (await import('./couchbase.ts')).couchbase,
  jdbc: async () => (await import('./jdbc.ts')).jdbc
}
const SAME: Partial<Record<DbKind, string>> = { cockroachdb: 'postgres', redshift: 'postgres', greenplum: 'postgres', mariadb: 'mysql' }
export const loadDriver = (kind: DbKind): Promise<Driver> => LOAD[SAME[kind] ?? kind]!()
