import type { Account } from '../shared/admin.ts'
import { isMy, isPg, literal, quoteId } from '../shared/dialects.ts'
import type { DbKind } from '../shared/types.ts'
import { DbError, type Connection, list, query, tryQuery } from './drivers/base.ts'

const yes = (v: unknown) => v === true || v === 1 || v === 'Y' || v === 'YES'
/** Users and roles, without the ones the database keeps for itself. */
export async function listAccounts(k: DbKind, c: Connection): Promise<Account[]> {
  if (isPg(k))
    return (
      await query(
        c,
        `SELECT r.rolname AS name, r.rolcanlogin AS login, r.rolsuper AS su, r.rolcreatedb AS cdb, r.rolcreaterole AS cr, to_json(ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid ORDER BY 1))::text AS member FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY 1`
      )
    ).map((r) => ({
      name: r['name'],
      login: yes(r['login']),
      notes: [
        yes(r['su']) && 'SUPERUSER',
        yes(r['cdb']) && 'CREATEDB',
        yes(r['cr']) && 'CREATEROLE',
        ...list<string>(r['member']).map((x) => `∈ ${x}`)
      ].filter((x): x is string => !!x)
    }))
  if (isMy(k)) {
    const maria = k === 'mariadb',
      rows = await query(
        c,
        `SELECT User AS name, Host AS host, Super_priv AS su, ${maria ? 'is_role' : "CASE WHEN account_locked = 'Y' AND authentication_string = '' THEN 'Y' ELSE 'N' END"} AS role, ${maria ? "'N'" : 'account_locked'} AS locked FROM mysql.user ORDER BY 1, 2`
      )
    return rows
      .filter((r) => !/^(mysql\.|mariadb\.sys)/.test(r['name']))
      .map((r) => ({
        name: r['name'],
        ...(yes(r['role']) && maria ? {} : { host: r['host'] }),
        login: !yes(r['role']),
        notes: [yes(r['su']) && 'SUPER', !yes(r['role']) && yes(r['locked']) && 'LOCKED'].filter((x): x is string => !!x)
      }))
  }
  if (k === 'sqlserver')
    return (
      await query(
        c,
        `SELECT p.name, RTRIM(p.type) AS ty, p.type_desc AS d, STUFF((SELECT ',' + g.name FROM sys.database_role_members m JOIN sys.database_principals g ON g.principal_id = m.role_principal_id WHERE m.member_principal_id = p.principal_id ORDER BY g.name FOR XML PATH('')), 1, 1, '') AS member
    FROM sys.database_principals p WHERE p.is_fixed_role = 0 AND p.type IN ('S','U','G','R','E','X') AND p.name NOT IN ('sys','INFORMATION_SCHEMA','guest','public') ORDER BY p.name`
      )
    ).map((r) => ({
      name: r['name'],
      login: r['ty'] !== 'R',
      notes: [
        ...(r['ty'] === 'S' || r['ty'] === 'R' ? [] : [r['d']]),
        ...String(r['member'] ?? '')
          .split(',')
          .filter(Boolean)
          .map((x) => `∈ ${x}`)
      ]
    }))
  if (k === 'oracle') {
    const users = await tryQuery(c, "SELECT username AS name, account_status AS st FROM dba_users WHERE oracle_maintained = 'N' ORDER BY 1")
    // Without DBA rights only the names are visible.
    if (!users.length)
      return (await query(c, "SELECT username AS name FROM all_users WHERE oracle_maintained = 'N' ORDER BY 1")).map((r) => ({
        name: r['name'],
        login: true,
        notes: []
      }))
    return [
      ...users.map((r) => ({ name: r['name'], login: true, notes: r['st'] === 'OPEN' ? [] : [r['st'] as string] })),
      ...(await tryQuery(c, "SELECT role AS name FROM dba_roles WHERE oracle_maintained = 'N' ORDER BY 1")).map((r) => ({
        name: r['name'],
        login: false,
        notes: []
      }))
    ]
  }
  if (k === 'clickhouse')
    return [
      ...(await query(c, 'SELECT name FROM system.users ORDER BY name')).map((r) => ({ name: r['name'], login: true, notes: [] })),
      ...(await query(c, 'SELECT name FROM system.roles ORDER BY name')).map((r) => ({ name: r['name'], login: false, notes: [] }))
    ]
  if (k === 'cassandra') {
    // Only administrators see who belongs to what.
    const own = await tryQuery(
        c,
        'SELECT role AS name, can_login AS login, is_superuser AS su, member_of AS member FROM system_auth.roles'
      ),
      rows = own.length
        ? own
        : (await query(c, 'LIST ROLES')).map((r) => ({ name: r['role'], login: r['login'], su: r['super'], member: null }))
    return rows
      .map((r) => ({
        name: String(r['name']),
        login: yes(r['login']),
        notes: [
          yes(r['su']) && 'SUPERUSER',
          ...[...String(r['member'] ?? '').matchAll(/'((?:[^']|'')*)'/g)].map((m) => `∈ ${m[1]!.replaceAll("''", "'")}`)
        ].filter((x): x is string => !!x)
      }))
      .sort((x, y) => x.name.localeCompare(y.name))
  }
  if (k === 'mongodb')
    return ((await (c as any).client.db('admin').command({ usersInfo: { forAllDBs: true } })).users as any[]).map((u) => ({
      name: u.user,
      host: u.db,
      login: true,
      notes: (u.roles as any[]).map((r) => `${r.role}@${r.db}`)
    }))
  throw new DbError('Not available for this database')
}
/** What an account may do, one line each. */
export async function accountGrants(k: DbKind, c: Connection, a: Account): Promise<string[]> {
  const one = (rows: Record<string, any>[]) => rows.map((r) => String(Object.values(r)[0]))
  if (isPg(k))
    return (
      await query(
        c,
        "SELECT table_schema || '.' || table_name AS t, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS p FROM information_schema.role_table_grants WHERE grantee = $1 GROUP BY 1 ORDER BY 1",
        [a.name]
      )
    ).map((r) => `${r['p']} ON ${r['t']}`)
  if (isMy(k))
    return one(
      await query(c, `SHOW GRANTS FOR ${a.host === undefined ? literal(k, a.name) : `${literal(k, a.name)}@${literal(k, a.host)}`}`)
    )
  if (k === 'sqlserver')
    return one(
      await query(
        c,
        `SELECT p.state_desc + ' ' + p.permission_name + CASE p.class WHEN 1 THEN ' ON ' + OBJECT_SCHEMA_NAME(p.major_id) + '.' + OBJECT_NAME(p.major_id) WHEN 3 THEN ' ON SCHEMA::' + SCHEMA_NAME(p.major_id) ELSE '' END COLLATE DATABASE_DEFAULT AS g FROM sys.database_permissions p WHERE p.grantee_principal_id = DATABASE_PRINCIPAL_ID(@p1) ORDER BY 1`,
        [a.name]
      )
    )
  if (k === 'oracle')
    return [
      ...one(await tryQuery(c, 'SELECT granted_role FROM dba_role_privs WHERE grantee = :1 ORDER BY 1', [a.name])).map((x) => `∈ ${x}`),
      ...one(await tryQuery(c, 'SELECT privilege FROM dba_sys_privs WHERE grantee = :1 ORDER BY 1', [a.name])),
      ...(
        await tryQuery(
          c,
          "SELECT owner || '.' || table_name AS t, LISTAGG(privilege, ', ') WITHIN GROUP (ORDER BY privilege) AS p FROM dba_tab_privs WHERE grantee = :1 GROUP BY owner, table_name ORDER BY 1",
          [a.name]
        )
      ).map((r) => `${r['p']} ON ${r['t']}`)
    ]
  if (k === 'clickhouse') return one(await query(c, `SHOW GRANTS FOR ${quoteId(k, a.name)}`))
  if (k === 'cassandra')
    return (await query(c, `LIST ALL PERMISSIONS OF ${quoteId(k, a.name)}`)).map(
      (r) => `${r['permission']} ON ${String(r['resource']).replace(/^<(.*)>$/, '$1')}${r['role'] === a.name ? '' : ` ∈ ${r['role']}`}`
    )
  return a.notes
}
