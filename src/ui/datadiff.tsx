import { useEffect, useState } from 'preact/hooks'
import { DIALECTS, isCql } from '../shared/dialects.ts'
import type { Cell, Column, DataSource, ObjRef } from '../shared/types.ts'
import type { DiffRow, DiffStatus } from '../worker/datadiff.ts'
import { call, runJob } from './api.ts'
import { Grid } from './grid.tsx'
import { num, t } from './i18n.ts'
import { Btn, Icon, Spin, byName, confirmBox } from './kit.tsx'
import { failed, openConsole, sourceOf, toast } from './store.ts'
import { Pick, type Side } from './tools.tsx'

interface Summary {
  id: string
  columns: Column[]
  key: string[]
  same: number
  added: number
  changed: number
  removed: number
  skipped: string[]
}
const comparable = (s: DataSource) => DIALECTS[s.kind].sql && !isCql(s.kind) && !['dynamodb', 'couchbase'].includes(s.kind)
function Table({ side, value, set }: { side: Side; value: string; set: (s: string) => void }) {
  const [list, setList] = useState<string[]>([])
  useEffect(() => {
    setList([])
    if (side.ds && side.schema)
      call('tree.objects', { ds: side.ds, ...(side.catalog ? { catalog: side.catalog } : {}), schema: side.schema }).then(
        (l) => setList(l.filter((x) => /^(table|view|matview)$/.test(x.kind)).map((x) => x.name)),
        failed
      )
  }, [side.ds, side.catalog, side.schema])
  return (
    <select class="sel" aria-label={t('資料表', 'Table')} value={value} onChange={(e) => set(e.currentTarget.value)}>
      <option value="">{t('資料表…', 'Table…')}</option>
      {list.map((x) => (
        <option key={x}>{x}</option>
      ))}
    </select>
  )
}
/** Rows of two tables side by side, and the SQL that makes one like the other. */
export function DataCompare() {
  const none: Side = { ds: '', catalog: '', schema: '' },
    [a, setA] = useState(none),
    [b, setB] = useState(none),
    [ta, setTa] = useState(''),
    [tb, setTb] = useState(''),
    [key, setKey] = useState(''),
    [where, setWhere] = useState('')
  const [job, setJob] = useState(''),
    [progress, setProgress] = useState(''),
    [sum, setSum] = useState<Summary>(),
    [only, setOnly] = useState<DiffStatus[]>(['added', 'changed', 'removed']),
    [rows, setRows] = useState<DiffRow[]>([]),
    [total, setTotal] = useState(0),
    [at, setAt] = useState(0),
    PAGE = 500
  const ref = (s: Side, name: string): ObjRef => ({
      ...(s.catalog ? { catalog: s.catalog } : {}),
      ...(s.schema ? { schema: s.schema } : {}),
      name,
      kind: 'table'
    }),
    target = sourceOf(b.ds)
  const follow = async <T,>(id: string) => {
    setJob(id)
    setProgress('')
    try {
      return await runJob<T>(id, (s) => setProgress(s.progress ?? ''))
    } finally {
      setJob('')
    }
  }
  const go = async () => {
    setSum(undefined)
    setRows([])
    setAt(0)
    try {
      const f = where.trim() ? { where: where.trim() } : {}
      setSum(
        await follow<Summary>(
          await call('datadiff.start', {
            from: { ds: a.ds, ref: ref(a, ta), ...f },
            to: { ds: b.ds, ref: ref(b, tb), ...f },
            ...(key.trim()
              ? {
                  key: key
                    .split(',')
                    .map((x) => x.trim())
                    .filter(Boolean)
                }
              : {})
          })
        )
      )
    } catch (e) {
      failed(e)
    }
  }
  useEffect(() => {
    let on = true
    if (sum)
      call('datadiff.page', { id: sum.id, only, offset: at, limit: PAGE }).then((r) => {
        if (on) {
          setRows(r.rows)
          setTotal(r.total)
        }
      }, failed)
    return () => {
      on = false
    }
  }, [sum, only, at])
  const apply = async () => {
    const gone = only.includes('removed') && sum!.removed > 0
    try {
      const s = await call('datadiff.sql', { id: sum!.id, only, limit: 100 })
      if (
        !(await confirmBox({
          ...byName(target, gone),
          title: t('套用 {0} 個變更到 {1} · {2}？', 'Apply {0} change(s) to {1} · {2}?', s.total, target!.name, tb),
          sql:
            s.sql.join(';\n') +
            ';' +
            (s.total > s.sql.length ? `\n-- … ${t('{0} 個未顯示', '{0} more statements', s.total - s.sql.length)}` : ''),
          ok: t('套用', 'Apply'),
          danger: gone
        }))
      )
        return
      const r = await follow<{ changes: number }>(await call('datadiff.apply', { id: sum!.id, only }))
      toast(t('已套用 {0} 個變更', 'Applied {0} change(s)', r.changes))
      await go()
    } catch (e) {
      failed(e)
    }
  }
  const LABEL: Record<DiffStatus, [string, string]> = {
      added: [t('要新增', 'To add'), 'good-t'],
      changed: [t('不同', 'Changed'), 'warn-t'],
      removed: [t('多出', 'Extra'), 'bad-t']
    },
    columns: Column[] = sum ? [{ name: t('狀態', 'Status'), type: '', kind: 'text' }, ...sum.columns] : []
  const cell = (r: DiffRow, i: number): Cell =>
    r.status === 'changed' && r.at!.includes(i) ? `${r.b![i] ?? 'NULL'} → ${r.a![i] ?? 'NULL'}` : ((r.a ?? r.b)![i] ?? null)
  return (
    <>
      <div class="bar">
        <Pick
          label={t('以', 'Make')}
          v={b}
          set={(s) => {
            setB(s)
            setTb('')
          }}
          accept={comparable}
        />
        <Table side={b} value={tb} set={setTb} />
        <Icon n="right" />
        <Pick
          label={t('變成與它相同：', 'match')}
          v={a}
          set={(s) => {
            setA(s)
            setTa('')
          }}
          accept={comparable}
        />
        <Table side={a} value={ta} set={setTa} />
        {job ? (
          <Btn icon="stop" label={t('停止', 'Stop')} onClick={() => call('job.cancel', { id: job }).catch(failed)} />
        ) : (
          <Btn kind="go" label={t('比較', 'Compare')} disabled={!ta || !tb} onClick={go} />
        )}
        {job && (
          <span class="chk dim">
            <Spin />
            {progress}
          </span>
        )}
      </div>
      <div class="filter">
        <label>
          {t('比對欄位', 'Key')}
          <input
            value={key}
            placeholder={t('留空則用主鍵，多個欄位以逗號分隔', 'empty: the primary key; separate columns with commas')}
            spellcheck={false}
            onInput={(e) => setKey(e.currentTarget.value)}
          />
        </label>
        <label>
          WHERE
          <input value={where} spellcheck={false} onInput={(e) => setWhere(e.currentTarget.value)} />
        </label>
      </div>
      {!sum ? (
        <div class="empty">
          <p>
            {t(
              '選擇兩張資料表，逐列比較資料，並可讓左邊變成與右邊相同。兩邊可以是不同種類的資料庫。',
              'Pick two tables to compare row by row, and make the left one match the right. They can be in different kinds of database.'
            )}
          </p>
        </div>
      ) : (
        <>
          <div class="sub">
            {(['added', 'changed', 'removed'] as const).map((s) => (
              <label class="chk" key={s} style={{ padding: '4px 10px' }}>
                <input
                  type="checkbox"
                  checked={only.includes(s)}
                  onChange={(e) => {
                    setAt(0)
                    setOnly(e.currentTarget.checked ? [...only, s] : only.filter((x) => x !== s))
                  }}
                />
                <span class={LABEL[s][1]}>
                  {LABEL[s][0]} {num(sum[s])}
                </span>
              </label>
            ))}
            <span class="chk dim">
              {t('相同', 'Same')} {num(sum.same)}
            </span>
          </div>
          {total ? (
            <Grid
              key={`${sum.id}${only.join()}${at}`}
              columns={columns}
              count={rows.length}
              row={(r) => rows[r] && [LABEL[rows[r]!.status][0], ...sum.columns.map((_, i) => cell(rows[r]!, i))]}
              keyColumns={sum.key}
              rowNumber={(r) => String(at + r + 1)}
              rowClass={(r) => (rows[r]?.status === 'added' ? 'new' : rows[r]?.status === 'removed' ? 'gone' : '')}
              cellClass={(r, c) => (c > 0 && rows[r]?.at?.includes(c - 1) ? 'chg' : '')}
            />
          ) : (
            <div class="empty">
              <p>
                {sum.added + sum.changed + sum.removed
                  ? t('沒有選取任何種類', 'No kind is selected')
                  : t('兩邊資料相同', 'Both sides hold the same data')}
              </p>
            </div>
          )}
          <div class="status">
            {total > PAGE && (
              <>
                <Btn label="‹" title={t('上一頁', 'Previous page')} disabled={!at} onClick={() => setAt(at - PAGE)} />
                <span>
                  {at + 1}–{at + rows.length} / {num(total)}
                </span>
                <Btn label="›" title={t('下一頁', 'Next page')} disabled={at + PAGE >= total} onClick={() => setAt(at + PAGE)} />
              </>
            )}
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {t('比對欄位', 'Key')} {sum.key.join(', ')}
              {sum.skipped.length > 0 && (
                <span class="warn-t">
                  {' '}
                  · {t('只在一邊、未比較的欄位', 'Only on one side, not compared')}: {sum.skipped.join(', ')}
                </span>
              )}
            </span>
            <Btn
              label={t('放到主控台', 'To console')}
              disabled={!total}
              onClick={async () => {
                try {
                  const s = await call('datadiff.sql', { id: sum.id, only, limit: 2000 })
                  openConsole(target, {
                    sql: s.sql.join(';\n') + ';',
                    ...(b.catalog ? { catalog: b.catalog } : {}),
                    ...(b.schema ? { schema: b.schema } : {})
                  })
                  if (s.total > s.sql.length)
                    toast(
                      t(
                        '只放入前 {0} 個敘述，共 {1} 個；全部套用請用「套用」',
                        'Only the first {0} of {1} statements; use Apply for all',
                        s.sql.length,
                        s.total
                      ),
                      'warn'
                    )
                } catch (e) {
                  failed(e)
                }
              }}
            />
            <Btn kind="go" label={t('套用…', 'Apply…')} disabled={!total || !!target?.readOnly || !!job} onClick={apply} />
          </div>
        </>
      )}
    </>
  )
}
