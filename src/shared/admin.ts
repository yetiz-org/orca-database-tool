import type { DbKind, ObjRef, TableInfo } from './types.ts'
import { isMy, isPg, literal, qualify, quoteId } from './dialects.ts'

/** A user or role as the database lists it. */
export interface Account {
  name: string
  /** MySQL accounts are a name and a host. */ host?: string
  /** Can sign in. */ login: boolean
  notes: string[]
}
export const hasAccounts = (k: DbKind): boolean =>
  isPg(k) || isMy(k) || ['sqlserver', 'oracle', 'clickhouse', 'mongodb', 'cassandra'].includes(k)
/** Written for reading only: creating users in MongoDB takes a list of roles per database. */
export const canEditAccounts = (k: DbKind): boolean => hasAccounts(k) && k !== 'mongodb'

/** A MariaDB role has no host. */
const who = (k: DbKind, a: { name: string; host?: string; login?: boolean }) =>
  k === 'mariadb' && a.login === false
    ? literal(k, a.name)
    : isMy(k)
      ? `${literal(k, a.name)}@${literal(k, a.host || '%')}`
      : quoteId(k, a.name)
/** Oracle passwords are quoted names; everything else takes a string. */
const secret = (k: DbKind, p: string) => {
  if (k !== 'oracle') return literal(k, p)
  if (/["\0]/.test(p)) throw new Error('Oracle passwords cannot contain "')
  return `"${p}"`
}

export function createAccount(k: DbKind, a: { name: string; host?: string; password: string; login: boolean }): string[] {
  if (isPg(k)) return [`CREATE ROLE ${who(k, a)}${a.login ? ` LOGIN${a.password ? ` PASSWORD ${secret(k, a.password)}` : ''}` : ''}`]
  if (isMy(k)) return [a.login ? `CREATE USER ${who(k, a)} IDENTIFIED BY ${secret(k, a.password)}` : `CREATE ROLE ${literal(k, a.name)}`]
  if (k === 'sqlserver')
    return a.login
      ? [`CREATE LOGIN ${who(k, a)} WITH PASSWORD = ${secret(k, a.password)}`, `CREATE USER ${who(k, a)} FOR LOGIN ${who(k, a)}`]
      : [`CREATE ROLE ${who(k, a)}`]
  if (k === 'oracle')
    return a.login
      ? [`CREATE USER ${who(k, a)} IDENTIFIED BY ${secret(k, a.password)}`, `GRANT CREATE SESSION TO ${who(k, a)}`]
      : [`CREATE ROLE ${who(k, a)}`]
  if (k === 'clickhouse')
    return [a.login ? `CREATE USER ${who(k, a)} IDENTIFIED WITH sha256_password BY ${secret(k, a.password)}` : `CREATE ROLE ${who(k, a)}`]
  if (k === 'cassandra')
    return [`CREATE ROLE ${who(k, a)}${a.login ? ` WITH LOGIN = true${a.password ? ` AND PASSWORD = ${secret(k, a.password)}` : ''}` : ''}`]
  throw new Error('Not available for this database')
}
export function setPassword(k: DbKind, a: { name: string; host?: string }, password: string): string[] {
  if (isPg(k)) return [`ALTER ROLE ${who(k, a)} PASSWORD ${secret(k, password)}`]
  if (k === 'sqlserver') return [`ALTER LOGIN ${who(k, a)} WITH PASSWORD = ${secret(k, password)}`]
  if (k === 'cassandra') return [`ALTER ROLE ${who(k, a)} WITH PASSWORD = ${secret(k, password)}`]
  if (k === 'clickhouse') return [`ALTER USER ${who(k, a)} IDENTIFIED WITH sha256_password BY ${secret(k, password)}`]
  return [`ALTER USER ${who(k, a)} IDENTIFIED BY ${secret(k, password)}`]
}
export function dropAccount(k: DbKind, a: Account): string[] {
  if (isPg(k) || k === 'cassandra') return [`DROP ROLE ${who(k, a)}`]
  if (k === 'sqlserver') return a.login ? [`DROP USER ${who(k, a)}`, `DROP LOGIN ${who(k, a)}`] : [`DROP ROLE ${who(k, a)}`]
  return [`DROP ${a.login ? 'USER' : 'ROLE'} ${isMy(k) && !a.login ? literal(k, a.name) : who(k, a)}`]
}
export const PRIVILEGES = (k: DbKind): string[] =>
  k === 'cassandra'
    ? ['SELECT', 'MODIFY', 'CREATE', 'ALTER', 'DROP', 'AUTHORIZE']
    : k === 'clickhouse'
      ? ['SELECT', 'INSERT', 'ALTER', 'CREATE', 'DROP']
      : k === 'oracle' || k === 'sqlserver'
        ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES', 'ALTER']
        : isMy(k)
          ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES']
          : ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
/** GRANT or REVOKE on one table, or on every table of a schema. */
export function grant(
  k: DbKind,
  on: boolean,
  privileges: string[],
  at: { schema: string; table?: string },
  a: { name: string; host?: string; login?: boolean },
  tables: string[] = [],
  /** MySQL takes the database name as it is, not as a pattern. */ plain = false
): string[] {
  const p = privileges.filter((x) => PRIVILEGES(k).includes(x)).join(', '),
    end = `${on ? 'TO' : 'FROM'} ${who(k, a)}`,
    verb = on ? 'GRANT' : 'REVOKE'
  if (!p) return []
  // One at a time, which every version takes; and nothing is created inside a table.
  if (k === 'cassandra')
    return p
      .split(', ')
      .filter((x) => !at.table || x !== 'CREATE')
      .map(
        (x) =>
          `${verb} ${x} ON ${at.table ? `TABLE ${qualify(k, { schema: at.schema, name: at.table })}` : `KEYSPACE ${quoteId(k, at.schema)}`} ${end}`
      )
  if (at.table) return [`${verb} ${p} ON ${qualify(k, { schema: at.schema, name: at.table })} ${end}`]
  if (isPg(k))
    return [
      ...(on ? [`GRANT USAGE ON SCHEMA ${quoteId(k, at.schema)} ${end}`] : []),
      `${verb} ${p} ON ALL TABLES IN SCHEMA ${quoteId(k, at.schema)} ${end}`
    ]
  // For a whole database MySQL reads the name as a pattern, where _ stands for any character.
  if (isMy(k)) return [`${verb} ${p} ON ${quoteId(k, plain ? at.schema : at.schema.replace(/[\\_%]/g, '\\$&'))}.* ${end}`]
  if (k === 'clickhouse') return [`${verb} ${p} ON ${quoteId(k, at.schema)}.* ${end}`]
  if (k === 'sqlserver') return [`${verb} ${p} ON SCHEMA::${quoteId(k, at.schema)} ${end}`]
  // Oracle has no grant for a whole schema.
  return tables.map((t) => `${verb} ${p} ON ${qualify(k, { schema: at.schema, name: t })} ${end}`)
}

/** What can be switched off and on again without dropping it. */
export function toggles(k: DbKind, t: TableInfo): { what: 'triggers' | 'constraints'; on: boolean; sql: string[] }[] {
  const at = `ALTER TABLE ${qualify(k, t)}`,
    out: { what: 'triggers' | 'constraints'; on: boolean; sql: string[] }[] = []
  for (const on of [false, true]) {
    const w = on ? 'ENABLE' : 'DISABLE'
    if (k === 'postgres' || k === 'greenplum') out.push({ what: 'triggers', on, sql: [`${at} ${w} TRIGGER USER`] })
    if (k === 'sqlserver')
      out.push(
        { what: 'triggers', on, sql: [`${at} ${w} TRIGGER ALL`] },
        { what: 'constraints', on, sql: [on ? `${at} WITH CHECK CHECK CONSTRAINT ALL` : `${at} NOCHECK CONSTRAINT ALL`] }
      )
    if (k === 'oracle') {
      const names = [...t.foreignKeys.map((f) => f.name), ...(t.checks ?? []).map((c) => c.name)].filter(Boolean)
      out.push(
        { what: 'triggers', on, sql: [`${at} ${w} ALL TRIGGERS`] },
        ...(names.length ? [{ what: 'constraints' as const, on, sql: names.map((n) => `${at} ${w} CONSTRAINT ${quoteId(k, n)}`) }] : [])
      )
    }
  }
  return out
}
export function toggleTrigger(k: DbKind, r: ObjRef, on: boolean): string[] | undefined {
  const w = on ? 'ENABLE' : 'DISABLE',
    table = qualify(k, { ...(r.schema ? { schema: r.schema } : {}), name: r.detail ?? '' })
  if (k === 'oracle') return [`ALTER TRIGGER ${qualify(k, r)} ${w}`]
  if (!r.detail) return undefined
  if (k === 'postgres' || k === 'greenplum') return [`ALTER TABLE ${table} ${w} TRIGGER ${quoteId(k, r.name)}`]
  if (k === 'sqlserver') return [`${w} TRIGGER ${qualify(k, r)} ON ${table}`]
  return undefined
}
/** Makes the database check an object against what it refers to again. */
export function recompile(k: DbKind, r: ObjRef): string[] | undefined {
  const word = {
    view: 'VIEW',
    matview: 'MATERIALIZED VIEW',
    function: 'FUNCTION',
    procedure: 'PROCEDURE',
    package: 'PACKAGE',
    trigger: 'TRIGGER',
    type: 'TYPE'
  }[r.kind as string]
  if (k === 'oracle' && word) return [`ALTER ${word} ${qualify(k, r)} COMPILE`]
  if (k === 'sqlserver' && /^(view|function|procedure|trigger)$/.test(r.kind))
    return [`EXEC sp_refreshsqlmodule ${literal(k, qualify(k, r))}`]
  return undefined
}
