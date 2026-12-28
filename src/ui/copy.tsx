import { useEffect, useState } from 'preact/hooks'
import { DIALECTS, written } from '../shared/dialects.ts'
import { PARTS, type Part, copyParts, createSchema } from '../shared/sqlgen.ts'
import type { ColumnMap, DataSource, DbKind, ObjRef } from '../shared/types.ts'
import { call, copyText, runJob } from './api.ts'
import { num, said, t } from './i18n.ts'
import { Btn, Dlg, Hint, Icon, Picks, Spin, byName, confirmBox, openDialog } from './kit.tsx'
import { failed, openConsole, sourceOf, stopJob, toast } from './store.ts'
import { Pick, type Side } from './tools.tsx'
import { readBack, startExport } from './transfer.tsx'

type Place = { catalog?: string; schema: string }

// ---- DDL -----------------------------------------------------------------
export async function copyDdl(ds: DataSource, ref: ObjRef): Promise<void> {
  const text = await call('ddl', { ds: ds.id, ref })
  // The clipboard is open for a few seconds after a press only.
  if (copyText(text)) toast(t('已複製', 'Copied'))
  else await openDialog((close) => <Ddl ds={ds} at={ref} title={ref.name} load={async () => text} close={() => close()} />)
}
export async function ddlInConsole(ds: DataSource, ref: ObjRef): Promise<void> {
  const sql = await call('ddl', { ds: ds.id, ref })
  openConsole(ds, { ...(ref.catalog ? { catalog: ref.catalog } : {}), ...(ref.schema ? { schema: ref.schema } : {}), sql, title: ref.name })
}
/** Everything in a schema, in an order that can be run. */
export function schemaDdlDialog(ds: DataSource, at: Place): Promise<unknown> {
  const load = async (started: (job: string) => void) => {
    const job = await startExport({
      ds: ds.id,
      name: 'ddl.sql',
      from: { type: 'dump', ...at, ddl: true, data: false, empty: false },
      options: { format: 'sql-insert' }
    })
    started(job)
    const f = await runJob<{ file: string; size: number }>(job)
    try {
      return new TextDecoder().decode(await readBack(f))
    } finally {
      void call('file.drop', { id: f.file })
    }
  }
  return openDialog((close) => <Ddl ds={ds} at={at} title={at.schema || ds.name} load={load} close={() => close()} />)
}
function Ddl({
  ds,
  at,
  title,
  load,
  close
}: {
  ds: DataSource
  at: { catalog?: string; schema?: string }
  title: string
  load: (started: (job: string) => void) => Promise<string>
  close: () => void
}) {
  const [text, setText] = useState<string>(),
    [error, setError] = useState(''),
    [job, setJob] = useState('')
  useEffect(() => {
    load(setJob).then(setText, (e) => setError(e.message))
  }, [])
  return (
    <Dlg
      title={`DDL · ${title}`}
      width={760}
      footer={
        <>
          <Btn
            kind="line"
            label={t('關閉', 'Close')}
            onClick={() => {
              if (job && text === undefined && !error) void call('job.cancel', { id: job })
              close()
            }}
          />
          <Btn
            kind="line"
            icon="term"
            label={t('在主控台開啟', 'Open in console')}
            disabled={text === undefined}
            onClick={() => {
              openConsole(ds, {
                ...(at.catalog ? { catalog: at.catalog } : {}),
                ...(at.schema ? { schema: at.schema } : {}),
                sql: text!,
                title
              })
              close()
            }}
          />
          <Btn
            kind="go"
            icon="copy"
            label={t('複製', 'Copy')}
            disabled={text === undefined}
            onClick={() => {
              if (copyText(text!)) toast(t('已複製', 'Copied'))
            }}
          />
        </>
      }
    >
      {error ? (
        <div class="note bad-t">{error}</div>
      ) : text === undefined ? (
        <Spin />
      ) : (
        <div class="note" style={{ maxHeight: '60vh', overflow: 'auto' }}>
          <pre class="code">{text}</pre>
        </div>
      )}
    </Dlg>
  )
}

// ---- copying -------------------------------------------------------------
const PART: Record<Part, () => string> = {
  indexes: () => t('索引', 'Indexes'),
  foreignKeys: () => t('外鍵', 'Foreign keys'),
  checks: () => t('檢查條件', 'Checks'),
  triggers: () => t('觸發程序', 'Triggers'),
  views: () => t('檢視表', 'Views'),
  routines: () => t('函式與程序', 'Routines')
}
type Plan = Awaited<ReturnType<typeof plan>>
const plan = (from: { ds: string; ref: ObjRef }, to: { ds: string; ref: ObjRef }, create: boolean) =>
  call('copy.plan', { from, to, create })
type Result = { left: string[]; failed: string[] }
const collection = (s: DataSource) => (s.kind === 'mongodb' || s.kind === 'couchbase' ? ('collection' as const) : ('table' as const))

/** What goes along. `count`: how many there are, where that is known; what there is none of is not offered. */
function Parts({
  from,
  to,
  value,
  set,
  offer,
  count
}: {
  from: DataSource
  to: DataSource
  value: Part[]
  set: (l: Part[]) => void
  offer: Part[]
  count?: Partial<Record<Part, number>> | undefined
}) {
  const can = copyParts(from.kind, to.kind).filter((p) => offer.includes(p) && count?.[p] !== 0)
  return (
    <>
      <label>{t('一起複製', 'Also copy')}</label>
      <div class="row" role="group" aria-label={t('一起複製', 'Also copy')} style={{ flexWrap: 'wrap' }}>
        {can.map((p) => (
          <label class="chk" key={p}>
            <input
              type="checkbox"
              checked={value.includes(p)}
              onChange={(e) => set(e.currentTarget.checked ? [...value, p] : value.filter((x) => x !== p))}
            />
            {PART[p]()}
            {count?.[p] !== undefined && <span class="dim">{count[p]}</span>}
          </label>
        ))}
        {!can.length && <span class="dim">{t('沒有可以一起複製的項目', 'Nothing else to copy')}</span>}
        <Hint
          text={
            from.kind === to.kind
              ? t(
                  '建立不起來的會列出原因，已複製的資料表與資料不受影響。已經存在的物件不會被覆蓋。',
                  'What cannot be made is listed with the reason; tables and rows that were copied stay. What is there already is never replaced.'
                )
              : t(
                  '兩邊的資料庫種類不同。索引與外鍵會改寫成目標的語法；觸發程序、檢視表與函式的語法不通用，不會複製，完成後會列出名稱。',
                  'These are different kinds of databases. Indexes and foreign keys are written anew. The code of triggers, views and routines does not work in the other one; it stays behind, and is listed at the end.'
                )
          }
        />
      </div>
    </>
  )
}
type MapRow = { on: boolean; to: string; type: string }
const rowsOf = (p: Plan, map?: ColumnMap[]): MapRow[] =>
  p.columns.map((c) => {
    const m = map?.find((x) => x.from === c.name)
    return map ? { on: !!m, to: m?.to ?? c.to, type: m?.type ?? c.near } : { on: !!c.to, to: c.to, type: c.near }
  })
/** Undefined when it says no more than what happens by itself. */
const mapOf = (p: Plan, rows: MapRow[]): ColumnMap[] | undefined =>
  rows.every((r, i) => r.on && r.to === p.columns[i]!.name && (p.there || !r.type || r.type === p.columns[i]!.near))
    ? undefined
    : p.columns.flatMap((c, i) => {
        const r = rows[i]!
        return r.on && r.to ? [{ from: c.name, to: r.to, ...(!p.there && r.type && r.type !== c.near ? { type: r.type } : {}) }] : []
      })
const faulty = (p: Plan, rows: MapRow[]): string => {
  const names = rows.filter((r) => r.on).map((r) => r.to.trim())
  return !names.some(Boolean)
    ? t('至少要有一個欄位', 'At least one column is needed')
    : !p.there && names.includes('')
      ? t('有欄位沒有名稱', 'A column has no name')
      : new Set(names.filter(Boolean)).size < names.filter(Boolean).length
        ? t('有兩個欄位寫入同一處', 'Two columns go to the same place')
        : ''
}
/** Where each column goes, and as what. */
function Mapping({ plan: p, kind, rows, set }: { plan: Plan; kind: DbKind; rows: MapRow[]; set: (l: MapRow[]) => void }) {
  const change = (i: number, x: Partial<MapRow>) => set(rows.map((r, j) => (j === i ? { ...r, ...x } : r)))
  return (
    <div class="list" style={{ maxHeight: 300, marginTop: 8 }}>
      <datalist id="copy-types">
        {[...new Set([...p.columns.map((c) => c.near), ...DIALECTS[written(kind)].types])].map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      <table class="t map">
        <thead>
          <tr>
            <th>{t('來源欄位', 'Source')}</th>
            <th>{t('目標欄位', 'Target')}</th>
            <th>{p.there ? t('目標型別', 'Target type') : t('型別', 'Type')}</th>
          </tr>
        </thead>
        <tbody>
          {p.columns.map((c, i) => {
            const r = rows[i]!
            return (
              <tr key={c.name}>
                <td>
                  <label class="chk">
                    {!p.there && <input type="checkbox" checked={r.on} onChange={(e) => change(i, { on: e.currentTarget.checked })} />}
                    {c.key && <Icon n="key" />}
                    {c.name} <span class="dim">{c.type}</span>
                  </label>
                </td>
                <td>
                  {p.there ? (
                    <select
                      class="sel"
                      aria-label={`${c.name} → ${t('目標欄位', 'Target')}`}
                      value={r.to}
                      onChange={(e) => change(i, { to: e.currentTarget.value, on: !!e.currentTarget.value })}
                    >
                      <option value="">{t('（略過）', '(skip)')}</option>
                      {p.there.map((x) => (
                        <option key={x.name}>{x.name}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      class="in"
                      aria-label={`${c.name} → ${t('目標欄位', 'Target')}`}
                      disabled={!r.on}
                      value={r.to}
                      onInput={(e) => change(i, { to: e.currentTarget.value })}
                    />
                  )}
                </td>
                <td>
                  {p.there ? (
                    <span class="mono dim">{p.there.find((x) => x.name === r.to)?.type}</span>
                  ) : (
                    <input
                      class="in mono"
                      aria-label={`${c.name} → ${t('型別', 'Type')}`}
                      list="copy-types"
                      disabled={!r.on}
                      value={r.type}
                      placeholder={c.near}
                      onInput={(e) => change(i, { type: e.currentTarget.value })}
                    />
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
function Outcome({ text, r, close }: { text: string; r: Result; close: () => void }) {
  return (
    <Dlg title={t('複製完成', 'Copied')} width={620} footer={<Btn kind="go" label={t('關閉', 'Close')} onClick={close} />}>
      <p style={{ marginTop: 0 }}>{text}</p>
      {r.left.length > 0 && (
        <p>
          {t('沒有複製：', 'Not copied: ')}
          {r.left.join(', ')}
        </p>
      )}
      <Failed list={r.failed} />
    </Dlg>
  )
}

export function copyTableDialog(ds: DataSource, ref: ObjRef): Promise<unknown> {
  return openDialog((close) => <CopyTable ds={ds} from={ref} close={() => close()} />)
}
function CopyTable({ ds, from, close }: { ds: DataSource; from: ObjRef; close: () => void }) {
  const [to, setTo] = useState<Side>({ ds: '', catalog: '', schema: '' }),
    [name, setName] = useState(from.name),
    [make, setMake] = useState(true),
    [parts, setParts] = useState<Part[]>([...PARTS]),
    [p, setPlan] = useState<Plan>(),
    [rows, setRows] = useState<MapRow[]>([]),
    [open, setOpen] = useState(false),
    [busy, setBusy] = useState(''),
    [job, setJob] = useState(''),
    [error, setError] = useState(''),
    [done, setDone] = useState<Result & { rows: number }>()
  const target = sourceOf(to.ds),
    fixed = !!target && DIALECTS[target.kind].editStructure,
    create = fixed && make,
    // Next to the old table there is one of each already.
    beside = to.ds === ds.id && to.schema === (from.schema ?? '') && (to.catalog || from.catalog) === from.catalog,
    offer = PARTS.filter((x) => x !== 'routines' && !(beside && (x === 'triggers' || x === 'views'))),
    ref = target && {
      ...(to.catalog ? { catalog: to.catalog } : {}),
      ...(to.schema ? { schema: to.schema } : {}),
      name: name.trim(),
      kind: collection(target)
    }
  useEffect(() => {
    setPlan(undefined)
    setError('')
    if (!target || !ref!.name || (DIALECTS[target.kind].schemas && !to.schema)) return
    let on = true
    const wait = setTimeout(
      () =>
        plan({ ds: ds.id, ref: from }, { ds: to.ds, ref: ref! }, create).then(
          (x) => {
            if (!on) return
            setPlan(x)
            setRows(rowsOf(x))
            setOpen(ds.kind !== target.kind || !create)
          },
          (e) => on && setError(e.message)
        ),
      300
    )
    return () => {
      on = false
      clearTimeout(wait)
    }
    // Under another name a new table is no different.
  }, [to.ds, to.catalog, to.schema, create, create ? '' : name])
  const mapped = p && (create || p.there) ? p : undefined,
    wrong = mapped ? faulty(mapped, rows) : '',
    missing = !!p && !create && !p.there && !p.free
  const go = async () => {
    setBusy('…')
    setError('')
    try {
      const columns = mapped && mapOf(mapped, rows)
      const id = await call('copy.start', {
        from: { ds: ds.id, ref: from },
        to: { ds: to.ds, ref: ref! },
        create,
        ...(columns ? { columns } : {}),
        ...(create ? { parts: parts.filter((x) => offer.includes(x)) } : {})
      })
      setJob(id)
      const r = await runJob<NonNullable<typeof done>>(id, (s) => setBusy(s.progress || '…'))
      if (r.left.length || r.failed.length) setDone(r)
      else {
        toast(t('已複製 {0} 列到 {1}', r.rows === 1 ? 'Copied {0} row to {1}' : 'Copied {0} rows to {1}', num(r.rows), target!.name))
        close()
      }
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy('')
  }
  if (done)
    return (
      <Outcome
        text={t(
          '已複製 {0} 列到 {1}。',
          done.rows === 1 ? 'Copied {0} row to {1}.' : 'Copied {0} rows to {1}.',
          num(done.rows),
          target!.name
        )}
        r={done}
        close={close}
      />
    )
  return (
    <Dlg
      title={t('複製資料表 {0}', 'Copy table {0}', from.name)}
      width={720}
      footer={
        <>
          {busy && (
            <span class="sp chk">
              <Spin />
              {busy}
            </span>
          )}
          <Btn
            kind="line"
            label={t('取消', 'Cancel')}
            onClick={() => {
              if (busy && job) stopJob(job).catch(failed)
              else close()
            }}
          />
          <Btn kind="go" label={t('複製', 'Copy')} disabled={!!busy || !p || !!wrong || missing} onClick={go} />
        </>
      }
    >
      <div class="form">
        <label>{t('目標', 'Target')}</label>
        <Pick label="" v={to} set={setTo} accept={(s) => !s.readOnly && s.kind !== 'redis'} />
        <label>{t('資料表名稱', 'Table name')}</label>
        <div class="row">
          <input class="in" aria-label={t('資料表名稱', 'Table name')} value={name} onInput={(e) => setName(e.currentTarget.value)} />
          {fixed && (
            <label class="chk">
              <input type="checkbox" checked={make} onChange={(e) => setMake(e.currentTarget.checked)} />
              {t('建立新資料表', 'Create it')}
            </label>
          )}
        </div>
        {target && create && p && <Parts from={ds} to={target} value={parts} set={setParts} offer={offer} count={p.count} />}
        {mapped && (
          <>
            <label>{t('欄位對應', 'Columns')}</label>
            <div class="row" style={{ flexWrap: 'wrap' }}>
              <Btn
                kind="line"
                label={open ? t('收起', 'Hide') : t('調整欄位與型別…', 'Change names and types…')}
                onClick={() => setOpen(!open)}
              />
              <span class="dim">
                {mapOf(mapped, rows)
                  ? t('{0} / {1} 個欄位', '{0} of {1} columns', rows.filter((r) => r.on && r.to).length, rows.length)
                  : t('全部，同名', 'All, under the same names')}
              </span>
            </div>
          </>
        )}
      </div>
      {mapped && open && target && <Mapping plan={mapped} kind={target.kind} rows={rows} set={setRows} />}
      {missing && <div class="note bad-t">{t('目標沒有這張資料表', 'There is no such table')}</div>}
      {(wrong || error) && <div class="note bad-t pre">{wrong || error}</div>}
      {to.ds && !p && !error && <Spin />}
    </Dlg>
  )
}

/** Resolves to the data source that has a copy now. */
export function copySchemaDialog(ds: DataSource, from: Place, tables: string[]): Promise<string | undefined> {
  return openDialog<string>((close) => <CopySchema ds={ds} from={from} tables={tables} close={close} />)
}
/** Resolves to undefined when it was given up, and to an empty list when all is as it would be. */
const mapDialog = (table: string, from: { ds: string; ref: ObjRef }, to: { ds: string; ref: ObjRef; kind: DbKind }, map?: ColumnMap[]) =>
  openDialog<ColumnMap[]>((close) => <MapDialog table={table} from={from} to={to} map={map} close={close} />)
function MapDialog({
  table,
  from,
  to,
  map,
  close
}: {
  table: string
  from: { ds: string; ref: ObjRef }
  to: { ds: string; ref: ObjRef; kind: DbKind }
  map: ColumnMap[] | undefined
  close: (map?: ColumnMap[]) => void
}) {
  const [p, setPlan] = useState<Plan>(),
    [rows, setRows] = useState<MapRow[]>([]),
    [error, setError] = useState('')
  useEffect(() => {
    plan(from, { ds: to.ds, ref: to.ref }, true).then(
      (x) => {
        setRows(rowsOf(x, map))
        setPlan(x)
      },
      (e) => setError(e.message)
    )
  }, [])
  const wrong = p ? faulty(p, rows) : ''
  return (
    <Dlg
      title={`${t('欄位對應', 'Columns')} · ${table}`}
      width={720}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
          <Btn kind="go" label={t('確定', 'OK')} disabled={!p || !!wrong} onClick={() => close(mapOf(p!, rows) ?? [])} />
        </>
      }
    >
      {p ? <Mapping plan={p} kind={to.kind} rows={rows} set={setRows} /> : !error && <Spin />}
      {(wrong || error) && <div class="note bad-t pre">{wrong || error}</div>}
    </Dlg>
  )
}
function CopySchema({ ds, from, tables, close }: { ds: DataSource; from: Place; tables: string[]; close: (to?: string) => void }) {
  const [to, setTo] = useState<Side>({ ds: '', catalog: '', schema: '' }),
    [make, setMake] = useState(true),
    [name, setName] = useState(from.schema),
    [only, setOnly] = useState<string[]>(),
    [data, setData] = useState(true),
    [parts, setParts] = useState<Part[]>([...PARTS]),
    [maps, setMaps] = useState<Record<string, ColumnMap[]>>({}),
    [busy, setBusy] = useState(''),
    [job, setJob] = useState(''),
    [error, setError] = useState(''),
    [done, setDone] = useState<Result & { tables: number }>()
  const target = sourceOf(to.ds),
    canMake = !!target && !!createSchema(target.kind, 'x'),
    fresh = canMake && make,
    schema = fresh ? name.trim() : to.schema,
    // Without tables of a fixed shape there is nothing but the rows.
    rows = data || !target || !DIALECTS[target.kind].editStructure
  const chosen = only ?? tables,
    changed = chosen.filter((n) => maps[n])
  const go = async () => {
    setBusy('…')
    setError('')
    try {
      const id = await call('copy.schema', {
        from: { ds: ds.id, ...from },
        to: { ds: to.ds, ...(to.catalog ? { catalog: to.catalog } : {}), schema },
        ...(only ? { tables: only } : {}),
        make: fresh,
        data: rows,
        parts,
        ...(changed.length ? { columns: Object.fromEntries(changed.map((n) => [n, maps[n]!])) } : {})
      })
      setJob(id)
      const r = await runJob<NonNullable<typeof done>>(id, (s) => setBusy(s.progress || '…'))
      // Where only some databases are listed, the new one is among them.
      if (fresh && target.databases && !DIALECTS[target.kind].catalogs)
        await call('ds.assign', { id: to.ds, databases: [...target.databases, schema] })
      if (r.left.length || r.failed.length) setDone(r)
      else {
        toast(t('已複製 {0} 張資料表到 {1}', 'Copied {0} tables to {1}', r.tables, target!.name))
        close(to.ds)
      }
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy('')
  }
  if (done)
    return (
      <Outcome
        text={t('已複製 {0} 張資料表到 {1}。', 'Copied {0} tables to {1}.', done.tables, target!.name)}
        r={done}
        close={() => close(to.ds)}
      />
    )
  return (
    <Dlg
      title={t('複製 {0}', 'Copy {0}', from.schema || ds.name)}
      width={620}
      footer={
        <>
          {busy && (
            <span class="sp chk">
              <Spin />
              {busy}
            </span>
          )}
          <Btn
            kind="line"
            label={t('取消', 'Cancel')}
            onClick={() => {
              if (busy && job) stopJob(job).catch(failed)
              else close()
            }}
          />
          <Btn kind="go" label={t('複製', 'Copy')} disabled={!!busy || !target || (fresh && !schema)} onClick={go} />
        </>
      }
    >
      <div class="form">
        <label>{t('目標', 'Target')}</label>
        <Pick label="" v={to} set={setTo} accept={(s) => !s.readOnly && s.kind !== 'redis'} noSchema={fresh} />
        {canMake && (
          <>
            <label class="chk">
              <input type="checkbox" checked={make} onChange={(e) => setMake(e.currentTarget.checked)} />
              {DIALECTS[target.kind].catalogs ? t('建立新的 schema', 'Make a new schema') : t('建立新的資料庫', 'Make a new database')}
            </label>
            <input
              class="in"
              aria-label={t('新名稱', 'New name')}
              value={name}
              disabled={!make}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </>
        )}
        <label>{t('資料表', 'Tables')}</label>
        <Picks
          label={t('資料表', 'Tables')}
          all={t('全部 {0} 張', 'All {0}', tables.length)}
          items={tables.map((n) => ({ key: n, name: n }))}
          value={only}
          onChange={(l) => setOnly(l.length ? l : undefined)}
        />
        <label>{t('內容', 'Contents')}</label>
        <div class="row">
          <label class="chk">
            <input
              type="checkbox"
              checked={rows}
              disabled={!!target && !DIALECTS[target.kind].editStructure}
              onChange={(e) => setData(e.currentTarget.checked)}
            />
            {t('包含資料', 'With the rows')}
          </label>
        </div>
        {target && DIALECTS[target.kind].editStructure && (
          <>
            <Parts from={ds} to={target} value={parts} set={setParts} offer={PARTS.filter((x) => x !== 'routines' || !only)} />
            <label>{t('欄位對應', 'Columns')}</label>
            <div class="row" style={{ flexWrap: 'wrap' }}>
              <select
                class="sel"
                aria-label={t('調整資料表的欄位', 'Change the columns of a table')}
                value=""
                onChange={async (e) => {
                  const n = e.currentTarget.value
                  e.currentTarget.value = ''
                  if (!n) return
                  const at = { ...(from.catalog ? { catalog: from.catalog } : {}), schema: from.schema, name: n, kind: 'table' as const },
                    m = await mapDialog(
                      n,
                      { ds: ds.id, ref: at },
                      { ds: to.ds, ref: { schema, name: n, kind: 'table' }, kind: target.kind },
                      maps[n]
                    )
                  if (m) setMaps(({ [n]: _, ...o }) => (m.length ? { ...o, [n]: m } : o))
                }}
              >
                <option value="">{t('調整資料表的欄位…', 'Change the columns of…')}</option>
                {chosen.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <span class="dim">
                {changed.length
                  ? `${t('已調整：', 'Changed: ')}${changed.join(', ')}`
                  : ds.kind === target.kind
                    ? t('與來源相同', 'As they are')
                    : t('型別自動對應到最接近的', 'The nearest types')}
              </span>
            </div>
          </>
        )}
      </div>
      {error && <div class="note bad-t pre">{error}</div>}
    </Dlg>
  )
}
function Failed({ list }: { list: string[] }) {
  return list.length ? (
    <>
      <p class="warn-t">{t('這些敘述沒有成功，已略過：', 'These statements failed and were passed over:')}</p>
      <div class="note" style={{ maxHeight: 260, overflow: 'auto' }}>
        <pre class="code">{list.map((x) => x.replace(/^Line \d+: /, (m) => said(m))).join('\n\n')}</pre>
      </div>
    </>
  ) : null
}

// ---- running a file ------------------------------------------------------
const FILE_MAX = 1024 ** 3,
  PIECE = 600_000
/** Resolves to true when anything may have changed. */
export function runFileDialog(ds: DataSource, at: { catalog?: string; schema?: string }): Promise<boolean | undefined> {
  return openDialog<boolean>((close) => <RunFile ds={ds} at={at} close={close} />)
}
function RunFile({ ds, at, close }: { ds: DataSource; at: { catalog?: string; schema?: string }; close: (ran?: boolean) => void }) {
  const [file, setFile] = useState<File>(),
    [keepGoing, setKeepGoing] = useState(false),
    [state, setState] = useState<{
      busy?: string
      job?: string
      ran?: boolean
      error?: string
      done?: { statements: number; failed: string[] }
    }>({})
  const [stop] = useState({ now: false })
  const go = async () => {
    if (
      ds.careful &&
      !(await confirmBox({
        title: t('在 {0} 執行？', 'Run on {0}?', ds.name),
        text: t('{0} 的所有敘述都會執行，包括會刪除資料的。', 'Every statement of {0} will run, those that delete too.', file!.name),
        ok: t('執行', 'Run'),
        danger: true,
        ...byName(ds)
      }))
    )
      return
    let id: string | undefined
    stop.now = false
    setState({ busy: '…' })
    try {
      for (let i = 0; i < file!.size; i += PIECE) {
        if (stop.now) throw new Error('Cancelled')
        const data = await new Promise<string>((ok, fail) => {
          const r = new FileReader()
          r.onload = () => ok(String(r.result).split(',')[1] ?? '')
          r.onerror = () => fail(r.error)
          r.readAsDataURL(file!.slice(i, i + PIECE))
        })
        id = await call('file.put', { ...(id ? { id } : {}), data })
        setState({ busy: `${t('讀取檔案', 'Reading the file')} ${Math.floor((Math.min(file!.size, i + PIECE) / file!.size) * 100)}%` })
      }
      const job = await call('script.start', { ds: ds.id, ...at, file: id!, keepGoing })
      id = undefined
      setState({ busy: '…', job, ran: true })
      const done = await runJob<NonNullable<typeof state.done>>(job, (s) => setState((x) => ({ ...x, busy: s.progress || '…' })))
      setState({ done, ran: true })
    } catch (e) {
      if (id) void call('file.drop', { id })
      setState((x) => ({ error: (e as Error).message, ...(x.ran ? { ran: true } : {}) }))
    }
  }
  const where = [ds.name, at.catalog, at.schema].filter(Boolean).join(' · ')
  return (
    <Dlg
      title={`${t('執行 SQL 檔', 'Run SQL file')} · ${where}`}
      width={620}
      footer={
        <>
          {state.busy && (
            <span class="sp chk">
              <Spin />
              {state.busy}
            </span>
          )}
          <Btn
            kind="line"
            label={state.done ? t('關閉', 'Close') : t('取消', 'Cancel')}
            onClick={() => {
              stop.now = true
              if (state.busy && state.job) stopJob(state.job).catch(failed)
              else if (!state.busy) close(state.ran)
            }}
          />
          {!state.done && <Btn kind="go" icon="play" label={t('執行', 'Run')} disabled={!file?.size || !!state.busy} onClick={go} />}
        </>
      }
    >
      {state.done ? (
        <>
          <p style={{ marginTop: 0 }}>{t('已執行 {0} 個敘述。', 'Ran {0} statements.', state.done.statements)}</p>
          <Failed list={state.done.failed} />
        </>
      ) : (
        <div class="form">
          <label>{t('檔案', 'File')}</label>
          <div class="row">
            <input
              type="file"
              accept=".sql,.ddl,.txt,.cql,.js"
              disabled={!!state.busy}
              onChange={(e) => {
                const f = e.currentTarget.files?.[0]
                setFile(f && f.size <= FILE_MAX ? f : undefined)
                setState(f && f.size > FILE_MAX ? { error: t('檔案超過 1 GB', 'The file is larger than 1 GB') } : {})
              }}
            />
            <Hint
              text={t(
                '檔案會在另外的連線上逐句執行，第一個錯誤就停止。檔案自己沒有開交易時，之前執行過的不會復原。',
                'The file runs statement by statement on a connection of its own and stops at the first error. What ran before that stays, unless the file has a transaction of its own.'
              )}
            />
          </div>
          <label />
          <label class="chk">
            <input type="checkbox" checked={keepGoing} onChange={(e) => setKeepGoing(e.currentTarget.checked)} />
            {t('遇到錯誤仍繼續', 'Go on after errors')}
          </label>
        </div>
      )}
      {state.error && <div class="note bad-t pre">{state.error}</div>}
    </Dlg>
  )
}
