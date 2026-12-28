// What an agent may ask, beyond what read-only mode refuses. A guardrail and no boundary: that is the database account.
import { DIALECTS, isJdbc } from '../../shared/dialects.ts'
import { codeOnly, familyOf, skipToken, uncommented } from '../../shared/split.ts'
import type { DataSource, DbKind } from '../../shared/types.ts'
import { DbError } from '../drivers/base.ts'
import { guard } from '../sessions.ts'

const words = (s: string) => s.trim().split(/\s+/)
/** What a function that a SELECT can call may do besides reading data. */
const WHY = {
  files: 'reaches files of the server',
  away: 'reaches other servers or programs',
  runs: 'runs SQL or code that is given to it',
  server: 'acts on the server or on others who are connected',
  session: 'leaves a lock or a setting behind, or waits for others',
  hidden: 'reads tables in a way that is not looked into here',
  secret: 'tells passwords or keys'
}
type Why = keyof typeof WHY
/** By what the function catalogues and the manuals of the servers say of each. `any`: of those with few, and of what can be added to several. */
const REFUSED: Record<'any' | 'pg' | 'mysql' | 'clickhouse', Partial<Record<Why, string>>> = {
  any: {
    // SQLite and its shell, H2, DuckDB, Oracle, SQL Server
    files: `readfile writefile edit fsdir zipfile sqlar_\\w+ file_read file_write csvread csvwrite
      read_(text|blob|parquet|(csv|(nd)?json)\\w*) parquet_scan sniff_csv bfilename
      openrowset dm_os_\\w*file\\w* dm_xcs_enumerate_blobdirectory fn_get_audit_file fn_trace_gettable fn_xe_file_target_read_file fn_dump_dblog\\w*
      fn_MSxe_read_event_stream fn_xcs_get_file_rowcount`,
    away: `link_schema curl httpuritype dburitype xdburitype openquery opendatasource fn_ledger_retrieve_digests_from_url ai_generate_\\w+`,
    runs: `load_extension fts3_tokenizer eval sp_\\w+ xp_\\w+`,
    server: `abort_session cancel_session system\\$\\w+`,
    secret: `loginproperty pwdcompare fn_repldecryptver4 fn_getproviderstring`
  },
  pg: {
    files: `pg_read_(binary_)?file\\w* pg_stat_file pg_ls_\\w+ pg_logdir_ls pg_file_\\w+ lo_import lo_export
      pg_hba_file_rules pg_ident_file_mappings pg_show_all_file_settings get_raw_page\\w* pg_get_wal_(block|records?)_info`,
    away: `dblink\\w* postgres_fdw_disconnect\\w* http http_\\w+ query_export_to_s3 table_import_from_s3`,
    // They take a query, or the name of what they read, as a text.
    runs: `(query|cursor|table|schema|database)_to_xml\\w* ts_stat ts_rewrite crosstab\\w* connectby xpath_table xslt_process`,
    server: `pg_(cancel|terminate)_backend pg_reload_conf pg_rotate_logfile\\w* pg_log_\\w+ pg_notify pg_promote pg_switch_(wal|xlog)
      pg_create_restore_point pg_(start|stop)_backup pg_backup_\\w+ pg_(wal|xlog)_replay_\\w+ pg_logical_\\w+ pg_replication_\\w+
      pg_(create|copy|drop)_(\\w+_)?replication_slot pg_sync_replication_slots pg_stat_reset\\w* pg_stat_statements_reset
      pg_(clear|restore)_(attribute|relation)_stats pg_import_system_collations pg_extension_config_dump pg_stop_making_pinned_objects pg_nextoid binary_upgrade_\\w+
      brin_(de)?summarize_\\w+ gin_clean_pending_list heap_force_\\w+ pg_truncate_visibility_map pg_buffercache_evict\\w* pg_prewarm autoprewarm_\\w+
      lo_creat lo_create lo_from_bytea lo_put lo_truncate lo_truncate64 lo_unlink lowrite`,
    session: `pg_(try_)?advisory_\\w+ set_config set_limit setseed pg_export_snapshot nextval setval`
  },
  mysql: {
    files: `load_file`,
    away: `sys_(eval|exec|get|set)`,
    server: `group_replication_\\w+ asynchronous_connection_failover_\\w+ audit_log_\\w+ \\w+_firewall_\\w+ version_tokens_\\w+
      load_rewrite_rules flush_rewrite_cache`,
    session: `get_lock release_lock release_all_locks service_\\w+_locks (master|source)_(pos|gtid)_wait wait_for_executed_gtid_set
      wsrep_sync_wait_upto_gtid nextval setval`,
    secret: `keyring_\\w+`
  },
  clickhouse: {
    files: `(file|filesystem)(Cluster)? catboostEvaluate`,
    away: `(azureBlobStorage|cosn|deltaLake|gcs|hdfs|hudi|iceberg|oss|paimon|s3|sftp|url)(Azure|HDFS|Local|S3)?(Cluster)? hive cluster clusterAllReplicas
      remote remoteSecure arrowflight bigquery elasticsearch jdbc mongodb mssql mysql odbc oracle postgresql redis sqlite ytsaurus dictionary executable`,
    hidden: `loop input prometheusQuery\\w* timeSeries(Data|Metrics|MetricFamilies|Samples|Selector|Tags|TimeRanges)`,
    server: `logTrace`,
    secret: `getClientHTTPHeader`
  }
}
const GAP = String.raw`["\`\]]?\s*\(`
const CALLS = Object.fromEntries(
  Object.entries(REFUSED).map(([k, by]) => [
    k,
    Object.entries(by).map(([why, l]) => [new RegExp(String.raw`(?<![\w$])(${words(l).join('|')})${GAP}`, 'i'), why as Why] as const)
  ])
)
/** The packages of Oracle can do anything; of those for all, these only reckon or show. */
const PACKAGES =
  /(?<![\w$])((?:utl_|dbms_(?!(?:assert|crypto|random|rowid|xplan)"?\s*\.))\w+|apex_(?:credential|exec|mail|util|web_service)|owa_\w+|ht[fp]|urifactory)"?\s*\./i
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
/** What is refused in a statement, and why where that is known. */
function refused(kind: DbKind, text: string, within: string[]): { what: string; why?: Why } | undefined {
  const sql = kind === 'clickhouse' ? unescaped(uncommented(text, kind)) : uncommented(text, kind),
    family = familyOf(kind),
    inside = within.map((x) => x.toLowerCase()).filter((x) => Object.hasOwn(INSIDE, x)),
    // Behind JDBC can be any server.
    lists = [
      'any',
      ...(isJdbc(kind) ? ['pg', 'mysql'] : family === 'pg' || family === 'mysql' ? [family] : kind === 'clickhouse' ? [kind] : [])
    ]
  for (const [re, why] of lists.flatMap((x) => CALLS[x]!)) {
    const what = re.exec(sql)?.[1]
    if (what) return { what, why }
  }
  const what =
    PACKAGES.exec(sql)?.[1] ??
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
  return what === undefined ? undefined : { what }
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
  const unclear = ambiguous(sql, s.kind)
  if (unclear) throw new DbError(`Refused: ${unclear} can be read in more than one way; write it without`, { code: 'READ_ONLY' })
  let bad: ReturnType<typeof refused>
  if (family === 'mongo') {
    const what = /\$(where|function|accumulator)\b|\b(system\.(?:users|keys|roles|version))\b/.exec(unescaped(sql))?.[0]
    if (what) bad = { what }
  } else if (family === 'redis') {
    const what = sql.trim().split(/\s+/)[0]!.toUpperCase()
    if (REDIS.has(what)) bad = { what }
  } else {
    const database = at.database || s.database
    // Where a schema is all there is, it goes before the usual one.
    bad = refused(
      s.kind,
      sql,
      (DIALECTS[s.kind].catalogs ? [database, at.schema] : [at.schema || database]).filter((x) => x !== undefined)
    )
  }
  if (bad)
    throw new DbError(
      `Refused: ${bad.what} is not open to agents, as it ${bad.why ? WHY[bad.why] : 'can do more than read data or tells passwords'}`,
      { code: 'READ_ONLY' }
    )
}
