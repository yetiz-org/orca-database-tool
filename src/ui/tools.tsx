import { useEffect, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import { type TableDiff, diffSchemas, diffScript } from '../shared/diff.ts'
import type { Cell, Column, DataSource, HistoryItem, ObjRef, TableInfo } from '../shared/types.ts'
import { call, runJob } from './api.ts'
import { DataCompare } from './datadiff.tsx'
import { Grid } from './grid.tsx'
import { nRows, t, tag } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, confirmBox, openDialog, openMenu } from './kit.tsx'
import {
  exit,
  failed,
  here,
  openConsole,
  openData,
  openDdl,
  resolveDs,
  sourceOf,
  sources,
  stopJob,
  type Tab,
  toast,
  useCell
} from './store.ts'
import { runSql } from './structure.tsx'
import { idAt, placeIn } from '../shared/places.ts'

export interface Side {
  ds: string
  catalog: string
  schema: string
}
export function Pick({
  label,
  v,
  set,
  accept = (s) => DIALECTS[s.kind].editStructure,
  noSchema
}: {
  label: string
  v: Side
  set: (s: Side) => void
  accept?: (s: DataSource) => boolean
  noSchema?: boolean
}) {
  // Another workspace may come in view while this is open; what is picked stays where it was.
  const list = useCell(sources)
      .filter(accept)
      .map((s) => (v.ds ? sourceOf(idAt(s.id, placeIn(v.ds)))! : s)),
    [cats, setCats] = useState<string[]>([]),
    [schemas, setSchemas] = useState<string[]>([])
  useEffect(() => {
    setCats([])
    const s = sourceOf(v.ds)
    if (s && DIALECTS[s.kind].catalogs)
      call('tree.catalogs', { ds: s.id }).then((l) => {
        setCats(l.map((x) => x.name))
      }, failed)
  }, [v.ds])
  useEffect(() => {
    setSchemas([])
    const s = sourceOf(v.ds)
    if (s)
      call('tree.schemas', { ds: s.id, ...(v.catalog ? { catalog: v.catalog } : {}) }).then((l) => {
        const d = DIALECTS[s.kind],
          x = l.filter((y) => !d.systemSchemas?.test(y.name))
        setSchemas(x.map((y) => y.name))
        if (!v.schema) set({ ...v, schema: (x.find((y) => y.current) ?? x.find((y) => y.name === d.defaultSchema) ?? x[0])?.name ?? '' })
      }, failed)
  }, [v.ds, v.catalog])
  return (
    <span class="chk">
      <span class="dim">{label}</span>
      <select class="sel" aria-label={label} value={v.ds} onChange={(e) => set({ ds: e.currentTarget.value, catalog: '', schema: '' })}>
        <option value="">…</option>
        {list.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      {cats.length > 1 && (
        <select
          class="sel"
          aria-label={t('資料庫', 'Database')}
          value={v.catalog}
          onChange={(e) => set({ ...v, catalog: e.currentTarget.value, schema: '' })}
        >
          <option value="">{t('（預設）', '(default)')}</option>
          {cats.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      )}
      {schemas.length > 0 && !noSchema && (
        <select class="sel" aria-label="Schema" value={v.schema} onChange={(e) => set({ ...v, schema: e.currentTarget.value })}>
          {schemas.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      )}
    </span>
  )
}
export function Compare() {
  const [what, setWhat] = useState<'tables' | 'rows'>('tables')
  // Both stay in place, so switching loses neither result.
  return (
    <div class="col">
      <div class="sub" role="tablist">
        {(
          [
            ['tables', t('結構', 'Structure')],
            ['rows', t('資料', 'Data')]
          ] as const
        ).map(([k, l]) => (
          <button type="button" role="tab" key={k} aria-selected={what === k} class={what === k ? 'on' : ''} onClick={() => setWhat(k)}>
            {l}
          </button>
        ))}
      </div>
      <div class="col" style={{ display: what === 'tables' ? 'flex' : 'none' }}>
        <CompareTables />
      </div>
      <div class="col" style={{ display: what === 'rows' ? 'flex' : 'none' }}>
        <DataCompare />
      </div>
    </div>
  )
}
function CompareTables() {
  const [a, setA] = useState<Side>({ ds: '', catalog: '', schema: '' }),
    [b, setB] = useState<Side>({ ds: '', catalog: '', schema: '' }),
    /** The only one to compare; with none, all of them. */
    [table, setTable] = useState(''),
    [tables, setTables] = useState<string[]>([]),
    [diff, setDiff] = useState<TableDiff[]>(),
    [on, setOn] = useState(new Set<string>()),
    [busy, setBusy] = useState(false),
    [same, setSame] = useState(false),
    [cur, setCur] = useState('')
  const sa = sourceOf(a.ds),
    sb = sourceOf(b.ds),
    kin = (s?: DataSource) =>
      s ? (/^(postgres|greenplum|cockroachdb|redshift)$/.test(s.kind) ? 'pg' : /^(mysql|mariadb)$/.test(s.kind) ? 'my' : s.kind) : '',
    mix = sa && sb && kin(sa) !== kin(sb)
  // Those of both sides: one that only one of them has is a difference, too.
  useEffect(() => {
    let on = true
    setTables([])
    Promise.all(
      [a, b]
        .filter((s) => s.ds && s.schema)
        .map((s) => call('tree.objects', { ds: s.ds, ...(s.catalog ? { catalog: s.catalog } : {}), schema: s.schema }))
    ).then((l) => {
      if (!on) return
      const all = [...new Set(l.flat().flatMap((x) => (x.kind === 'table' ? [x.name] : [])))].sort()
      setTables(all)
      // Compared on, one that neither side has would look like no difference.
      if (l.length === 2) setTable((x) => (all.includes(x) ? x : ''))
    }, failed)
    return () => {
      on = false
    }
  }, [a.ds, a.catalog, a.schema, b.ds, b.catalog, b.schema])
  const go = async () => {
    setBusy(true)
    setDiff(undefined)
    try {
      const read = async (s: Side): Promise<TableInfo[]> => {
        const at = { ...(s.catalog ? { catalog: s.catalog } : {}), schema: s.schema }
        if (!table) return call('tree.model', { ds: s.ds, ...at })
        const x = await call('tree.table', { ds: s.ds, ref: { ...at, name: table, kind: 'table' } })
        return x ? [x] : []
      }
      const [x, y] = await Promise.all([read(a), read(b)])
      const d = diffSchemas(sb!.kind, x, y, b.schema)
      setDiff(d)
      // One that may lack something is made only by whoever chooses it.
      setOn(new Set(d.filter((z) => (z.status === 'added' && !z.unknown) || (z.status === 'changed' && !z.error)).map((z) => z.name)))
      setCur(d.find((z) => z.status !== 'same')?.name ?? '')
    } catch (e) {
      failed(e)
    } finally {
      setBusy(false)
    }
  }
  const sql = diffScript((diff ?? []).filter((d) => on.has(d.name))),
    shown = (diff ?? []).filter((d) => same || d.status !== 'same'),
    one = diff?.find((d) => d.name === cur)
  const LABEL = {
    added: [t('新增', 'Add'), 'good-t'],
    removed: [t('多出', 'Extra'), 'bad-t'],
    changed: [t('不同', 'Changed'), 'warn-t'],
    same: [t('相同', 'Same'), 'dim']
  } as const
  return (
    <div class="col">
      <div class="bar">
        <Pick label={t('以', 'Make')} v={b} set={setB} />
        <Icon n="right" />
        <Pick label={t('變成與它相同：', 'match')} v={a} set={setA} />
        <select class="sel" aria-label={t('資料表', 'Table')} value={table} onChange={(e) => setTable(e.currentTarget.value)}>
          <option value="">{t('所有資料表', 'All tables')}</option>
          {(table && !tables.includes(table) ? [table, ...tables] : tables).map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <Btn kind="go" label={t('比較', 'Compare')} disabled={!sa || !sb || !!mix || busy} onClick={go} />
        {busy && <Spin />}
      </div>
      {mix && (
        <div class="note" style={{ margin: 8 }}>
          {t('兩邊必須是同一類資料庫', 'Both sides must be the same kind of database')}
        </div>
      )}
      {!diff ? (
        <div class="empty">
          <p>
            {t(
              '選擇兩個 schema 來比較資料表結構，並產生讓左邊變成與右邊相同的 SQL。沒有選資料表時，會比較全部。',
              'Pick two schemas to compare their tables and get the SQL that makes the left one match the right. All tables are compared unless you pick one.'
            )}
          </p>
        </div>
      ) : (
        <>
          <div class="doc">
            <p class="chk">
              {t('{0} 個差異', '{0} differences', diff.filter((d) => d.status !== 'same').length)}
              <label class="chk dim" style={{ marginLeft: 12 }}>
                <input type="checkbox" checked={same} onChange={(e) => setSame(e.currentTarget.checked)} />
                {t('顯示相同的資料表', 'Show identical tables')}
              </label>
            </p>
            {diff.some((d) => d.unknown) && (
              <p class="warn-t">
                {t(
                  '{0} 張資料表的結構讀不完整，讀不到的部分沒有比較',
                  'The structure of {0} tables could not be read completely, and what is missing is not compared',
                  diff.filter((d) => d.unknown).length
                )}
              </p>
            )}
            <div class="list">
              <table class="t">
                <tbody>
                  {shown.map((d) => (
                    <tr key={d.name} style={{ background: cur === d.name ? 'var(--accent)' : undefined }} onClick={() => setCur(d.name)}>
                      <td style={{ width: 26 }}>
                        <input
                          type="checkbox"
                          aria-label={d.name}
                          disabled={!d.sql.length && !d.after.length}
                          checked={on.has(d.name)}
                          onChange={(e) => {
                            const n = new Set(on)
                            if (e.currentTarget.checked) n.add(d.name)
                            else n.delete(d.name)
                            setOn(n)
                          }}
                        />
                      </td>
                      <td>{d.name}</td>
                      <td class={LABEL[d.status][1]}>{LABEL[d.status][0]}</td>
                      <td class="mono dim" style={{ whiteSpace: 'pre-wrap' }}>
                        {d.notes.join('\n')}
                        {d.error && <div class="bad-t">{d.error}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {one && one.sql.length + one.after.length > 0 && (
              <>
                <h4>{one.name}</h4>
                <div class="note">
                  <pre class="code">{[...one.sql, ...one.after].join(';\n') + ';'}</pre>
                </div>
              </>
            )}
          </div>
          <div class="status">
            <span style={{ flex: 1 }}>{t('已選 {0} 張資料表，{1} 個敘述', '{0} tables, {1} statements', on.size, sql.length)}</span>
            <Btn
              label={t('放到主控台', 'To console')}
              disabled={!sql.length}
              onClick={() =>
                openConsole(sb, { sql: sql.join(';\n\n') + ';', ...(b.catalog ? { catalog: b.catalog } : {}), schema: b.schema })
              }
            />
            <Btn
              kind="go"
              label={t('套用…', 'Apply…')}
              disabled={!sql.length || !!sb?.readOnly}
              onClick={async () => {
                if (
                  await runSql(sb!, b.catalog || undefined, sql, {
                    title: t('套用到 {0} · {1}？', 'Apply to {0} · {1}?', sb!.name, b.schema),
                    danger: sql.some((x) => /\bDROP\b/i.test(x))
                  })
                )
                  await go()
              }}
            />
          </div>
        </>
      )}
    </div>
  )
}

interface Hit {
  ref: ObjRef
  columns: Column[]
  rows: Cell[][]
  where: string
  more: boolean
}
export function Search({ tab }: { tab: Extract<Tab, { kind: 'search' }> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    [q, setQ] = useState(''),
    [job, setJob] = useState(''),
    [progress, setProgress] = useState(''),
    [out, setOut] = useState<{ hits: Hit[]; skipped: string[] }>(),
    [cur, setCur] = useState(0),
    hit = out?.hits[cur]
  const go = async () => {
    if (!q.trim() || !ds || job) return
    setOut(undefined)
    setCur(0)
    try {
      const id = await call('search.start', {
        ds: ds.id,
        ...(tab.catalog ? { catalog: tab.catalog } : {}),
        schema: tab.schema,
        text: q.trim()
      })
      setJob(id)
      setOut(await runJob(id, (s) => setProgress(s.progress ?? '')))
    } catch (e) {
      failed(e)
    } finally {
      setJob('')
    }
  }
  return (
    <div class="col">
      <div class="bar">
        <input
          class="in"
          style={{ flex: 1 }}
          autofocus
          placeholder={t('在 {0} 的所有資料表中尋找文字', 'Find text in every table of {0}', tab.schema || ds?.name)}
          value={q}
          onInput={(e) => setQ(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) void go()
          }}
        />
        {job ? (
          <Btn icon="stop" label={t('停止', 'Stop')} onClick={() => stopJob(job).catch(failed)} />
        ) : (
          <Btn icon="search" kind="go" label={t('搜尋', 'Search')} disabled={!q.trim() || !ds} onClick={go} />
        )}
      </div>
      {job && (
        <div class="empty">
          <Spin />
          <p>{progress}</p>
        </div>
      )}
      {!job && !out && (
        <div class="empty">
          <p>
            {t(
              '會逐一掃描資料表，資料量大時可能需要較長時間。',
              'Tables are scanned one by one, which can take a while when they are large.'
            )}
          </p>
        </div>
      )}
      {out && !out.hits.length && (
        <div class="empty">
          <p>{t('沒有找到', 'Nothing found')}</p>
        </div>
      )}
      {hit && (
        <>
          <div class="sub">
            {out!.hits.map((h, i) => (
              <button type="button" key={h.ref.name} class={i === cur ? 'on' : ''} onClick={() => setCur(i)}>
                {h.ref.name}{' '}
                <span class="chip">
                  {h.rows.length}
                  {h.more ? '+' : ''}
                </span>
              </button>
            ))}
          </div>
          <Grid
            key={hit.ref.name}
            columns={hit.columns}
            count={hit.rows.length}
            row={(r) => hit.rows[r]}
            find={q.trim()}
            onOpen={() => openData(ds!, hit.ref, { where: hit.where })}
          />
          <div class="status">
            <span style={{ flex: 1 }}>{t('雙擊可開啟符合的資料列', 'Double-click to open the matching rows')}</span>
            <Btn label={t('開啟資料', 'Open data')} onClick={() => openData(ds!, hit.ref, { where: hit.where })} />
          </div>
        </>
      )}
      {!!out?.skipped.length && (
        <div class="status warn-t" title={out.skipped.join('\n')}>
          {t('略過 {0} 張資料表：{1}', '{0} table(s) skipped: {1}', out.skipped.length, out.skipped[0])}
        </div>
      )}
    </div>
  )
}
export function History() {
  useCell(sources)
  const [list, set] = useState<HistoryItem[]>(),
    [q, setQ] = useState(''),
    load = () => call('history.list').then(set, failed),
    used = (id: string) => sourceOf(idAt(id, exit.value.place))
  useEffect(() => {
    void load()
  }, [])
  const shown = (list ?? [])
    .filter((h) => {
      const s = used(h.ds)
      return !s || here(s)
    })
    .filter((h) => !q || `${h.sql} ${h.dsName}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <div class="col">
      <div class="bar">
        <input
          class="in"
          style={{ flex: 1 }}
          placeholder={t('篩選', 'Filter')}
          aria-label={t('篩選', 'Filter')}
          value={q}
          onInput={(e) => setQ(e.currentTarget.value)}
        />
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} onClick={load} />
        <Btn
          icon="trash"
          title={t('清除歷史', 'Clear history')}
          onClick={async () => {
            if (await confirmBox({ title: t('清除所有查詢歷史？', 'Clear all query history?'), ok: t('清除', 'Clear'), danger: true })) {
              await call('history.clear')
              toast(t('已清除', 'Cleared'))
              await load()
            }
          }}
        />
      </div>
      <div class="log">
        {shown.map((h, i) => (
          <div
            class="e"
            key={i}
            onDblClick={() => openConsole(used(h.ds), { sql: h.sql })}
            onContextMenu={(e) =>
              openMenu(e, [
                { label: t('在主控台開啟', 'Open in console'), icon: 'term', run: () => openConsole(used(h.ds), { sql: h.sql }) }
              ])
            }
          >
            <div class="dim">
              {new Date(h.at).toLocaleString(tag())} · {h.dsName} · {h.ms} ms{h.rows !== undefined && ` · ${nRows(h.rows)}`}
              {h.agent && ' · agent'}
              {!h.ok && <span class="bad-t"> · {t('失敗', 'failed')}</span>}
            </div>
            <div style={{ display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{h.sql}</div>
          </div>
        ))}
        {list && !shown.length && (
          <div class="empty">
            <p>{t('沒有紀錄', 'Nothing here')}</p>
          </div>
        )}
      </div>
    </div>
  )
}

type Use = { ref: ObjRef; how: 'fk' | 'code'; line?: number; text: string }
/** Everything in the schema that refers to a name. */
export function usagesDialog(ds: DataSource, at: { catalog?: string; schema: string }, name: string): Promise<unknown> {
  return openDialog((close) => <Usages ds={ds} at={at} name={name} close={() => close()} />)
}
function Usages({ ds, at, name, close }: { ds: DataSource; at: { catalog?: string; schema: string }; name: string; close: () => void }) {
  const [list, set] = useState<Use[]>(),
    [progress, setProgress] = useState(''),
    [error, setError] = useState('')
  useEffect(() => {
    let job = ''
    call('usages.start', { ds: ds.id, ...at, name })
      .then((id) => {
        job = id
        return runJob<Use[]>(id, (s) => setProgress(s.progress ?? ''))
      })
      .then(
        (l) => {
          job = ''
          set(l)
        },
        (e) => {
          job = ''
          setError(e.message)
        }
      )
    return () => {
      if (job) void call('job.cancel', { id: job }).catch(() => {})
    }
  }, [])
  return (
    <Dlg
      title={t('{0} 的使用處', 'Usages of {0}', name)}
      width={680}
      footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={close} />}
    >
      {error ? (
        <div class="note bad-t">{error}</div>
      ) : !list ? (
        <p class="chk">
          <Spin />
          {progress}
        </p>
      ) : !list.length ? (
        <p>
          {t('這個 schema 裡沒有外鍵、檢視表、程序或觸發程序用到它。', 'No foreign key, view, routine or trigger in this schema uses it.')}
        </p>
      ) : (
        <div class="list">
          <table class="t">
            <tbody>
              {list.map((u, i) => (
                <tr
                  key={i}
                  onDblClick={() => {
                    openDdl(ds, u.ref)
                    close()
                  }}
                >
                  <td>
                    <span class="chk">
                      <Icon n={u.how === 'fk' ? 'fk' : 'braces'} />
                      <button
                        type="button"
                        class="link"
                        onClick={() => {
                          openDdl(ds, u.ref)
                          close()
                        }}
                      >
                        {u.ref.name}
                      </button>
                    </span>
                  </td>
                  <td class="dim">{u.how === 'fk' ? t('外鍵', 'foreign key') : `${u.ref.kind} · ${t('第 {0} 行', 'line {0}', u.line)}`}</td>
                  <td class="mono">{u.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dlg>
  )
}
