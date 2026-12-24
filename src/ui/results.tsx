import { useMemo, useState } from 'preact/hooks'
import { type RowPair, diffRows, pairColumns } from '../shared/rowdiff.ts'
import type { Cell, Column } from '../shared/types.ts'
import { Grid } from './grid.tsx'
import { t } from './i18n.ts'
import { Btn, Dlg, openDialog } from './kit.tsx'

export interface Side {
  title: string
  columns: Column[]
  rows: Cell[][]
  cut: boolean
}
/** What two results do not have in common. Columns meet by name, in any order. */
export function resultsDialog(a: Side, b: Side): Promise<unknown> {
  return openDialog((close) => <Results a={a} b={b} close={() => close()} />)
}
function Results({ a, b, close }: { a: Side; b: Side; close: () => void }) {
  const { pairs, alone } = useMemo(
      () =>
        pairColumns(
          a.columns.map((c) => c.name),
          b.columns.map((c) => c.name)
        ),
      []
    ),
    columns = pairs.map(([i]) => a.columns[i]!),
    nth = (i: number) => {
      const n = columns.slice(0, i).filter((c) => c.name === columns[i]!.name).length
      return n ? `${columns[i]!.name} (${n + 1})` : columns[i]!.name
    }
  const [key, setKey] = useState(-1)
  const diff = useMemo(
    () =>
      diffRows(
        a.rows.map((r) => pairs.map(([i]) => r[i] ?? null)),
        b.rows.map((r) => pairs.map(([, j]) => r[j] ?? null)),
        key < 0 ? [] : [key]
      ),
    [key]
  )
  const word = (p: RowPair) =>
      p.status === 'changed'
        ? t('不同', 'Changed')
        : t(`只在「${(p.status === 'only-a' ? a : b).title}」`, `Only in ${(p.status === 'only-a' ? a : b).title}`),
    cell = (p: RowPair, i: number): Cell => (p.at?.includes(i) ? `${p.a![i] ?? 'NULL'} → ${p.b![i] ?? 'NULL'}` : ((p.a ?? p.b)![i] ?? null))
  return (
    <Dlg
      title={`${a.title} ↔ ${b.title}`}
      width={860}
      footer={
        <>
          <span class="sp dim">
            {diff.length
              ? t(`${diff.length.toLocaleString()} 列不同`, `${diff.length.toLocaleString()} rows differ`)
              : t('內容相同', 'The same')}
            {(a.cut || b.cut) && ` · ${t('只比較已取得的資料列', 'only the rows that were read')}`}
            {alone.length > 0 && ` · ${t('只有一邊有，未比較：', 'only on one side, not compared: ')}${alone.slice(0, 5).join(', ')}`}
          </span>
          <Btn kind="line" label={t('關閉', 'Close')} onClick={close} />
        </>
      }
    >
      {!pairs.length ? (
        <p>{t('兩個結果沒有同名的欄位，無法比較。', 'These results have no column in common.')}</p>
      ) : (
        <>
          <label class="chk" style={{ marginBottom: 8 }}>
            {t('以欄位對應資料列', 'Match rows by')}
            <select
              class="sel"
              aria-label={t('以欄位對應資料列', 'Match rows by')}
              value={key}
              onChange={(e) => setKey(Number(e.currentTarget.value))}
            >
              <option value={-1}>{t('整列內容', 'the whole row')}</option>
              {columns.map((_, i) => (
                <option key={i} value={i}>
                  {nth(i)}
                </option>
              ))}
            </select>
          </label>
          <div class="col" style={{ height: 380 }}>
            <Grid
              key={key}
              columns={[{ name: t('狀態', 'Status'), type: '', kind: 'text' }, ...columns]}
              count={diff.length}
              row={(r) => diff[r] && [word(diff[r]!), ...columns.map((_, i) => cell(diff[r]!, i))]}
              rowClass={(r) => (diff[r]?.status === 'only-b' ? 'new' : '')}
            />
          </div>
        </>
      )}
    </Dlg>
  )
}
