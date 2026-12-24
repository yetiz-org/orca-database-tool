import { useEffect, useState } from 'preact/hooks'
import { type Account, PRIVILEGES, canEditAccounts, createAccount, dropAccount, grant, setPassword } from '../shared/admin.ts'
import { DIALECTS, isMy } from '../shared/dialects.ts'
import type { DataSource } from '../shared/types.ts'
import { call } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, openDialog } from './kit.tsx'
import { type Tab, failed, resolveDs, sources, useCell } from './store.ts'
import { runSql } from './structure.tsx'

/** Users and roles, what each may do, and the common changes. Every change shows its SQL first. */
export function Accounts({ tab }: { tab: Extract<Tab, { kind: 'accounts' }> }) {
  useCell(sources)
  const ds = resolveDs(tab),
    [list, setList] = useState<Account[]>(),
    [cur, setCur] = useState<Account>(),
    [grants, setGrants] = useState<string[]>(),
    [error, setError] = useState(''),
    at = { ds: ds?.id ?? '', ...(tab.catalog ? { catalog: tab.catalog } : {}) }
  const load = async () => {
    if (!ds) return
    setError('')
    try {
      const l = await call('accounts.list', at)
      setList(l)
      setCur((c) => l.find((x) => c && x.name === c.name && x.host === c.host) ?? l[0])
    } catch (e) {
      setError((e as Error).message)
      setList([])
    }
  }
  useEffect(() => {
    void load()
  }, [ds?.id])
  useEffect(() => {
    let on = true
    setGrants(undefined)
    if (cur && ds)
      call('accounts.grants', { ...at, account: cur }).then(
        (g) => on && setGrants(g),
        (e) => on && setGrants([`(${e.message})`])
      )
    return () => {
      on = false
    }
  }, [cur])
  if (!ds)
    return (
      <div class="empty">
        <h3>{t('找不到資料來源', 'Data source not found')}</h3>
      </div>
    )
  const write = canEditAccounts(ds.kind) && !ds.readOnly,
    run = async (sql: string[], title: string, danger = false) => {
      if (await runSql(ds, tab.catalog, sql, { title, danger })) await load()
    },
    full = (a: Account) => (a.host === undefined ? a.name : `${a.name}@${a.host}`)
  return (
    <div class="col">
      <div class="bar">
        <Btn icon="refresh" title={t('重新整理', 'Refresh')} onClick={load} />
        <Btn
          icon="plus"
          label={t('新增使用者…', 'New user…')}
          disabled={!write}
          onClick={async () => {
            const sql = await newAccount(ds)
            if (sql) await run(sql, t('新增使用者', 'New user'))
          }}
        />
        <span class="div" />
        <Btn
          icon="key"
          label={t('變更密碼…', 'Change password…')}
          disabled={!write || !cur?.login}
          onClick={async () => {
            const sql = await passwordFor(ds, cur!)
            if (sql) await run(sql, t('變更密碼', 'Change password'))
          }}
        />
        <Btn
          icon="lock"
          label={t('授權…', 'Permissions…')}
          disabled={!write || !cur}
          onClick={async () => {
            const x = await grantDialog(ds, tab.catalog, cur!)
            if (x)
              await run(
                x.sql,
                x.on ? t(`授權給 ${cur!.name}`, `Grant to ${cur!.name}`) : t(`收回 ${cur!.name} 的權限`, `Revoke from ${cur!.name}`)
              )
          }}
        />
        <Btn
          icon="trash"
          title={t('刪除使用者…', 'Drop user…')}
          disabled={!write || !cur}
          onClick={() => run(dropAccount(ds.kind, cur!), t(`刪除 ${cur!.name}？`, `Drop ${cur!.name}?`), true)}
        />
      </div>
      {error && (
        <div class="note bad-t" style={{ margin: 8 }}>
          {error}
        </div>
      )}
      {!list ? (
        <div class="empty">
          <Spin />
        </div>
      ) : (
        <div class="doc">
          <h4>
            {t('使用者與角色', 'Users and roles')} · {list.length}
          </h4>
          <div class="list" style={{ maxHeight: '45%' }}>
            <table class="t">
              <tbody>
                {list.map((a) => (
                  <tr
                    key={full(a)}
                    aria-selected={a === cur}
                    style={{ background: a === cur ? 'var(--accent)' : undefined }}
                    onClick={() => setCur(a)}
                  >
                    <td>
                      <span class="chk">
                        <Icon n={a.login ? 'key' : 'schema'} />
                        {full(a)}
                      </span>
                    </td>
                    <td class="dim">{a.login ? t('使用者', 'user') : t('角色', 'role')}</td>
                    <td>
                      {a.notes.map((n) => (
                        <span class="chip" key={n}>
                          {n}
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {cur && (
            <>
              <h4>
                {t('權限', 'Permissions')} · {full(cur)}
              </h4>
              {!grants ? (
                <Spin />
              ) : grants.length ? (
                <div class="note">
                  <pre class="code">{grants.join('\n')}</pre>
                </div>
              ) : (
                <p class="dim">
                  {t(
                    '沒有直接授予的權限。擁有者或管理者的權限不會列在這裡。',
                    'Nothing was granted directly. What an owner or administrator may do is not listed.'
                  )}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
function newAccount(ds: DataSource): Promise<string[] | undefined> {
  return openDialog((close) => {
    const F = () => {
      const [a, set] = useState({ name: '', host: '%', password: '', login: true }),
        [error, setError] = useState('')
      const ok = () => {
        try {
          close(createAccount(ds.kind, a))
        } catch (e) {
          setError((e as Error).message)
        }
      }
      return (
        <Dlg
          title={t('新增使用者', 'New user')}
          footer={
            <>
              <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
              <Btn kind="go" label={t('下一步', 'Next')} disabled={!a.name || (a.login && !a.password)} onClick={ok} />
            </>
          }
        >
          <div class="form">
            <label>{t('種類', 'Kind')}</label>
            <select class="sel" value={a.login ? 'user' : 'role'} onChange={(e) => set({ ...a, login: e.currentTarget.value === 'user' })}>
              <option value="user">{t('使用者（可登入）', 'User (can sign in)')}</option>
              <option value="role">{t('角色', 'Role')}</option>
            </select>
            <label>{t('名稱', 'Name')}</label>
            <input class="in" value={a.name} onInput={(e) => set({ ...a, name: e.currentTarget.value })} />
            {isMy(ds.kind) && a.login && (
              <>
                <label>{t('可從哪裡連線', 'From host')}</label>
                <input class="in mono" value={a.host} onInput={(e) => set({ ...a, host: e.currentTarget.value })} />
              </>
            )}
            {a.login && (
              <>
                <label>{t('密碼', 'Password')}</label>
                <input
                  class="in"
                  type="password"
                  autocomplete="new-password"
                  value={a.password}
                  onInput={(e) => set({ ...a, password: e.currentTarget.value })}
                />
              </>
            )}
          </div>
          {error && <div class="note bad-t">{error}</div>}
        </Dlg>
      )
    }
    return <F />
  })
}
function passwordFor(ds: DataSource, a: Account): Promise<string[] | undefined> {
  return openDialog((close) => {
    let p = ''
    const ok = () => {
      try {
        if (p) close(setPassword(ds.kind, a, p))
      } catch (e) {
        failed(e)
      }
    }
    return (
      <Dlg
        title={`${t('變更密碼', 'Change password')} · ${a.name}`}
        width={380}
        footer={
          <>
            <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
            <Btn kind="go" label={t('下一步', 'Next')} onClick={ok} />
          </>
        }
      >
        <div class="form">
          <label>{t('新密碼', 'New password')}</label>
          <input
            class="in"
            type="password"
            autocomplete="new-password"
            onInput={(e) => {
              p = e.currentTarget.value
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) ok()
            }}
          />
        </div>
      </Dlg>
    )
  })
}
function grantDialog(ds: DataSource, catalog: string | undefined, a: Account): Promise<{ sql: string[]; on: boolean } | undefined> {
  return openDialog((close) => {
    const F = () => {
      const at = { ds: ds.id, ...(catalog ? { catalog } : {}) },
        [schemas, setSchemas] = useState<string[]>([]),
        [schema, setSchema] = useState(''),
        [tables, setTables] = useState<string[]>([]),
        [table, setTable] = useState(''),
        [on, setOn] = useState(true),
        [p, setP] = useState(new Set(['SELECT'])),
        [plain, setPlain] = useState<boolean[] | undefined>([false])
      useEffect(() => {
        call('tree.schemas', at).then((l) => {
          const d = DIALECTS[ds.kind],
            v = l.filter((s) => !d.systemSchemas?.test(s.name))
          setSchemas(v.map((s) => s.name))
          setSchema((v.find((s) => s.current) ?? v.find((s) => s.name === d.defaultSchema) ?? v[0])?.name ?? '')
        }, failed)
      }, [])
      useEffect(() => {
        setTables([])
        setTable('')
        if (schema)
          call('tree.objects', { ...at, schema }).then(
            (l) => setTables(l.filter((x) => /^(table|view)$/.test(x.kind)).map((x) => x.name)),
            failed
          )
      }, [schema])
      useEffect(() => {
        if (!schema || !isMy(ds.kind)) return
        let live = true
        setPlain(undefined)
        call('accounts.plain', { ...at, account: a, schema, on }).then((v) => {
          if (live) setPlain(v)
        }, failed)
        return () => {
          live = false
        }
      }, [schema, on])
      const sql =
        schema && plain !== undefined
          ? (table ? [false] : plain).flatMap((x) => grant(ds.kind, on, [...p], { schema, ...(table ? { table } : {}) }, a, tables, x))
          : []
      return (
        <Dlg
          title={`${t('權限', 'Permissions')} · ${a.name}`}
          footer={
            <>
              <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
              <Btn kind="go" label={t('下一步', 'Next')} disabled={!sql.length} onClick={() => close({ sql, on })} />
            </>
          }
        >
          <div class="form">
            <label>{t('動作', 'Action')}</label>
            <select class="sel" value={on ? 'g' : 'r'} onChange={(e) => setOn(e.currentTarget.value === 'g')}>
              <option value="g">{t('授予', 'Grant')}</option>
              <option value="r">{t('收回', 'Revoke')}</option>
            </select>
            <label>Schema</label>
            <select class="sel" aria-label="Schema" value={schema} onChange={(e) => setSchema(e.currentTarget.value)}>
              {schemas.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <label>{t('資料表', 'Table')}</label>
            <select class="sel" aria-label={t('資料表', 'Table')} value={table} onChange={(e) => setTable(e.currentTarget.value)}>
              <option value="">{t('（整個 schema）', '(whole schema)')}</option>
              {tables.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <label>{t('權限', 'Permissions')}</label>
            <div class="row" style={{ flexWrap: 'wrap', gap: 10 }}>
              {PRIVILEGES(ds.kind).map((x) => (
                <label class="chk" key={x}>
                  <input
                    type="checkbox"
                    checked={p.has(x)}
                    onChange={(e) => {
                      const n = new Set(p)
                      if (e.currentTarget.checked) n.add(x)
                      else n.delete(x)
                      setP(n)
                    }}
                  />
                  {x}
                </label>
              ))}
            </div>
          </div>
        </Dlg>
      )
    }
    return <F />
  })
}
