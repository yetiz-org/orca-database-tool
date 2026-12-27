import type { Cell, Column, DataSource, RowChange } from '../shared/types.ts'
import { t } from './i18n.ts'
import { byName, confirmBox } from './kit.tsx'

export type Val = Cell | { default: true }
/** Changes to a page of rows that were not submitted; a row goes by its place. */
export interface Edits {
  changed: Map<number, Record<string, Val>>
  deleted: Set<number>
  added: Record<string, Val>[]
}
export const none = (): Edits => ({ changed: new Map(), deleted: new Set(), added: [] })
/** To be kept outside of the page. */
export const freeze = (e: Edits) => ({ changed: [...e.changed], deleted: [...e.deleted], added: e.added })
export type Frozen = ReturnType<typeof freeze>
export const thaw = (x: Frozen): Edits => ({ changed: new Map(x.changed), deleted: new Set(x.deleted), added: x.added })
export const count = (e: Edits): number => e.added.length + e.deleted.size + [...e.changed.keys()].filter((r) => !e.deleted.has(r)).length
export const copyOf = (e: Edits): Edits => ({
  changed: new Map([...e.changed].map(([k, v]) => [k, { ...v }])),
  deleted: new Set(e.deleted),
  added: e.added.map((a) => ({ ...a }))
})
/** What a cell shows: the edit, or what was there. */
export const cellOf = (v: Val | undefined, old: Cell): Cell => (v === undefined ? old : v !== null && typeof v === 'object' ? 'DEFAULT' : v)
/** Takes a value for a cell of a row that is there. Back at what it was, it is no edit; of a shortened value that is not known. */
export function put(e: Edits, r: number, c: Column, v: Val, old: Cell, cut: boolean): void {
  const same = v === old || (v !== null && typeof v !== 'object' && old !== null && String(v) === String(old) && !cut),
    now = e.changed.get(r) ?? {}
  if (same) delete now[c.name]
  else now[c.name] = v
  if (Object.keys(now).length) e.changed.set(r, now)
  else e.changed.delete(r)
}
/** In the order they are to run. */
export const changesOf = (e: Edits, keyOf: (r: number) => Record<string, Cell>): RowChange[] => [
  ...[...e.deleted].map((r): RowChange => ({ type: 'delete', key: keyOf(r) })),
  ...[...e.changed].filter(([r]) => !e.deleted.has(r)).map(([r, values]): RowChange => ({ type: 'update', key: keyOf(r), values })),
  ...e.added.map((values): RowChange => ({ type: 'insert', values }))
]
/** Shows the SQL and how many rows it is about. */
export function askToSubmit(ds: DataSource, table: string, changes: RowChange[], sql: string[]): Promise<boolean> {
  const of = (type: RowChange['type']) => changes.filter((c) => c.type === type).length,
    gone = of('delete') > 0
  return confirmBox({
    title: t('送出 {0} 個變更到 {1}？', 'Submit {0} change(s) to {1}?', changes.length, table),
    text: [
      of('insert') && t('新增 {0} 列', '{0} row(s) added', of('insert')),
      of('update') && t('修改 {0} 列', '{0} changed', of('update')),
      gone && t('刪除 {0} 列', '{0} deleted', of('delete'))
    ]
      .filter(Boolean)
      .join(t('、', ', ')),
    sql: sql.join(';\n'),
    ok: t('送出', 'Submit'),
    danger: gone,
    enter: !gone && !ds.careful,
    ...byName(ds, gone)
  })
}
export const discard = (n: number): Promise<boolean> =>
  confirmBox({
    title: t('捨棄未送出的變更？', 'Discard unsaved changes?'),
    text: t('有 {0} 個變更尚未送出。', '{0} change(s) were not submitted.', n),
    ok: t('捨棄', 'Discard'),
    danger: true
  })
