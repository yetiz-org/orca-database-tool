import { useEffect, useState } from 'preact/hooks'
import { baseId, idAt } from '../shared/places.ts'
import type { DataSource, Marks, ObjRef, SavedQuery } from '../shared/types.ts'
import { call, host } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, type MenuItem, confirmBox, openDialog, openMenu, promptBox } from './kit.tsx'
import { Cell_, type Tab, exit, failed, here, openConsole, setDoc, sourceOf, toast, uid, useCell } from './store.ts'

/** Tables that were pinned or opened lately, and queries that have a name; on this computer. */
export const marks = new Cell_<Marks>({ pins: [], recent: [], queries: [] })
export const readMarks = (): Promise<void> => call('marks.get').then((m) => marks.set(m))
host.plugin.on('marks', () => void readMarks().catch(() => {}))

const same = (a: ObjRef, b: ObjRef) =>
  a.name === b.name &&
  a.kind === b.kind &&
  (a.schema ?? '') === (b.schema ?? '') &&
  (a.catalog ?? '') === (b.catalog ?? '') &&
  (a.detail ?? '') === (b.detail ?? '')
export const pinned = (ds: DataSource, ref: ObjRef): boolean => marks.value.pins.some((x) => x.ds === baseId(ds.id) && same(x.ref, ref))
export const pinItem = (ds: DataSource, ref: ObjRef): MenuItem => {
  const on = pinned(ds, ref)
  return {
    label: on ? t('取消釘選', 'Unpin') : t('釘選', 'Pin'),
    icon: 'star',
    run: () => call('marks.pin', { ds: ds.id, ref, on: !on }).then((m) => marks.set(m))
  }
}
/** The connection an entry is of, as used from here; none when it is of another project or gone. */
export const placeOf = (id: string | undefined): DataSource | undefined => {
  const s = id ? sourceOf(idAt(id, exit.value.place)) : undefined
  return s && here(s) ? s : undefined
}

export async function saveQuery(tab: Extract<Tab, { kind: 'console' }>, ds: DataSource | undefined): Promise<void> {
  const was = marks.value.queries.find((q) => q.id === tab.query),
    name = (
      await promptBox({
        title: t('儲存查詢', 'Save the query'),
        label: t('名稱', 'Name'),
        value: was?.name ?? tab.title,
        ok: t('儲存', 'Save')
      })
    )?.trim()
  if (!name) return
  const twin = marks.value.queries.find((q) => q.name === name)
  if (
    twin &&
    twin !== was &&
    !(await confirmBox({
      title: t('取代「{0}」？', 'Replace “{0}”?', name),
      text: t('已經有同名的查詢。', 'There is a query of this name already.'),
      sql: twin.sql,
      ok: t('取代', 'Replace'),
      danger: true
    }))
  )
    return
  const q: SavedQuery = {
    id: twin?.id ?? (was?.name === name ? was.id : uid()),
    name,
    sql: tab.sql,
    ...(ds ? { ds: baseId(ds.id) } : {}),
    ...(tab.catalog ? { catalog: tab.catalog } : {}),
    ...(tab.schema ? { schema: tab.schema } : {}),
    at: Date.now()
  }
  marks.set(await call('marks.query', { query: q }))
  // It may have been typed on meanwhile.
  setDoc((d) => ({
    ...d,
    tabs: d.tabs.map((x) =>
      x.id === tab.id && x.kind === 'console'
        ? { ...x, query: q.id, title: name, ...(x.sql === tab.sql ? { safe: true as const } : {}) }
        : x
    )
  }))
  toast(t('已儲存查詢', 'Query saved'))
}
export function openQuery(q: SavedQuery): void {
  const s = placeOf(q.ds)
  if (q.ds && !s)
    toast(t('這個查詢的連線不在這個專案，請先選擇連線', 'The connection of this query is not in this project; choose one first'), 'warn')
  openConsole(s, {
    sql: q.sql,
    title: q.name,
    query: q.id,
    ...(s && q.catalog ? { catalog: q.catalog } : {}),
    ...(s && q.schema ? { schema: q.schema } : {})
  })
}

export const queriesDialog = (): Promise<unknown> => openDialog((close) => <Queries close={() => close()} />)
function Queries({ close }: { close: () => void }) {
  const all = useCell(marks).queries,
    [find, setFind] = useState(''),
    want = find.trim().toLowerCase(),
    list = all.filter((q) => !want || `${q.name}\n${q.sql}`.toLowerCase().includes(want)).sort((a, b) => a.name.localeCompare(b.name))
  useEffect(() => void readMarks().catch(failed), [])
  const go = (q: SavedQuery) => {
      close()
      openQuery(q)
    },
    rename = async (q: SavedQuery) => {
      const name = (
        await promptBox({ title: t('重新命名', 'Rename'), label: t('新名稱', 'New name'), value: q.name, ok: t('套用', 'Apply') })
      )?.trim()
      if (!name || name === q.name) return
      if (marks.value.queries.some((x) => x.name === name))
        return toast(t('已經有同名的查詢。', 'There is a query of this name already.'), 'warn')
      marks.set(await call('marks.query', { query: { ...q, name } }))
    },
    drop = async (q: SavedQuery) => {
      if (
        await confirmBox({
          title: t('刪除查詢「{0}」？', 'Delete the query “{0}”?', q.name),
          sql: q.sql,
          ok: t('刪除', 'Delete'),
          danger: true
        })
      )
        marks.set(await call('marks.query', { query: q, gone: true }))
    }
  return (
    <Dlg title={t('已存查詢', 'Saved queries')} width={620} footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={close} />}>
      <input
        class="in"
        autofocus
        style={{ width: '100%', marginBottom: 8 }}
        placeholder={t('以名稱或 SQL 尋找', 'Find by name or SQL')}
        aria-label={t('以名稱或 SQL 尋找', 'Find by name or SQL')}
        value={find}
        onInput={(e) => setFind(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.isComposing && list[0]) go(list[0])
        }}
      />
      {!list.length ? (
        <p class="dim">
          {all.length
            ? t('沒有找到', 'Nothing found')
            : t(
                '還沒有已存查詢。在主控台的 ⋯ 選單選「儲存查詢…」。',
                'No saved queries yet. Choose “Save the query…” in the ⋯ menu of a console.'
              )}
        </p>
      ) : (
        <div class="list">
          <table class="t">
            <tbody>
              {list.map((q) => (
                <tr
                  key={q.id}
                  onDblClick={() => go(q)}
                  onContextMenu={(e) =>
                    openMenu(e, [
                      { label: t('在主控台開啟', 'Open in console'), icon: 'term', run: () => go(q) },
                      { label: t('重新命名…', 'Rename…'), icon: 'edit', run: () => rename(q) },
                      null,
                      { label: t('刪除…', 'Delete…'), icon: 'trash', danger: true, run: () => drop(q) }
                    ])
                  }
                >
                  <td>
                    <button type="button" class="link" onClick={() => go(q)}>
                      {q.name}
                    </button>
                    <div class="dim">{placeOf(q.ds)?.name ?? (q.ds ? t('其他專案的連線', 'a connection of another project') : '')}</div>
                  </td>
                  <td class="mono" title={q.sql.slice(0, 2000)}>
                    {q.sql.replace(/\s+/g, ' ').slice(0, 90)}
                  </td>
                  <td>
                    <span class="chk">
                      <Btn icon="edit" title={t('重新命名…', 'Rename…')} onClick={() => void rename(q).catch(failed)} />
                      <Btn icon="trash" title={t('刪除…', 'Delete…')} onClick={() => void drop(q).catch(failed)} />
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dlg>
  )
}
