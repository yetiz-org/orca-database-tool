import { useEffect, useState } from 'preact/hooks'
import { DIALECTS, isCql, isJdbc, written } from '../shared/dialects.ts'
import { type TableEdit, alterTable, createTable } from '../shared/sqlgen.ts'
import type { ColumnInfo, DataSource, ForeignKeyInfo, IndexInfo, TableInfo } from '../shared/types.ts'
import { ApiError, call, copyText, follow, uuid } from './api.ts'
import { SqlEditor } from './editor.tsx'
import { said, t } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, byName, confirmBox, openDialog } from './kit.tsx'
import { failed, openConsole, openData, renamed, resolveDs, saving, sources, type Tab, toast, useCell, useReader } from './store.ts'

/** Runs statements one by one on a connection of their own, after showing them. */
export async function runSql(
  ds: DataSource,
  catalog: string | undefined,
  statements: string[],
  o: { title: string; ok?: string; danger?: boolean; schema?: string; quiet?: boolean }
): Promise<boolean> {
  if (!statements.length) {
    toast(t('沒有任何變更', 'Nothing changed'))
    return false
  }
  if (
    // Seen already, but not confirmed by name.
    (!o.quiet || (o.danger && ds.careful)) &&
    !(await confirmBox({
      title: o.title,
      sql: statements.join(';\n') + ';',
      ok: o.ok ?? t('執行', 'Run'),
      ...(o.danger ? { danger: true, ...byName(ds) } : {})
    }))
  )
    return false
  const session = `ddl-${uuid()}`,
    at = { ds: ds.id, session, ...(catalog ? { catalog } : {}) }
  // These undo DDL too, so either all of it happens or none.
  const whole = statements.length > 1 && ['postgres', 'greenplum', 'sqlserver', 'sqlite'].includes(ds.kind)
  /** Where all share one session, it is the one the consoles work in: it is left as it was, and what is open there is not for this to end. */
  let was: Awaited<ReturnType<typeof state>> | undefined
  const state = () => call('session.state', at)
  try {
    if (ds.session?.shared) {
      const now = await state()
      if (now.inTx)
        throw new Error(
          t(
            '這個連線的所有主控台共用同一個工作階段，而且有未提交的交易。請先提交或回復。',
            'All consoles of this connection share one session, and a transaction is open in it. Commit or roll back first.'
          )
        )
      was = now
    }
    // Said in either case: some connections begin with manual commits, and nobody would commit this one.
    await call('tx.mode', { ...at, mode: whole ? 'manual' : 'auto' })
    const s = await saving(t('正在執行…', 'Running…'), async (_, as) =>
      follow(
        as(
          await call('exec.start', {
            ...at,
            maxRows: 100,
            statements: statements.map((text) => ({ text })),
            ...(o.schema ? { schema: o.schema } : {})
          })
        )
      )
    )
    const bad = s.statements.find((x) => x.error),
      done = s.statements.findIndex((x) => x.error)
    if (whole)
      await saving(
        t('正在提交…', 'Committing…'),
        (run) => call('tx.finish', { ...at, how: s.error || bad ? 'rollback' : 'commit', run }),
        true
      )
    if (s.error || bad) {
      failed(
        new ApiError(
          `${s.error ?? bad!.error}\n${whole ? t('已全部回復，沒有任何變更。', 'Everything was rolled back; nothing changed.') : done > 0 ? t('前 {0} 個敘述已執行。', 'The first {0} statement(s) were already run.', done) : ''}`.trim()
        )
      )
      return !whole && done > 0
    }
    toast(t('已執行', 'Done'))
    return true
  } catch (e) {
    failed(e)
    return false
  } finally {
    if (was) {
      const now = await state().catch(() => undefined)
      if (whole && now?.inTx) await call('tx.finish', { ...at, how: 'rollback' }).catch(failed)
      await call('tx.mode', { ...at, mode: was.mode, ...(was.isolation ? { isolation: was.isolation } : {}) }).catch(failed)
    }
    void call('session.close', { session }).catch(() => {})
  }
}

export function Ddl({ tab }: { tab: Extract<Tab, { kind: 'ddl' }> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    [ddl, setDdl] = useState<string>(),
    [info, setInfo] = useState<TableInfo | null>(),
    [error, setError] = useState(''),
    [page, setPage] = useState<'columns' | 'ddl'>(
      tab.ref.kind === 'table' || tab.ref.kind === 'collection' || tab.ref.kind === 'view' || tab.ref.kind === 'matview' ? 'columns' : 'ddl'
    )
  const load = () => {
    if (!ds) return
    setError('')
    call('ddl', { ds: ds.id, ref: tab.ref }).then(setDdl, (e) => setError(e.message))
    call('tree.table', { ds: ds.id, ref: tab.ref }).then(setInfo, () => setInfo(null))
  }
  useEffect(load, [ds?.id, tab.ref.name])
  useReader(tab.id, load)
  if (!ds)
    return (
      <div class="empty">
        <h3>{t('找不到資料來源', 'Data source not found')}</h3>
      </div>
    )
  const isTable = tab.ref.kind === 'table',
    yes = <Icon n="check" c="var(--good)" />
  return (
    <div class="col">
      <div class="bar">
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} onClick={load} />
        <Btn label={t('欄位', 'Columns')} on={page === 'columns'} onClick={() => setPage('columns')} />
        <Btn label="DDL" on={page === 'ddl'} onClick={() => setPage('ddl')} />
        <span class="sp" />
        {isTable && DIALECTS[ds.kind].editStructure && !ds.readOnly && (
          <Btn
            icon="edit"
            label={t('修改', 'Modify')}
            disabled={!info}
            onClick={async () => {
              const name = await tableDialog(ds, tab.ref.catalog, info!)
              if (name === tab.ref.name) load()
              else if (name) renamed(ds, tab.ref, name)
            }}
          />
        )}
        {page === 'ddl' && (
          <>
            <Btn
              icon="copy"
              title={t('複製', 'Copy')}
              onClick={() => {
                if (copyText(ddl ?? '')) toast(t('已複製', 'Copied'))
              }}
            />
            <Btn
              icon="term"
              title={t('在主控台開啟', 'Open in console')}
              onClick={() =>
                openConsole(ds, {
                  sql: ddl ?? '',
                  title: tab.ref.name,
                  ...(tab.ref.catalog ? { catalog: tab.ref.catalog } : {}),
                  ...(tab.ref.schema ? { schema: tab.ref.schema } : {})
                })
              }
            />
          </>
        )}
        {(isTable || tab.ref.kind === 'collection') && (
          <Btn icon="table" title={t('開啟資料', 'Open data')} onClick={() => openData(ds, tab.ref)} />
        )}
      </div>
      {error && (
        <div class="note bad-t" style={{ margin: 8 }}>
          {error}
        </div>
      )}
      {page === 'ddl' ? (
        ddl === undefined ? (
          !error && (
            <div class="empty">
              <Spin />
            </div>
          )
        ) : (
          <SqlEditor key={ddl} value={ddl} kind={ds.kind} readOnly />
        )
      ) : info === undefined ? (
        <div class="empty">
          <Spin />
        </div>
      ) : !info ? (
        <div class="empty">
          <p>{t('沒有欄位資訊', 'No column information')}</p>
        </div>
      ) : (
        <div class="doc">
          {info.comment && <p>{info.comment}</p>}
          <h4>
            {t('欄位', 'Columns')} · {info.columns.length}
          </h4>
          <div class="list">
            <table class="t">
              <thead>
                <tr>
                  <th>{t('名稱', 'Name')}</th>
                  <th>{t('型別', 'Type')}</th>
                  <th>NOT NULL</th>
                  <th>{t('預設值', 'Default')}</th>
                  <th>{t('註解', 'Comment')}</th>
                </tr>
              </thead>
              <tbody>
                {info.columns.map((c) => (
                  <tr key={c.name}>
                    <td>
                      <span class="chk">
                        {info.primaryKey?.columns.includes(c.name) && <Icon n="key" c="var(--key)" />}
                        {info.foreignKeys.some((f) => f.columns.includes(c.name)) && <Icon n="fk" c="var(--blue)" />}
                        {c.name}
                      </span>
                    </td>
                    <td class="mono">{c.type}</td>
                    <td>{!c.nullable && yes}</td>
                    <td class="mono dim">{c.auto ? t('自動產生', 'auto') : c.generated ? `= ${c.default}` : c.default}</td>
                    <td>{c.comment}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {info.unknown && !(info.spare && isJdbc(ds!.kind)) && (
            <p class="warn-t">{t('這張資料表的結構讀不完整', 'The structure of this table could not be read completely')}</p>
          )}
          {info.indexes.length > 0 && (
            <>
              <h4>
                {t('索引', 'Indexes')} · {info.indexes.length}
              </h4>
              <div class="list">
                <table class="t">
                  <tbody>
                    {info.indexes.map((i) => (
                      <tr key={i.name}>
                        <td>{i.name}</td>
                        <td class="mono">{i.columns.join(', ')}</td>
                        <td>
                          {i.unique && <span class="chip">UNIQUE</span>} {i.type && <span class="chip">{i.type}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {info.foreignKeys.length > 0 && (
            <>
              <h4>
                {t('外鍵', 'Foreign keys')} · {info.foreignKeys.length}
              </h4>
              <div class="list">
                <table class="t">
                  <tbody>
                    {info.foreignKeys.map((f) => (
                      <tr key={f.name}>
                        <td>{f.name}</td>
                        <td class="mono">
                          {f.columns.join(', ')} → {f.refTable} ({f.refColumns.join(', ')})
                        </td>
                        <td class="dim">{f.onDelete && `ON DELETE ${f.onDelete}`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {!!info.checks?.length && (
            <>
              <h4>{t('檢查條件', 'Checks')}</h4>
              <div class="list">
                <table class="t">
                  <tbody>
                    {info.checks.map((c, i) => (
                      <tr key={i}>
                        <td>{c.name}</td>
                        <td class="mono">{c.expression}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

type Col = ColumnInfo & { was?: string }
/** Makes a new table, or changes one; the SQL is always on screen before it runs. */
/** Resolves to the name the table has now, when it was saved. */
export function tableDialog(
  ds: DataSource,
  catalog: string | undefined,
  from: TableInfo | { schema?: string }
): Promise<string | undefined> {
  return openDialog<string>((close) => <TableForm ds={ds} catalog={catalog} from={from} close={close} />)
}
function TableForm({
  ds,
  catalog,
  from,
  close
}: {
  ds: DataSource
  catalog: string | undefined
  from: TableInfo | { schema?: string }
  close: (v?: string) => void
}) {
  const old = 'columns' in from ? from : undefined,
    d = DIALECTS[ds.kind],
    types = DIALECTS[written(ds.kind)].types
  const [name, setName] = useState(old?.name ?? ''),
    [comment, setComment] = useState(old?.comment ?? ''),
    [tab, setTab] = useState<'columns' | 'indexes' | 'fks' | 'sql'>('columns'),
    [busy, setBusy] = useState(false)
  const [cols, setCols] = useState<Col[]>(
      old
        ? old.columns.map((c) => ({ ...c, was: c.name }))
        : [{ name: 'id', type: types[0] ?? 'int', nullable: false, ...(ds.kind === 'clickhouse' || isCql(ds.kind) ? {} : { auto: true }) }]
    ),
    [pk, setPk] = useState<string[]>(old?.primaryKey?.columns ?? ['id'])
  const [idx, setIdx] = useState<IndexInfo[]>(old?.indexes ?? []),
    [fks, setFks] = useState<ForeignKeyInfo[]>(old?.foreignKeys ?? [])
  // In CQL the key has two parts: the first spreads rows over the nodes, the second sorts them there.
  const cql = isCql(ds.kind),
    [part, setPart] = useState(old?.partition ?? 1),
    role = (n: string) => {
      const i = pk.indexOf(n)
      return i < 0 ? '' : i < part ? 'p' : 'c'
    }
  const setRole = (n: string, to: string) => {
    const rest = pk.filter((x) => x !== n),
      p = rest.slice(0, part - (role(n) === 'p' ? 1 : 0)),
      c = rest.slice(p.length)
    if (to === 'p') p.push(n)
    if (to === 'c') c.push(n)
    setPk([...p, ...c])
    setPart(p.length)
  }
  // By the names they have now.
  const down = (old?.primaryKey?.desc ?? []).flatMap((n) => cols.find((c) => c.was === n)?.name ?? []).filter((n) => pk.includes(n))
  const edit: TableEdit = {
    ...(old ?? {}),
    ...(from.schema ? { schema: from.schema } : {}),
    name,
    kind: 'table',
    columns: cols,
    indexes: idx.filter((i) => i.name && i.columns.length),
    foreignKeys: fks.filter((f) => f.refTable && f.columns.length),
    ...(comment ? { comment } : {}),
    ...(pk.length
      ? {
          primaryKey: {
            ...(old?.primaryKey?.name ? { name: old.primaryKey.name } : {}),
            columns: pk,
            ...(down.length ? { desc: down } : {})
          },
          ...(cql ? { partition: part } : {})
        }
      : {})
  }
  if (!comment) delete edit.comment
  if (!pk.length) delete edit.primaryKey
  let sql: string[] = [],
    error = ''
  try {
    if (!name || cols.some((c) => !c.name || !c.type))
      throw new Error(t('請填寫資料表與每個欄位的名稱和型別', 'Give the table and every column a name and a type'))
    if (new Set(cols.map((c) => c.name)).size !== cols.length) throw new Error(t('欄位名稱重複', 'Two columns share a name'))
    sql = old ? alterTable(ds.kind, old, edit) : createTable(ds.kind, edit)
  } catch (e) {
    error = said((e as Error).message)
  }
  if (cql && !error && !part) error = t('至少要有一個分割區鍵', 'At least one column has to be the partition key')
  const patch = (i: number, p: Partial<Col>) => {
    const c = cols[i]!
    if (p.name !== undefined && p.name !== c.name) {
      const go = (l: string[]) => l.map((x) => (x === c.name ? p.name! : x))
      setPk(go(pk))
      setIdx(idx.map((x) => ({ ...x, columns: go(x.columns) })))
      setFks(fks.map((x) => ({ ...x, columns: go(x.columns) })))
    }
    setCols(cols.map((x, k) => (k === i ? { ...x, ...p } : x)))
  }
  const list = (s: string) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    autos = ds.kind !== 'clickhouse' && !cql
  const go = async () => {
    setBusy(true)
    const ok = await runSql(ds, catalog, sql, {
      title: old ? t('修改資料表 {0}', 'Modify table {0}', old.name) : t('新增資料表', 'New table'),
      quiet: true,
      danger: sql.some((x) => /\bDROP\b/i.test(x))
    })
    // Where some statements were run before one failed, the new name may not be among them.
    const ref = { ...(catalog ? { catalog } : {}), ...(from.schema ? { schema: from.schema } : {}), name, kind: 'table' as const },
      kept = ok && old && name !== old.name && !(await call('tree.table', { ds: ds.id, ref }).catch(() => null))
    setBusy(false)
    if (ok) close(kept ? old.name : name)
  }
  return (
    <Dlg
      title={old ? t('修改資料表 {0}', 'Modify table {0}', old.name) : t('新增資料表', 'New table')}
      width={860}
      footer={
        <>
          <span class={`sp ${error ? 'bad-t' : 'dim'}`}>{error || t('{0} 個敘述', '{0} statement(s)', sql.length)}</span>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
          <Btn
            kind="line"
            label={t('放到主控台', 'To console')}
            disabled={!!error || !sql.length}
            onClick={() => {
              openConsole(ds, {
                sql: sql.join(';\n\n') + ';',
                ...(catalog ? { catalog } : {}),
                ...(from.schema ? { schema: from.schema } : {})
              })
              close()
            }}
          />
          <Btn
            kind="go"
            label={tab === 'sql' ? t('執行', 'Run') : t('檢視 SQL', 'Review SQL')}
            disabled={!!error || !sql.length || busy}
            onClick={() => (tab === 'sql' ? void go() : setTab('sql'))}
          />
        </>
      }
    >
      <div class="form" style={{ marginBottom: 8 }}>
        <label>{t('名稱', 'Name')}</label>
        <input class="in" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        {ds.kind !== 'sqlite' && ds.kind !== 'sqlserver' && !isJdbc(ds.kind) && (
          <>
            <label>{t('註解', 'Comment')}</label>
            <input class="in" value={comment} onInput={(e) => setComment(e.currentTarget.value)} />
          </>
        )}
      </div>
      <div class="sub" style={{ marginBottom: 8 }}>
        {(
          [
            ['columns', `${t('欄位', 'Columns')} ${cols.length}`],
            ...(ds.kind === 'keyspaces' ? [] : [['indexes', `${t('索引', 'Indexes')} ${idx.length}`]]),
            ...(d.foreignKeys ? [['fks', `${t('外鍵', 'Foreign keys')} ${fks.length}`]] : []),
            ['sql', 'SQL']
          ] as [typeof tab, string][]
        ).map(([k, l]) => (
          <button type="button" key={k} class={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      <datalist id="types">
        {types.map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      {tab === 'columns' && (
        <>
          <div class="list" style={{ maxHeight: 340 }}>
            <table class="t">
              <thead>
                <tr>
                  <th>{t('主鍵', 'Key')}</th>
                  <th>{t('名稱', 'Name')}</th>
                  <th>{t('型別', 'Type')}</th>
                  {!cql && <th>NOT NULL</th>}
                  {autos && <th>{t('自動編號', 'Auto')}</th>}
                  {!cql && <th>{t('預設值', 'Default')}</th>}
                  {d.kind !== 'sqlite' && d.kind !== 'sqlserver' && !cql && <th>{t('註解', 'Comment')}</th>}
                  <th />
                </tr>
              </thead>
              <tbody>
                {cols.map((c, i) => (
                  <tr key={i}>
                    <td>
                      {cql ? (
                        <select
                          class="sel"
                          aria-label={t('主鍵', 'Key')}
                          disabled={!!old}
                          value={role(c.name)}
                          onChange={(e) => setRole(c.name, e.currentTarget.value)}
                        >
                          <option value="">—</option>
                          <option value="p">{t('分割區鍵', 'Partition')}</option>
                          <option value="c">{t('排序鍵', 'Clustering')}</option>
                        </select>
                      ) : (
                        <input
                          type="checkbox"
                          aria-label={t('主鍵', 'Key')}
                          checked={pk.includes(c.name)}
                          onChange={(e) => {
                            setPk(e.currentTarget.checked ? [...pk, c.name] : pk.filter((x) => x !== c.name))
                            if (e.currentTarget.checked && c.nullable) patch(i, { nullable: false })
                          }}
                        />
                      )}
                    </td>
                    <td>
                      <input
                        class="in"
                        aria-label={t('名稱', 'Name')}
                        value={c.name}
                        onInput={(e) => patch(i, { name: e.currentTarget.value })}
                      />
                    </td>
                    <td>
                      <input
                        class="in mono"
                        aria-label={t('型別', 'Type')}
                        list="types"
                        value={c.type}
                        onInput={(e) => patch(i, { type: e.currentTarget.value })}
                      />
                    </td>
                    {!cql && (
                      <td>
                        <input
                          type="checkbox"
                          aria-label="NOT NULL"
                          checked={!c.nullable}
                          onChange={(e) => patch(i, { nullable: !e.currentTarget.checked })}
                        />
                      </td>
                    )}
                    {autos && (
                      <td>
                        <input
                          type="checkbox"
                          aria-label={t('自動編號', 'Auto')}
                          checked={!!c.auto}
                          disabled={!!c.was && !['mysql', 'mariadb'].includes(ds.kind)}
                          onChange={(e) => patch(i, { auto: e.currentTarget.checked })}
                        />
                      </td>
                    )}
                    {!cql && (
                      <td>
                        <input
                          class="in mono"
                          aria-label={t('預設值', 'Default')}
                          value={c.default ?? ''}
                          disabled={!!c.auto || !!c.generated}
                          onInput={(e) => patch(i, { default: e.currentTarget.value || null })}
                        />
                      </td>
                    )}
                    {d.kind !== 'sqlite' && d.kind !== 'sqlserver' && !cql && (
                      <td>
                        <input
                          class="in"
                          aria-label={t('註解', 'Comment')}
                          value={c.comment ?? ''}
                          onInput={(e) => patch(i, { comment: e.currentTarget.value })}
                        />
                      </td>
                    )}
                    <td>
                      <Btn
                        icon="trash"
                        title={t('刪除欄位', 'Remove column')}
                        onClick={() => {
                          setCols(cols.filter((_, k) => k !== i))
                          if (cql) setRole(c.name, '')
                          else setPk(pk.filter((x) => x !== c.name))
                        }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Btn
            icon="plus"
            label={t('新增欄位', 'Add column')}
            onClick={() =>
              setCols([...cols, { name: '', type: types.find((x) => /text|varchar|string/i.test(x)) ?? 'text', nullable: true }])
            }
          />
        </>
      )}
      {tab === 'indexes' && (
        <>
          {idx.map((x, i) => (
            <div class="row" style={{ display: 'flex', gap: 6, marginBottom: 6 }} key={i}>
              <input
                class="in"
                placeholder={t('索引名稱', 'Index name')}
                value={x.name}
                onInput={(e) =>
                  setIdx(idx.map((y, k) => (k === i ? { name: e.currentTarget.value, columns: y.columns, unique: y.unique } : y)))
                }
              />
              <input
                class="in mono"
                style={{ flex: 1 }}
                placeholder={t('欄位，以逗號分隔', 'columns, comma separated')}
                defaultValue={x.columns.join(', ')}
                onChange={(e) =>
                  setIdx(idx.map((y, k) => (k === i ? { name: y.name, columns: list(e.currentTarget.value), unique: y.unique } : y)))
                }
              />
              <label class="chk">
                <input
                  type="checkbox"
                  checked={x.unique}
                  onChange={(e) =>
                    setIdx(idx.map((y, k) => (k === i ? { name: y.name, columns: y.columns, unique: e.currentTarget.checked } : y)))
                  }
                />
                UNIQUE
              </label>
              <Btn icon="trash" title={t('刪除索引', 'Remove index')} onClick={() => setIdx(idx.filter((_, k) => k !== i))} />
            </div>
          ))}
          <Btn
            icon="plus"
            label={t('新增索引', 'Add index')}
            onClick={() => setIdx([...idx, { name: `ix_${name || 'table'}_${idx.length + 1}`, columns: [], unique: false }])}
          />
        </>
      )}
      {tab === 'fks' && (
        <>
          {fks.map((f, i) => {
            const set = (p: Partial<ForeignKeyInfo>) => setFks(fks.map((y, k) => (k === i ? { ...y, ...p } : y)))
            return (
              <div style={{ display: 'flex', gap: 6, marginBottom: 6, flexWrap: 'wrap' }} key={i}>
                <input class="in" placeholder={t('名稱', 'Name')} value={f.name} onInput={(e) => set({ name: e.currentTarget.value })} />
                <input
                  class="in mono"
                  placeholder={t('欄位', 'columns')}
                  defaultValue={f.columns.join(', ')}
                  onChange={(e) => set({ columns: list(e.currentTarget.value) })}
                />
                <input
                  class="in"
                  placeholder={t('參照資料表', 'references table')}
                  value={f.refTable}
                  onInput={(e) =>
                    set({ refTable: e.currentTarget.value, ...(from.schema && !f.refSchema ? { refSchema: from.schema } : {}) })
                  }
                />
                <input
                  class="in mono"
                  placeholder={t('參照欄位', 'its columns')}
                  defaultValue={f.refColumns.join(', ')}
                  onChange={(e) => set({ refColumns: list(e.currentTarget.value) })}
                />
                <select
                  class="sel"
                  aria-label="ON DELETE"
                  value={f.onDelete || 'NO ACTION'}
                  onChange={(e) => set({ onDelete: e.currentTarget.value })}
                >
                  {['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
                <Btn icon="trash" title={t('刪除外鍵', 'Remove foreign key')} onClick={() => setFks(fks.filter((_, k) => k !== i))} />
              </div>
            )
          })}
          <Btn
            icon="plus"
            label={t('新增外鍵', 'Add foreign key')}
            onClick={() => setFks([...fks, { name: `fk_${name || 'table'}_${fks.length + 1}`, columns: [], refTable: '', refColumns: [] }])}
          />
        </>
      )}
      {tab === 'sql' && (
        <div class="note">
          <pre class="code">{error ? error : sql.join(';\n\n') + ';'}</pre>
        </div>
      )}
    </Dlg>
  )
}
