import type { ExportFormat } from '../shared/types.ts'
import type { Template } from '../shared/formats.ts'
import { host } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, Hint, type MenuItem, openDialog, openMenu } from './kit.tsx'
import { Cell_, useCell } from './store.ts'
import { useState } from 'preact/hooks'

/** What copying gives: a format of a file, or the bare text with tabs. */
export type CopyFormat = Exclude<ExportFormat, 'xlsx'> | 'text'
/** How rows are written, wherever they are copied or exported. */
export interface Output {
  format: CopyFormat | 'xlsx'
  header: boolean
  delimiter: string
  nullText: string
  /** Leaves numbers the table gives itself out of INSERT. */
  skipAuto: boolean
  template: Template & { ext: string }
}
export const output = new Cell_<Output>({
  format: 'text',
  header: true,
  delimiter: ',',
  nullText: '',
  skipAuto: false,
  template: { ext: 'txt', head: '', row: '${#}. …', between: '\\n', foot: '\\n' }
})
export async function loadOutput(): Promise<void> {
  const [o, was] = await Promise.all([host.storage.get('output'), host.storage.get('template')])
  output.update((d) => ({ ...d, ...(was ? { template: { ...d.template, ...(was as object) } } : {}), ...(o as Partial<Output> | null) }))
}
export function setOutput(p: Partial<Output>): void {
  output.update((o) => ({ ...o, ...p }))
  void host.storage.set('output', output.value).catch(() => {})
}

/** Name, file ending and type; the groups of the menu. */
const GROUPS: [ExportFormat, string, string, string][][] = [
  [
    ['csv', 'CSV', 'csv', 'text/csv'],
    ['tsv', 'TSV', 'tsv', 'text/tab-separated-values'],
    ['xlsx', 'Excel (.xlsx)', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
  ],
  [
    ['sql-insert', t('INSERT，多列一句', 'INSERT, many rows each'), 'sql', 'application/sql'],
    ['sql-rows', t('INSERT，每列一句', 'INSERT, one row each'), 'sql', 'application/sql'],
    ['sql-update', 'UPDATE', 'sql', 'application/sql'],
    ['sql-where', t('WHERE 條件', 'WHERE condition'), 'sql', 'application/sql'],
    ['list', t('值清單', 'List of values'), 'txt', 'text/plain']
  ],
  [
    ['json', 'JSON', 'json', 'application/json'],
    ['ndjson', 'JSON Lines', 'jsonl', 'application/x-ndjson'],
    ['xml', 'XML', 'xml', 'application/xml'],
    ['pandas', t('Python（pandas）', 'Python (pandas)'), 'py', 'text/x-python']
  ],
  [
    ['markdown', 'Markdown', 'md', 'text/markdown'],
    ['table', t('對齊的文字表格', 'Aligned text table'), 'txt', 'text/plain'],
    ['html', 'HTML', 'html', 'text/html'],
    ['template', t('自訂範本', 'Your own template'), 'txt', 'text/plain']
  ]
]
export const FORMATS = GROUPS.flat()
const TEXT = t('文字（Tab 分隔）', 'Text with tabs')
export const nameOf = (f: Output['format']): string => (f === 'text' ? TEXT : FORMATS.find((x) => x[0] === f)![1])

/** Every format to copy in. `key`: whether the rows have one, which UPDATE needs. */
export function copyItems(key: boolean, run: (f: CopyFormat) => unknown, now?: Output['format']): MenuItem[] {
  const item = (f: CopyFormat): MenuItem => ({
    label: nameOf(f),
    icon: f === now ? 'check' : '',
    disabled: f === 'sql-update' && !key,
    run: () => run(f)
  })
  return [item('text'), null, ...GROUPS.flatMap((g) => [...g.flatMap(([f]) => (f === 'xlsx' ? [] : [item(f)])), null])]
}
/** Chooses what copying gives, and what an export starts with. */
export function FormatPick({ canUpdate, onExport }: { canUpdate: boolean; onExport?: (() => unknown) | undefined }) {
  const o = useCell(output)
  return (
    <Btn
      icon="copy"
      label={
        <>
          <span class="fmt">{nameOf(o.format)}</span> ▾
        </>
      }
      title={t('複製與匯出的格式', 'Format for copying and exporting')}
      onClick={(e) =>
        openMenu(
          e,
          [
            ...copyItems(canUpdate, (format) => setOutput({ format }), o.format),
            { label: t('格式設定…', 'Format options…'), icon: 'gear', run: () => openDialog((close) => <Options close={() => close()} />) },
            ...(onExport ? [{ label: t('匯出選取的列…', 'Export the selection…'), icon: 'save', run: onExport }] : [])
          ],
          e.currentTarget
        )
      }
    />
  )
}
function Options({ close }: { close: () => void }) {
  const [o, set] = useState(output.value)
  return (
    <Dlg
      title={t('格式設定', 'Format options')}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
          <Btn
            kind="go"
            label={t('儲存', 'Save')}
            onClick={() => {
              setOutput(o)
              close()
            }}
          />
        </>
      }
    >
      <div class="form">
        <Fields o={o} set={(p) => set({ ...o, ...p })} />
      </div>
    </Dlg>
  )
}
/** The options of one format, or of all. */
export function Fields({ o, set, only }: { o: Output; set: (p: Partial<Output>) => void; only?: Output['format'] }) {
  const is = (...l: string[]) => !only || l.includes(only)
  return (
    <>
      {is('csv') && (
        <>
          <label>{t('CSV 分隔符號', 'CSV separator')}</label>
          <select class="sel" value={o.delimiter} onChange={(e) => set({ delimiter: e.currentTarget.value })}>
            <option value=",">{t('逗號 ,', 'Comma ,')}</option>
            <option value=";">{t('分號 ;', 'Semicolon ;')}</option>
            <option value="|">{t('直線 |', 'Pipe |')}</option>
          </select>
        </>
      )}
      {is('csv', 'tsv') && (
        <>
          <label>{t('標題列', 'Header row')}</label>
          <label class="chk">
            <input type="checkbox" checked={o.header} onChange={(e) => set({ header: e.currentTarget.checked })} />
            {t('CSV、TSV 包含欄位名稱', 'Column names in CSV and TSV')}
          </label>
          <label>{t('NULL 寫成', 'NULL as')}</label>
          <input class="in" value={o.nullText} placeholder={t('空白', 'empty')} onInput={(e) => set({ nullText: e.currentTarget.value })} />
        </>
      )}
      {is('sql-insert', 'sql-rows') && (
        <>
          <label>INSERT</label>
          <label class="chk">
            <input type="checkbox" checked={o.skipAuto} onChange={(e) => set({ skipAuto: e.currentTarget.checked })} />
            {t('略過自動編號的欄位', 'Leave out auto-numbered columns')}
          </label>
        </>
      )}
      {is('template') &&
        (
          [
            ['head', t('範本開頭', 'Template: start')],
            ['row', t('每一列', 'Each row')],
            ['between', t('列之間', 'Between rows')],
            ['foot', t('結尾', 'End')],
            ['ext', t('副檔名', 'File extension')]
          ] as const
        ).map(([k, l]) => {
          const p = {
            class: 'in mono',
            'aria-label': l,
            value: o.template[k],
            onInput: (e: { currentTarget: { value: string } }) => set({ template: { ...o.template, [k]: e.currentTarget.value } })
          }
          return (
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
              {k === 'row' ? <textarea rows={3} {...p} /> : <input {...p} />}
            </>
          )
        })}
    </>
  )
}
