import { useEffect, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import { createSchema, wholeCopy } from '../shared/sqlgen.ts'
import type { DataSource, ObjRef } from '../shared/types.ts'
import { call, copyText, runJob } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, Hint, Picks, Spin, openDialog } from './kit.tsx'
import { openConsole, sourceOf, toast } from './store.ts'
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

// ---- copying a schema ----------------------------------------------------
/** Resolves to the data source that has a copy now. */
export function copySchemaDialog(ds: DataSource, from: Place, tables: string[]): Promise<string | undefined> {
  return openDialog<string>((close) => <CopySchema ds={ds} from={from} tables={tables} close={close} />)
}
function CopySchema({ ds, from, tables, close }: { ds: DataSource; from: Place; tables: string[]; close: (to?: string) => void }) {
  const [to, setTo] = useState<Side>({ ds: '', catalog: '', schema: '' }),
    [make, setMake] = useState(true),
    [name, setName] = useState(from.schema),
    [only, setOnly] = useState<string[]>(),
    [data, setData] = useState(true),
    [busy, setBusy] = useState(''),
    [job, setJob] = useState(''),
    [error, setError] = useState(''),
    [done, setDone] = useState<{ tables: number; left: string[]; failed: string[] }>()
  const target = sourceOf(to.ds),
    canMake = !!target && !!createSchema(target.kind, 'x'),
    fresh = canMake && make,
    schema = fresh ? name.trim() : to.schema,
    whole = !!target && wholeCopy(ds.kind, target.kind, from.schema, schema),
    // Without tables of a fixed shape there is nothing but the rows.
    rows = data || !target || !DIALECTS[target.kind].editStructure
  const go = async () => {
    setBusy('…')
    setError('')
    try {
      const id = await call('copy.schema', {
        from: { ds: ds.id, ...from },
        to: { ds: to.ds, ...(to.catalog ? { catalog: to.catalog } : {}), schema },
        ...(only ? { tables: only } : {}),
        make: fresh,
        data: rows
      })
      setJob(id)
      const r = await runJob<NonNullable<typeof done>>(id, (s) => setBusy(s.progress || '…'))
      // Where only some databases are listed, the new one is among them.
      if (fresh && target.databases && !DIALECTS[target.kind].catalogs)
        await call('ds.assign', { id: to.ds, databases: [...target.databases, schema] })
      if (r.left.length || r.failed.length) setDone(r)
      else {
        toast(t(`已複製 ${r.tables} 張資料表到 ${target!.name}`, `Copied ${r.tables} tables to ${target!.name}`))
        close(to.ds)
      }
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy('')
  }
  if (done)
    return (
      <Dlg title={t('複製完成', 'Copied')} width={620} footer={<Btn kind="go" label={t('關閉', 'Close')} onClick={() => close(to.ds)} />}>
        <p style={{ marginTop: 0 }}>
          {t(`已複製 ${done.tables} 張資料表到 ${target!.name}。`, `Copied ${done.tables} tables to ${target!.name}.`)}
        </p>
        {done.left.length > 0 && (
          <p>
            {t('沒有複製的檢視表、函式等：', 'Views, routines and the like that were not copied: ')}
            {done.left.join(', ')}
          </p>
        )}
        <Failed list={done.failed} />
      </Dlg>
    )
  return (
    <Dlg
      title={`${t('複製', 'Copy')} ${from.schema || ds.name}`}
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
              if (busy && job) void call('job.cancel', { id: job })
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
          all={t(`全部 ${tables.length} 張`, `All ${tables.length}`)}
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
          {target && (
            <>
              <span class={whole ? 'dim' : 'warn-t'}>
                {whole ? t('完整結構', 'Complete structure') : t('只有欄位與主鍵', 'Columns and primary keys only')}
              </span>
              <Hint
                warn={!whole}
                text={
                  whole
                    ? only
                      ? t(
                          '所選資料表連同索引、外鍵與觸發程序一起複製；檢視表與函式不會複製。已經存在的資料表不會被覆蓋。',
                          'The chosen tables with their indexes, foreign keys and triggers; no views or routines. Tables that are there already are never replaced.'
                        )
                      : t(
                          '索引、外鍵、檢視表、函式與觸發程序都會一起複製。已經存在的物件不會被覆蓋。擁有者等少數項目不含在內，匯出的 SQL 檔開頭有清單。',
                          'With indexes, foreign keys, views, routines and triggers. What is there already is never replaced. A few things such as owners are not copied; an SQL dump lists them at its top.'
                        )
                    : t(
                        '型別會對應到最接近的，不含索引、外鍵、檢視表、函式與觸發程序。目標是同一種資料庫且 schema 同名時，才能複製完整結構。',
                        'Types become the nearest ones; indexes, foreign keys, views, routines and triggers stay behind. A complete copy needs the same kind of database and a schema of the same name.'
                      )
                }
              />
            </>
          )}
        </div>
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
        <pre class="code">{list.join('\n\n')}</pre>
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
              if (state.busy && state.job) void call('job.cancel', { id: state.job })
              else if (!state.busy) close(state.ran)
            }}
          />
          {!state.done && <Btn kind="go" icon="play" label={t('執行', 'Run')} disabled={!file?.size || !!state.busy} onClick={go} />}
        </>
      }
    >
      {state.done ? (
        <>
          <p style={{ marginTop: 0 }}>{t(`已執行 ${state.done.statements} 個敘述。`, `Ran ${state.done.statements} statements.`)}</p>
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
