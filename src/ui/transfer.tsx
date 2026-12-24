import { useEffect, useMemo, useState } from 'preact/hooks'
import { DIALECTS, kindOfType } from '../shared/dialects.ts'
import { type Parsed, guessDelimiter, guessTypes, parseDelimited, parseJsonRows, typeFor } from '../shared/formats.ts'
import type { Cell, DataSource, ExportFormat, ObjRef, TableInfo } from '../shared/types.ts'
import { call, host, runJob } from './api.ts'
import { nRows, t } from './i18n.ts'
import { Btn, Dlg, Hint, Spin, confirmBox, openDialog } from './kit.tsx'
import { failed, sources, toast, useCell } from './store.ts'

const EXT: Record<ExportFormat, [string, string, string]> = {
  csv: ['CSV', 'csv', 'text/csv'],
  tsv: ['TSV', 'tsv', 'text/tab-separated-values'],
  xlsx: ['Excel (.xlsx)', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  json: ['JSON', 'json', 'application/json'],
  ndjson: ['JSON Lines', 'jsonl', 'application/x-ndjson'],
  'sql-insert': ['SQL INSERT', 'sql', 'application/sql'],
  'sql-update': ['SQL UPDATE', 'sql', 'application/sql'],
  markdown: ['Markdown', 'md', 'text/markdown'],
  html: ['HTML', 'html', 'text/html'],
  xml: ['XML', 'xml', 'application/xml'],
  template: [t('自訂範本', 'Your own template'), 'txt', 'text/plain']
}
const STARTER = { ext: 'txt', head: '', row: '${#}. …', between: '\\n', foot: '\\n' }
type Saved = typeof STARTER
type From = Parameters<typeof startExport>[0]['from']
const startExport = (p: Parameters<import('../worker/service.ts').Methods['export.start']>[0]) => call('export.start', p)
/** Orca's save dialog takes at most 64 MiB. */
const SAVE_MAX = 60 * 1048576

export function exportDialog(o: {
  ds: DataSource
  from: From
  name: string
  ref?: ObjRef
  key?: string[]
  formats?: ExportFormat[]
  title?: string
}): Promise<unknown> {
  return openDialog((close) => <Export o={o} close={() => close()} />)
}
type ExportProps = { ds: DataSource; from: From; name: string; ref?: ObjRef; key?: string[]; title?: string }
/** Options come as one object: `ref` and `key` are taken as component props. */
function Export({ o: { ds, from: from0, name, ref, key, title }, close }: { o: ExportProps; close: () => void }) {
  const isDump = from0.type === 'dump'
  const [format, setFormat] = useState<ExportFormat>(isDump ? 'sql-insert' : 'csv'),
    [header, setHeader] = useState(true),
    [nul, setNul] = useState(''),
    [target, setTarget] = useState(ref?.name ?? 'table')
  const [dump, setDump] = useState({ ddl: true, data: true, empty: false }),
    [state, setState] = useState<{
      job?: string
      progress?: string
      file?: { file: string; name: string; size: number }
      busy?: boolean
      error?: string
    }>({})
  const [tpl, setTpl] = useState<Saved>(STARTER)
  useEffect(() => {
    host.storage.get('template').then(
      (x) => {
        if (x && typeof x === 'object') setTpl({ ...STARTER, ...(x as Saved) })
      },
      () => {}
    )
  }, [])
  const from: From = from0.type === 'dump' ? { ...from0, ...dump } : from0
  const go = async () => {
    try {
      if (format === 'template') void host.storage.set('template', tpl).catch(() => {})
      const job = await startExport({
        ds: ds.id,
        name: `${name}.${format === 'template' ? tpl.ext.replace(/\W/g, '') || 'txt' : EXT[format][1]}`,
        from,
        options: {
          format,
          ...(format === 'template' ? { template: tpl } : {}),
          header,
          nullText: nul,
          ref: ref ?? { name: target || 'table', kind: 'table' },
          ...(key?.length ? { key } : {})
        }
      })
      setState({ job, busy: true })
      setState({ file: await runJob(job, (s) => setState((x) => ({ ...x, progress: s.progress ?? '' }))) })
    } catch (e) {
      setState({ error: (e as Error).message })
    }
  }
  const read = async (f: { file: string; size: number }): Promise<ArrayBuffer> => {
    const out = new Uint8Array(f.size)
    for (let at = 0; at < f.size;) {
      const r = await call('file.read', { id: f.file, offset: at, length: 600000 })
      const s = atob(r.data)
      for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
      at += s.length
      if (!s.length) break
    }
    return out.buffer
  }
  // The file is read before the button is offered: the save dialog opens only straight from a press.
  const [data, setData] = useState<ArrayBuffer>()
  useEffect(() => {
    const f = state.file
    if (f && host.files && f.size <= SAVE_MAX) read(f).then(setData, failed)
  }, [state.file])
  const save = async () => {
    try {
      const r = await host.files!.saveAs({ suggestedName: state.file!.name, mimeType: EXT[format][2], data: data! })
      if (r.status === 'saved') {
        toast(t('已儲存', 'Saved'))
        await call('file.drop', { id: state.file!.file })
        close()
      }
    } catch (e) {
      failed(e)
    }
  }
  const downloads = async () => {
    try {
      toast(`${t('已儲存到', 'Saved to')} ${await call('file.downloads', { id: state.file!.file })}`)
      close()
    } catch (e) {
      failed(e)
    }
  }
  const cancel = () => {
    if (state.busy && state.job) void call('job.cancel', { id: state.job })
    if (state.file) void call('file.drop', { id: state.file.file })
    close()
  }
  const sqlOut = format.startsWith('sql-')
  return (
    <Dlg
      title={title ?? t('匯出資料', 'Export data')}
      footer={
        <>
          <Btn kind="line" label={state.file ? t('關閉', 'Close') : t('取消', 'Cancel')} onClick={cancel} />
          {state.file ? (
            <>
              <Btn kind="line" icon="save" label={t('存到下載資料夾', 'Save to Downloads')} onClick={downloads} />
              {host.files && state.file.size <= SAVE_MAX && (
                <Btn kind="go" disabled={!data} label={t('另存新檔…', 'Save as…')} onClick={save} />
              )}
            </>
          ) : (
            <Btn kind="go" disabled={state.busy || (isDump && !dump.ddl && !dump.data)} label={t('匯出', 'Export')} onClick={go} />
          )}
        </>
      }
    >
      {state.file ? (
        <p>
          {t('已準備好：', 'Ready: ')}
          <b>{state.file.name}</b> <span class="dim">{size(state.file.size)}</span>
        </p>
      ) : state.busy ? (
        <p class="chk">
          <Spin />
          {state.progress}
        </p>
      ) : (
        <div class="form">
          {isDump ? (
            <>
              <label>{t('內容', 'Contents')}</label>
              <div class="row" style={{ flexWrap: 'wrap', gap: 14 }}>
                {(
                  [
                    ['ddl', t('結構', 'Structure')],
                    ['data', t('資料', 'Data')],
                    ['empty', t('先清空既有資料列', 'Empty the tables first')]
                  ] as const
                ).map(([k, l]) => (
                  <label class="chk" key={k}>
                    <input
                      type="checkbox"
                      checked={dump[k]}
                      onChange={(e) => {
                        const v = e.currentTarget.checked
                        setDump(
                          k === 'empty' && v
                            ? { ddl: false, data: true, empty: true }
                            : k === 'ddl' && v
                              ? { ...dump, ddl: true, empty: false }
                              : k === 'data' && !v
                                ? { ...dump, data: false, empty: false }
                                : { ...dump, [k]: v }
                        )
                      }}
                    />
                    {l}
                  </label>
                ))}
                <Hint
                  text={
                    dump.empty
                      ? t(
                          '用在已經有這些資料表的地方：清空資料列再放入檔案裡的資料，全部成功才算數。資料表本身、權限與觸發程序都不動。',
                          'For a place that has these tables: their rows make way for the ones in the file, all or none. The tables themselves, their permissions and triggers are left alone.'
                        )
                      : dump.ddl
                        ? t(
                            '用在還沒有這些資料表的地方。不會刪除或改動既有的資料表；沒有寫入的項目列在檔案開頭。',
                            'For a place that does not have these tables yet. Existing tables are neither dropped nor changed. What is not included is listed at the top of the file.'
                          )
                        : t('只加入資料列，既有的資料會保留。', 'Only adds rows; those already there are kept.')
                  }
                />
              </div>
            </>
          ) : (
            <>
              <label>{t('格式', 'Format')}</label>
              <select
                class="sel"
                style={{ maxWidth: 'none' }}
                value={format}
                onChange={(e) => setFormat(e.currentTarget.value as ExportFormat)}
              >
                {(Object.keys(EXT) as ExportFormat[])
                  .filter((f) => f !== 'sql-update' || key?.length)
                  .map((f) => (
                    <option value={f} key={f}>
                      {EXT[f][0]}
                    </option>
                  ))}
              </select>
              {(format === 'csv' || format === 'tsv') && (
                <>
                  <label>{t('標題列', 'Header row')}</label>
                  <label class="chk">
                    <input type="checkbox" checked={header} onChange={(e) => setHeader(e.currentTarget.checked)} />
                    {t('包含欄位名稱', 'Include column names')}
                  </label>
                  <label>{t('NULL 寫成', 'NULL as')}</label>
                  <input class="in" value={nul} placeholder={t('空白', 'empty')} onInput={(e) => setNul(e.currentTarget.value)} />
                </>
              )}
              {format === 'template' && (
                <>
                  {(
                    [
                      ['head', t('開頭', 'Start')],
                      ['row', t('每一列', 'Each row')],
                      ['between', t('列之間', 'Between rows')],
                      ['foot', t('結尾', 'End')],
                      ['ext', t('副檔名', 'File extension')]
                    ] as const
                  ).map(([k, l]) => (
                    <>
                      <label class="chk">
                        {l}
                        {k === 'row' && (
                          <Hint
                            text={t(
                              '用 ${欄位名稱} 放入值，${#} 是列號。可加格式：${name|json}、${name|sql}、${name|csv}、${name|html}。換行寫 \\n，Tab 寫 \\t。',
                              'Use ${column} for a value and ${#} for the row number. Formats: ${name|json}, ${name|sql}, ${name|csv}, ${name|html}. Write \\n for a new line and \\t for a tab.'
                            )}
                          />
                        )}
                      </label>
                      {k === 'row' ? (
                        <textarea
                          class="in"
                          aria-label={l}
                          rows={3}
                          value={tpl.row}
                          onInput={(e) => setTpl({ ...tpl, row: e.currentTarget.value })}
                        />
                      ) : (
                        <input
                          class="in mono"
                          aria-label={l}
                          value={tpl[k]}
                          onInput={(e) => setTpl({ ...tpl, [k]: e.currentTarget.value })}
                        />
                      )}
                    </>
                  ))}
                </>
              )}
              {sqlOut && !ref && (
                <>
                  <label>{t('資料表名稱', 'Table name')}</label>
                  <input class="in" value={target} onInput={(e) => setTarget(e.currentTarget.value)} />
                </>
              )}
            </>
          )}
        </div>
      )}
      {state.error && <div class="note bad-t">{state.error}</div>}
    </Dlg>
  )
}
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`)

/** CSV, TSV or JSON into a table that exists or is made for it. */
export function importDialog(o: { ds: DataSource; ref?: ObjRef; catalog?: string; schema: string }): Promise<boolean | undefined> {
  return openDialog<boolean>((close) => <Import o={o} close={close} />)
}
function Import({
  o: { ds, ref, catalog, schema },
  close
}: {
  o: { ds: DataSource; ref?: ObjRef; catalog?: string; schema: string }
  close: (v?: boolean) => void
}) {
  const [file, setFile] = useState<{ name: string; text: string }>(),
    [delimiter, setDelimiter] = useState(','),
    [header, setHeader] = useState(true),
    [nul, setNul] = useState(''),
    [truncate, setTruncate] = useState(false)
  const [table, setTable] = useState<TableInfo | null>(null),
    [name, setName] = useState(''),
    [map, setMap] = useState<Record<number, string>>({}),
    [types, setTypes] = useState<Record<number, string>>({}),
    [busy, setBusy] = useState(''),
    [error, setError] = useState('')
  useEffect(() => {
    if (ref) call('tree.table', { ds: ds.id, ref }).then(setTable, failed)
  }, [])
  const json = /\.(json|jsonl|ndjson)$/i.test(file?.name ?? '')
  const parsed = useMemo((): Parsed | { error: string } | undefined => {
    if (!file) return undefined
    try {
      return json ? parseJsonRows(file.text) : parseDelimited(file.text, { delimiter, header, nullText: nul })
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [file, delimiter, header, nul])
  const data = parsed && 'rows' in parsed ? parsed : undefined,
    free = !DIALECTS[ds.kind].editStructure
  useEffect(() => {
    if (!data) return
    const cols = table?.columns.filter((c) => !c.generated) ?? [],
      guess = guessTypes(data)
    setMap(
      Object.fromEntries(
        data.header.map((h, i) => [
          i,
          ref && !free
            ? (cols.find((c) => c.name.toLowerCase() === h.toLowerCase())?.name ?? (header || json ? '' : (cols[i]?.name ?? '')))
            : h
        ])
      )
    )
    setTypes(Object.fromEntries(guess.map((g, i) => [i, typeFor(ds.kind, g)])))
  }, [data, table])
  const pick = async (f?: File) => {
    if (!f) return
    setError('')
    if (f.size > 200 * 1048576) {
      setError(t('檔案超過 200 MB', 'The file is larger than 200 MB'))
      return
    }
    const text = await f.text()
    setFile({ name: f.name, text })
    if (!/\.(json|jsonl|ndjson)$/i.test(f.name)) setDelimiter(guessDelimiter(text))
    if (!name)
      setName(
        f.name
          .replace(/\.[^.]+$/, '')
          .replace(/\W+/g, '_')
          .toLowerCase()
      )
  }
  const used = Object.entries(map)
      .filter(([, v]) => v)
      .map(([i, v]) => [Number(i), v] as const),
    dup = new Set(used.map(([, v]) => v)).size !== used.length
  const go = async () => {
    if (
      truncate &&
      !(await confirmBox({
        title: t('匯入前清空資料表？', 'Empty the table first?'),
        text: t(`${ref!.name} 現有的資料會全部刪除。`, `All rows now in ${ref!.name} will be deleted.`),
        ok: t('清空並匯入', 'Empty and import'),
        danger: true
      }))
    )
      return
    setBusy('0')
    setError('')
    const to: ObjRef = ref ?? { ...(catalog ? { catalog } : {}), ...(schema ? { schema } : {}), name, kind: 'table' }
    let id: string | undefined
    try {
      const create: TableInfo | undefined =
        ref || free
          ? undefined
          : {
              ...(schema ? { schema } : {}),
              name,
              kind: 'table',
              indexes: [],
              foreignKeys: [],
              columns: used.map(([i, n]) => ({ name: n, type: types[i]!, nullable: true }))
            }
      id = (
        await call('import.open', {
          ds: ds.id,
          ref: to,
          columns: used.map(([, n]) => n),
          ...(create ? { create } : {}),
          ...(truncate ? { truncate } : {})
        })
      ).id
      const rows = data!.rows,
        isJson = used.map(([k, n]) => kindOfType(ref ? (table?.columns.find((c) => c.name === n)?.type ?? '') : types[k]!) === 'json')
      for (let i = 0; i < rows.length; i += 1000) {
        const part = rows
          .slice(i, i + 1000)
          .map((r, n) => used.map(([k], j): Cell => (isJson[j] && data!.raw ? data!.raw[i + n]![k] : r[k]) ?? null))
        await call('import.rows', { id, rows: part })
        setBusy(`${Math.min(rows.length, i + 1000)} / ${rows.length}`)
      }
      const n = await call('import.close', { id, commit: true })
      toast(t(`已匯入 ${n} 列`, `Imported ${nRows(n)}`))
      close(true)
    } catch (e) {
      if (id) await call('import.close', { id, commit: false }).catch(() => {})
      setError((e as Error).message)
      setBusy('')
    }
  }
  const cols = table?.columns.filter((c) => !c.generated) ?? []
  return (
    <Dlg
      title={`${t('匯入', 'Import')}${ref ? ` → ${ref.name}` : ''}`}
      width={680}
      footer={
        <>
          {busy && (
            <span class="sp chk">
              <Spin />
              {busy}
            </span>
          )}
          <Btn kind="line" label={t('取消', 'Cancel')} disabled={!!busy} onClick={() => close()} />
          <Btn
            kind="go"
            label={data ? t(`匯入 ${data.rows.length} 列`, `Import ${nRows(data.rows.length)}`) : t('匯入', 'Import')}
            disabled={!data?.rows.length || !used.length || dup || !!busy || (!ref && !name)}
            onClick={go}
          />
        </>
      }
    >
      <div class="form">
        <label>{t('檔案', 'File')}</label>
        <input type="file" accept=".csv,.tsv,.txt,.json,.jsonl,.ndjson" onChange={(e) => void pick(e.currentTarget.files?.[0])} />
        {!ref && (
          <>
            <label>{t('新資料表', 'New table')}</label>
            <input class="in" value={name} onInput={(e) => setName(e.currentTarget.value)} />
          </>
        )}
        {file && !json && (
          <>
            <label>{t('分隔符號', 'Delimiter')}</label>
            <div class="row">
              <select class="sel" value={delimiter} onChange={(e) => setDelimiter(e.currentTarget.value)}>
                <option value=",">,</option>
                <option value={'\t'}>Tab</option>
                <option value=";">;</option>
                <option value="|">|</option>
              </select>
              <label class="chk">
                <input type="checkbox" checked={header} onChange={(e) => setHeader(e.currentTarget.checked)} />
                {t('第一列是標題', 'First row is a header')}
              </label>
            </div>
            <label>{t('視為 NULL', 'NULL is')}</label>
            <input class="in" value={nul} placeholder={t('空白欄位', 'an empty field')} onInput={(e) => setNul(e.currentTarget.value)} />
          </>
        )}
        {ref && DIALECTS[ds.kind].sql && ds.kind !== 'keyspaces' && (
          <>
            <label />
            <label class="chk">
              <input type="checkbox" checked={truncate} onChange={(e) => setTruncate(e.currentTarget.checked)} />
              {t('匯入前先清空資料表', 'Empty the table first')}
            </label>
          </>
        )}
      </div>
      {parsed && 'error' in parsed && <div class="note bad-t">{parsed.error}</div>}
      {data && (
        <div class="list" style={{ marginTop: 10, maxHeight: 280 }}>
          <table class="t">
            <thead>
              <tr>
                <th>{t('檔案欄位', 'File column')}</th>
                <th>{t('寫入欄位', 'Goes to')}</th>
                {!ref && !free && <th>{t('型別', 'Type')}</th>}
                <th>{t('範例', 'Sample')}</th>
              </tr>
            </thead>
            <tbody>
              {data.header.map((h, i) => (
                <tr key={i}>
                  <td>{h}</td>
                  <td>
                    {ref && !free ? (
                      <select class="sel" value={map[i] ?? ''} onChange={(e) => setMap({ ...map, [i]: e.currentTarget.value })}>
                        <option value="">{t('（略過）', '(skip)')}</option>
                        {cols.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name} · {c.type}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        class="in"
                        value={map[i] ?? ''}
                        placeholder={t('（略過）', '(skip)')}
                        onInput={(e) => setMap({ ...map, [i]: e.currentTarget.value })}
                      />
                    )}
                  </td>
                  {!ref && !free && (
                    <td>
                      <input class="in mono" value={types[i] ?? ''} onInput={(e) => setTypes({ ...types, [i]: e.currentTarget.value })} />
                    </td>
                  )}
                  <td class="mono dim">
                    {data.rows
                      .slice(0, 3)
                      .map((r) => String(r[i] ?? 'NULL').slice(0, 24))
                      .join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dup && <div class="note bad-t">{t('有兩個欄位寫入同一處', 'Two columns go to the same place')}</div>}
      {error && <div class="note bad-t">{error}</div>}
    </Dlg>
  )
}

export function copyTableDialog(ds: DataSource, ref: ObjRef): Promise<unknown> {
  return openDialog((close) => <CopyTable ds={ds} from={ref} close={() => close()} />)
}
function CopyTable({ ds, from, close }: { ds: DataSource; from: ObjRef; close: () => void }) {
  const targets = useCell(sources).filter((s) => !s.readOnly && s.kind !== 'redis'),
    [to, setTo] = useState(targets.find((s) => s.id !== ds.id)?.id ?? targets[0]?.id ?? ''),
    [schemas, setSchemas] = useState<string[]>([]),
    [schema, setSchema] = useState(''),
    [name, setName] = useState(from.name),
    [create, setCreate] = useState(true),
    [busy, setBusy] = useState(''),
    [error, setError] = useState(''),
    [job, setJob] = useState('')
  const target = targets.find((s) => s.id === to)
  useEffect(() => {
    setSchemas([])
    setError('')
    if (to)
      call('tree.schemas', { ds: to }).then(
        (l) => {
          const d = DIALECTS[target!.kind],
            v = l.filter((s) => !d.systemSchemas?.test(s.name))
          setSchemas(v.map((s) => s.name))
          setSchema((v.find((s) => s.current) ?? v.find((s) => s.name === d.defaultSchema) ?? v[0])?.name ?? '')
        },
        (e) => setError(e.message)
      )
  }, [to])
  const go = async () => {
    setBusy('0')
    setError('')
    try {
      const id = await call('copy.start', {
        from: { ds: ds.id, ref: from },
        to: {
          ds: to,
          ref: {
            ...(schema ? { schema } : {}),
            name,
            kind: target!.kind === 'mongodb' || target!.kind === 'couchbase' ? 'collection' : 'table'
          }
        },
        create
      })
      setJob(id)
      const r = await runJob<{ rows: number }>(id, (s) => setBusy(s.progress ?? '0'))
      toast(t(`已複製 ${r.rows} 列到 ${target!.name}`, `Copied ${nRows(r.rows)} to ${target!.name}`))
      close()
    } catch (e) {
      setError((e as Error).message)
      setBusy('')
    }
  }
  return (
    <Dlg
      title={`${t('複製資料表', 'Copy table')} ${from.name}`}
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
          <Btn kind="go" label={t('複製', 'Copy')} disabled={!!busy || !name || !target} onClick={go} />
        </>
      }
    >
      <div class="form">
        <label>{t('目標資料來源', 'Target')}</label>
        <select class="sel" style={{ maxWidth: 'none' }} value={to} onChange={(e) => setTo(e.currentTarget.value)}>
          {targets.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {schemas.length > 0 && schemas[0] !== '' && (
          <>
            <label>Schema</label>
            <select class="sel" style={{ maxWidth: 'none' }} value={schema} onChange={(e) => setSchema(e.currentTarget.value)}>
              {schemas.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </>
        )}
        <label>{t('資料表名稱', 'Table name')}</label>
        <input class="in" value={name} onInput={(e) => setName(e.currentTarget.value)} />
        {target && DIALECTS[target.kind].editStructure && (
          <>
            <label />
            <label class="chk">
              <input type="checkbox" checked={create} onChange={(e) => setCreate(e.currentTarget.checked)} />
              {t('建立新資料表（型別自動對應，不含索引與外鍵）', 'Create the table (nearest types, no indexes or foreign keys)')}
            </label>
          </>
        )}
      </div>
      {error && <div class="note bad-t">{error}</div>}
    </Dlg>
  )
}
