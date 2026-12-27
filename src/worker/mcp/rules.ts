// What an agent may ask, beyond what read-only mode refuses. A guardrail and no boundary: that is the database account.
import { DIALECTS } from '../../shared/dialects.ts'
import { codeOnly, familyOf, skipToken, uncommented } from '../../shared/split.ts'
import type { DataSource, DbKind } from '../../shared/types.ts'
import { DbError } from '../drivers/base.ts'
import { guard } from '../sessions.ts'

const words = (s: string) => s.trim().split(/\s+/)
/** Functions a SELECT can call to reach files, the network, other servers or the settings of the server, to run SQL that is in a text, or to hold locks. After the lists of DBHub (github.com/bytebase/dbhub, MIT). */
const PG =
    words(`pg_read_file pg_read_file_old pg_read_binary_file pg_ls_\\w+ pg_stat_file pg_logdir_ls pg_file_\\w+ lo_import lo_export lo_creat lo_create
  lo_from_bytea lo_put lo_truncate lo_truncate64 lo_unlink lowrite dblink\\w* http http_\\w+ pg_(try_)?advisory_\\w+ set_config pg_notify
  pg_terminate_backend pg_cancel_backend pg_reload_conf pg_rotate_logfile\\w* pg_log_backend_memory_contexts pg_promote pg_switch_wal
  pg_create_restore_point pg_logical_\\w+ pg_start_backup pg_stop_backup pg_backup_\\w+ pg_wal_replay_\\w+ pg_stat_reset\\w* pg_stat_statements_reset
  pg_(create|copy|drop)_\\w*replication_slot pg_replication_\\w+ ts_stat ts_rewrite setseed crosstab\\w* connectby xpath_table
  (table|schema|database|query|cursor)_to_xml\\w* pg_hba_file_rules pg_show_all_file_settings pg_ident_file_mappings pg_log_\\w+`),
  MY =
    words(`load_file get_lock release_lock release_all_locks group_replication_\\w+ asynchronous_connection_failover_\\w+ service_\\w+_locks keyring_\\w+
  sys_exec sys_eval`),
  CH =
    words(`cluster clusterAllReplicas file fileCluster url\\w* s3\\w* gcs\\w* cosn\\w* oss\\w* hdfs\\w* hive remote remoteSecure mysql postgresql mongodb redis sqlite jdbc
  odbc executable azureBlobStorage\\w* deltaLake\\w* hudi\\w* iceberg\\w* paimon\\w* input dictionary arrowflight ytsaurus prometheus\\w* timeSeries\\w* loop`),
  OTHER = words(
    `load_extension writefile readfile edit fts3_tokenizer openquery openrowset opendatasource xp_\\w+ sp_\\w+ httpuritype curl csvread file_read file_write link_schema dm_os_\\w*file\\w* fn_trace_gettable fn_xe_file_target_read_file fn_get_audit_file fn_dump_dblog loginproperty`
  ),
  PACKAGES =
    words(`utl_\\w+ dbms_(metadata|ldap|cloud|lob|xslprocessor|advisor|sql|scheduler|java|xmlgen|xmlquery|aw|lock|pipe|alert|job|network_acl_admin) urifactory
  apex_web_service owa_util htp`)
const GAP = String.raw`["\`\]]?\s*\(`
const CALLS = Object.fromEntries(
  Object.entries({ pg: PG, mysql: MY, clickhouse: CH, other: OTHER }).map(([k, l]) => [
    k,
    new RegExp(String.raw`(?<![\w$])(${l.join('|')})${GAP}`, 'i')
  ])
)
const MEMBERS = new RegExp(String.raw`(?<![\w$])(${PACKAGES.join('|')})"?\s*\.`, 'i')
/** The table functions of ClickHouse that only make rows or read tables that are there. What a later version brings is refused until it is known. */
const CH_TABLES = new Set(
  words(
    'null numbers numbers_mt zeros zeros_mt values view viewexplain generaterandom generateseries generate_series merge format fuzzjson fuzzquery mergetreeindex'
  )
)
/** Every T-SQL statement that needs nothing before it starts with one of these, and none of them can be the name of a column without quotes. */
const TSQL =
  /\b(alter|backup|begin|break|bulk|checkpoint|close|commit|continue|create|dbcc|deallocate|declare|delete|deny|drop|dump|exec|execute|goto|grant|if|insert|kill|lineno|load|open|print|raiserror|readtext|receive|reconfigure|restore|return|revert|revoke|rollback|save|set|setuser|shutdown|truncate|update|updatetext|use|waitfor|while|writetext)\b/i
/** Where servers keep the passwords of their accounts, and the files that say who may sign in. */
const PASSWORDS =
  /(?<![\w$])(pg_shadow|pg_authid|_?pg_user_mappings?|user_mapping_options|decrypted_secrets|pg_subscription|pg_hba_file_rules|pg_file_settings|pg_ident_file_mappings|global_priv|sql_logins|sysx?logins|rolpassword|authentication_string|system_auth|crdb_internal|user_history\$|user\$|link\$|exu\d+\w*(?:usr|lnk)\w*|mysql["`]?\s*\.\s*["`]?(?:user|password_history|servers|slave_master_info)|system["`]?\s*\.\s*(?:["`]?public["`]?\s*\.\s*)?["`]?(?:users|web_sessions|external_connections|named_collections))(?![\w$])/i
/** The same without their schema, where that is the one the statement runs in. Also after a point: MariaDB takes `.user` for the one here. */
const INSIDE: Record<string, RegExp> = {
  mysql: /(?<![\w$'])(user|password_history|servers|slave_master_info)["`]?(?![\w$]|\s*\()/i,
  system: /(?<![\w$'])(users|web_sessions|external_connections|named_collections)["`]?(?![\w$]|\s*\()/i,
  system_auth: /(\w+)/,
  crdb_internal: /(\w+)/
}
/** Redis: these tell passwords or go on for ever, or tell of others who are connected. */
const REDIS = new Set(['CONFIG', 'CLIENT', 'MONITOR', 'SUBSCRIBE', 'PSUBSCRIBE', 'KEYS', 'DUMP', 'ACL', 'SLOWLOG', 'MEMORY', 'OBJECT'])

/** The first table function of ClickHouse in a statement that is not known. FROM is also a word inside of functions (`extract(year from …)`), and ARRAY JOIN takes a list and no table. */
function unknownTable(sql: string, inSystem: boolean): string | undefined {
  /** `v`: a name, in quotes or not. `text`: a string. `sign`: anything else. `key`: a word that may be one of SQL. */
  const l: { v?: string; text?: string; sign?: string; key?: string; word?: true }[] = []
  for (let i = 0; i < sql.length;) {
    const j = skipToken(sql, i, 'clickhouse'),
      w = j > i ? '' : (/^[A-Za-z_]\w*/.exec(sql.slice(i))?.[0] ?? ''),
      // The point of `1.` belongs to it, and what follows is no name of a column.
      n = j > i || w ? '' : (/^\d+(\.\d*)?(e[+-]?\d+)?/i.exec(sql.slice(i))?.[0] ?? ''),
      last = l.at(-1)
    if (j > i) l.push({ [sql[i] === "'" ? 'text' : 'v']: sql.slice(i + 1, j - 1) })
    // After AS or a point it is a name, whatever it says.
    else if (w) l.push({ v: w, word: true, ...(last?.sign === '.' || last?.key === 'AS' ? {} : { key: w.toUpperCase() }) })
    else if (n) l.push({ sign: n })
    else if (/\S/.test(sql[i]!)) l.push({ sign: sql[i]! })
    i = j > i ? j : i + (w.length || n.length || 1)
  }
  for (const [i, { v }] of l.entries()) {
    // It takes the tables of any database, by a pattern.
    if (v?.toLowerCase() !== 'merge' || l[i + 1]?.sign !== '(') continue
    // Only a text: a name may stand for something else, by an alias.
    const first = l[i + 2]?.text ?? '',
      end = l[i + 3]?.sign
    if (!(end === ',' ? /^(?!system$)\w+$/i.test(first) : end === ')' && !inSystem)) return v
  }
  /** `query`: FROM stands for tables here. `list`: a comma brings another one. `want`: the next name is one. */
  const levels = [{ query: true, selected: false, list: false, want: false, of: '' }]
  for (const [i, { v, sign, word, key: said = '' }] of l.entries()) {
    const at = levels.at(-1)!,
      // No column stands before a call without a comma, so this is one of SQL after all.
      key = !said && word && /^(from|join)$/i.test(v!) && l[i + 1]?.v && l[i + 2]?.sign === '(' ? v!.toUpperCase() : said,
      before = l[i - 1],
      next = l[i + 1]?.sign
    if (sign === '(') {
      levels.push({ query: false, selected: false, list: at.want, want: at.want, of: before?.v?.toLowerCase() ?? '' })
      at.want = false
    } else if (sign === ')') {
      if (levels.length > 1) levels.pop()
    } else if (sign === ',') at.want = at.list
    else if (key === 'JOIN') at.list = at.want = before?.key !== 'ARRAY'
    else if (key === 'FROM') {
      const compares = before?.key === 'DISTINCT' && /^(IS|NOT)$/.test(l[i - 2]?.key ?? '')
      if (
        !compares &&
        (at.query || before?.sign === '(' || !/^([lr]?trim(both|leading|trailing)?|extract|substring|substr|overlay|position)$/.test(at.of))
      )
        at.query = at.list = at.want = true
    } else if (key === 'SELECT' || key === 'WITH') {
      at.query = true
      // It can come after FROM, but only once.
      if (!at.selected) at.list = at.want = false
      at.selected ||= key === 'SELECT'
    } else if (
      /^(WHERE|PREWHERE|GROUP|ORDER|LIMIT|OFFSET|HAVING|QUALIFY|WINDOW|SETTINGS|FORMAT|UNION|INTERSECT|EXCEPT)$/.test(key) &&
      next !== ','
    ) {
      at.list = at.want = false
      if (/^(UNION|INTERSECT|EXCEPT)$/.test(key)) at.selected = false
    } else if (!i && /^DESC(RIBE)?$/.test(key)) at.want = true
    else if (at.want && v !== undefined && !(key === 'TABLE' && i === 1)) {
      at.want = false
      if (next !== '(') continue
      if (!CH_TABLES.has(v.toLowerCase())) return v
    }
  }
  return undefined
}
/** What may be read in two ways, by the version or the settings of a server, or is a remark to some and none to others: what stands behind it could be hidden here and run there. */
function ambiguous(sql: string, kind: DbKind): string | undefined {
  const family = familyOf(kind)
  if (family === 'mongo' || family === 'redis') return undefined
  for (let i = 0; i < sql.length;) {
    const j = skipToken(sql, i, family),
      x = sql.slice(i, j)
    if (j === i) {
      // Some servers take these for blanks.
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\xa0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/.test(sql[i]!))
        return 'an unusual blank'
      if (kind === 'clickhouse' && /^(\$\w*\$|[#“”‘’])/.test(sql.slice(i, i + 70))) return sql[i]
      i++
      continue
    }
    if (/^(--|#|\/\/)/.test(x)) {
      if (/[\r\v\f\u0085\u2028\u2029](?!\n)/.test(sql.slice(i, sql.indexOf('\n', i) + 1 || undefined).replace(/\r\n$/, '')))
        return 'a remark with an odd end of line'
    } else if (x.startsWith('/*')) {
      if (!x.endsWith('*/') || x.length < 4 || x.indexOf('/*', 1) > 0) return '/* inside of a comment'
      // MySQL and MariaDB run what is in these.
      if (family === 'mysql' && /^\/\*M?!/i.test(x)) return x.slice(0, 4)
    } else if (/^['"`[]/.test(x)) {
      if (x.length < 2 || x.at(-1) !== (x[0] === '[' ? ']' : x[0])) return 'a quote that does not end'
      // Whether \ takes the next quote along is a setting of these servers.
      if ((family === 'mysql' || family === 'pg') && /(?<!\\)(?:\\\\)*\\['"`]/.test(x))
        return "\\ before a quote (write '' for a quote in a text)"
      if (kind === 'clickhouse' && x[0] !== "'" && x.includes('\\')) return '\\ in a name'
    }
    i = j
  }
  return undefined
}
/** Without what is in texts; quoted names stay. */
function noTexts(sql: string, kind: DbKind): string {
  const family = familyOf(kind)
  let out = ''
  for (let i = 0; i < sql.length;) {
    const j = skipToken(sql, i, family)
    out += j === i ? sql[i] : sql[i] === "'" ? "''" : sql.slice(i, j)
    i = Math.max(j, i + 1)
  }
  return out
}
function calls(kind: DbKind, text: string, within: string[]): string | undefined {
  const sql = kind === 'clickhouse' ? unescaped(uncommented(text, kind)) : uncommented(text, kind),
    family = familyOf(kind),
    inside = within.map((x) => x.toLowerCase()).filter((x) => Object.hasOwn(INSIDE, x)),
    own = family === 'pg' ? 'pg' : family === 'mysql' ? 'mysql' : kind === 'clickhouse' ? 'clickhouse' : undefined
  return (
    (own && CALLS[own]!.exec(sql)?.[1]) ??
    CALLS['other']!.exec(sql)?.[1] ??
    MEMBERS.exec(sql)?.[1] ??
    (kind === 'clickhouse' ? unknownTable(uncommented(text, kind), inside.includes('system')) : undefined) ??
    // SHOW CREATE is for tables; for an account it tells how it signs in.
    /\bshow\s+(create\s+(users?|server)|grants|access)\b/i.exec(sql)?.[0] ??
    PASSWORDS.exec(sql)?.[1] ??
    inside.map((x) => INSIDE[x]!.exec(sql)?.[1]).find((x) => x) ??
    // By its number, any table can be read: `[4 AS t]`, also without AS, and in any way a number is written. An array has a word or a bracket before it.
    (kind === 'cockroachdb'
      ? /(?:\b(?:from|join|table|only|lateral)|[,(])\s*(\[\s*\d+\s*(?:\([^)]*\)\s*)?[a-z_\u0080-\uffff"])/i.exec(noTexts(sql, kind))?.[1]
      : undefined) ??
    // With a value it keeps that for whoever asks next.
    (family === 'mysql' ? /\blast_insert_id["`]?\s*\((?!\s*\))/i.exec(noTexts(sql, kind))?.[0] : undefined) ??
    (/\bnext\s+value\s+for\b/i.test(sql) ? 'NEXT VALUE FOR' : undefined)
  )
}
/** Any letter of a name may be written by its number. */
const unescaped = (s: string): string =>
  s.replace(/\\(?:u\{0*([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi, (all, a, b, c) => {
    const n = parseInt(a ?? b ?? c, 16)
    return n <= 0x10ffff ? String.fromCodePoint(n) : all
  })
/** Refuses a statement of an agent that may do anything but read. `at`: where it asked to be. */
export function agentGuard(s: DataSource, sql: string, at: { database?: string | undefined; schema?: string | undefined } = {}): void {
  try {
    guard({ ...s, readOnly: true }, sql)
  } catch {
    throw new DbError('Refused: agents can only read here, and this statement is not known to only read', { code: 'READ_ONLY' })
  }
  const family = familyOf(s.kind),
    code = codeOnly(sql, s.kind)
  // The connection is kept for whoever asks next, with all that was set on it. T-SQL needs nothing between two statements.
  if (family === 'mssql' && (TSQL.test(code) || /;\s*\S/.test(code)))
    throw new DbError('Refused: only a single SELECT is open to agents here, with nothing after it', { code: 'READ_ONLY' })
  if ((family === 'redis' ? /^\s*select\b/i : /^\s*use\b/i).test(code))
    throw new DbError('Refused: name the database or schema in the arguments instead of switching to it', { code: 'READ_ONLY' })
  if (family === 'mysql' && code.includes(':='))
    throw new DbError('Refused: a query cannot change variables, as the connection is shared', { code: 'READ_ONLY' })
  let bad = ambiguous(sql, s.kind)
  if (bad) throw new DbError(`Refused: ${bad} can be read in more than one way; write it without`, { code: 'READ_ONLY' })
  if (family === 'mongo') bad = /\$(where|function|accumulator)\b|\b(system\.(?:users|keys|roles|version))\b/.exec(unescaped(sql))?.[0]
  else if (family === 'redis') {
    const c = sql.trim().split(/\s+/)[0]!.toUpperCase()
    if (REDIS.has(c)) bad = c
  } else {
    const database = at.database || s.database
    // Where a schema is all there is, it goes before the usual one.
    bad = calls(
      s.kind,
      sql,
      (DIALECTS[s.kind].catalogs ? [database, at.schema] : [at.schema || database]).filter((x) => x !== undefined)
    )
  }
  if (bad)
    throw new DbError(`Refused: ${bad} is not open to agents, as it can do more than read data or tells passwords`, { code: 'READ_ONLY' })
}
