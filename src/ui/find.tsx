import { useEffect, useMemo, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import type { DataSource, ObjRef } from '../shared/types.ts'
import { call } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, openDialog } from './kit.tsx'
import { openData, openDdl } from './store.ts'

const DATA = new Set(['table', 'view', 'matview', 'collection', 'key'])
/** Any object of a data source by name, whether the explorer has read it or not. */
export function findDialog(ds: DataSource, catalog?: string): Promise<unknown> {
  return openDialog((close) => <Find ds={ds} {...(catalog ? { catalog } : {})} close={() => close()} />)
}
function Find({ ds, catalog, close }: { ds: DataSource; catalog?: string; close: () => void }) {
  const [q, setQ] = useState(''),
    [all, setAll] = useState<ObjRef[]>([]),
    [busy, setBusy] = useState(true),
    [at, setAt] = useState(0),
    [error, setError] = useState('')
  useEffect(() => {
    let on = true
    const base = { ds: ds.id, ...(catalog ? { catalog } : {}) }
    void (async () => {
      try {
        const d = DIALECTS[ds.kind],
          schemas = (await call('tree.schemas', base))
            .filter((s) => !d.systemSchemas?.test(s.name))
            .sort((a, b) => Number(b.current) - Number(a.current)),
          bad: string[] = []
        for (const s of schemas) {
          if (!on) return
          try {
            const l = await call('tree.objects', { ...base, schema: s.name })
            if (on)
              setAll((x) => [
                ...x,
                ...l.map((o): ObjRef => ({
                  ...(catalog ? { catalog } : {}),
                  ...(s.name ? { schema: s.name } : {}),
                  name: o.name,
                  kind: o.kind,
                  ...(o.detail ? { detail: o.detail } : {})
                }))
              ])
          } catch {
            bad.push(s.name)
          }
        }
        if (on && bad.length) setError(`${t('讀不到', 'Could not read')} ${bad.slice(0, 5).join(', ')}`)
      } catch (e) {
        if (on) setError((e as Error).message)
      } finally {
        if (on) setBusy(false)
      }
    })()
    return () => {
      on = false
    }
  }, [])
  const hits = useMemo(() => {
    const words = q
        .toLowerCase()
        .split(/[\s.]+/)
        .filter(Boolean),
      last = words.at(-1) ?? ''
    if (!last) return []
    return all
      .flatMap((o) => {
        const full = `${o.schema ?? ''}.${o.name}`.toLowerCase(),
          n = o.name.toLowerCase()
        return words.every((w) => full.includes(w)) ? [{ o, rank: n === last ? 0 : n.startsWith(last) ? 1 : n.includes(last) ? 2 : 3 }] : []
      })
      .sort((a, b) => a.rank - b.rank || a.o.name.length - b.o.name.length || a.o.name.localeCompare(b.o.name))
      .slice(0, 100)
      .map((x) => x.o)
  }, [all, q])
  const go = (o: ObjRef | undefined, ddl = false) => {
    if (!o) return
    close()
    if (!ddl && DATA.has(o.kind)) openData(ds, o)
    else openDdl(ds, o)
  }
  return (
    <Dlg
      title={`${t('尋找物件', 'Find object')} · ${ds.name}`}
      width={560}
      footer={
        <>
          <span class="sp dim">
            {error ||
              (busy ? (
                <>
                  <Spin /> {all.length.toLocaleString()}
                </>
              ) : (
                `${all.length.toLocaleString()} ${t('個物件', all.length === 1 ? 'object' : 'objects')}`
              ))}
          </span>
          <Btn kind="line" label={t('關閉', 'Close')} onClick={close} />
        </>
      }
    >
      <input
        class="in"
        autofocus
        style={{ width: '100%' }}
        aria-label={t('物件名稱', 'Object name')}
        placeholder={t('輸入名稱的一部分，可加上 schema，例如 shop.ord', 'Part of a name, with its schema if you like: shop.ord')}
        spellcheck={false}
        value={q}
        onInput={(e) => {
          setQ(e.currentTarget.value)
          setAt(0)
        }}
        onKeyDown={(e) => {
          if (e.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setAt(Math.max(0, Math.min(hits.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            go(hits[at], e.shiftKey)
          }
        }}
      />
      <div role="listbox" aria-label={t('結果', 'Results')} style={{ height: 300, overflow: 'auto', marginTop: 8 }}>
        {hits.map((o, i) => (
          <div
            key={`${o.schema}.${o.name}.${o.kind}.${o.detail ?? ''}`}
            role="option"
            aria-selected={i === at}
            class={`hit ${i === at ? 'on' : ''}`}
            ref={(e) => {
              if (i === at) e?.scrollIntoView({ block: 'nearest' })
            }}
            onClick={() => go(o)}
          >
            <Icon
              n={
                {
                  view: 'view',
                  matview: 'view',
                  function: 'fn',
                  procedure: 'fn',
                  sequence: 'seq',
                  trigger: 'trig',
                  type: 'type',
                  package: 'braces'
                }[o.kind as 'view'] ?? 'table'
              }
            />
            <b>{o.name}</b>
            <span class="dim">{o.schema}</span>
          </div>
        ))}
        {q.trim() && !hits.length && !busy && <p class="dim">{t('沒有找到', 'Nothing found')}</p>}
      </div>
      <p class="dim" style={{ margin: '6px 0 0' }}>
        {t('Enter 開啟，Shift+Enter 開啟結構', 'Enter opens it, Shift+Enter its structure')}
      </p>
    </Dlg>
  )
}
