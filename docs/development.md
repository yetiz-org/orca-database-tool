# Development

**English** · [繁體中文](zh-TW/development.md)

```sh
npm install --ignore-scripts
npm run build        # writes dist; rebuild and commit it with every change
npm run typecheck
npm test             # unit tests
./scripts/dbs.sh up  # starts the test databases in Docker (15 containers, a lot of memory; down removes them)
npm run test:db      # add names to run only some: npm run test:db -- postgres mysql
npm run test:ui      # needs Playwright's Chromium
orca plugin validate .
orca plugin dev load .
```

`src/shared` generates and splits SQL and converts formats, independent of the environment; `src/worker` holds the connections and jobs; `src/ui` is the interface. Each database has an adapter in `src/worker/drivers`. Panels and the worker exchange JSON strings in chunks, to stay within Orca's limits of 1 MiB and 10,000 objects per response.

## Translations

Texts of the interface are written where they are used, in Traditional Chinese and English side by side: `t('在 {0} 執行？', 'Run on {0}?', name)`. Every other language has a file in `src/ui/lang`, looked up by the English; where one English word stands for several things, the Chinese tells them apart, as in `Key | 主鍵`.

```sh
node scripts/texts.ts de   # lists what German lacks; without a language, everything
```

The unit tests check that every language has all texts, with the same values in them. The English documentation is in `docs`, the Traditional Chinese one in `docs/zh-TW`.

## Not implemented

- Rewriting existing SQL when something is renamed; a procedure debugger
- Running native tools such as `pg_dump` and `mysqldump` (there is a built-in SQL dump); mapping DDL files
- Scripts in custom exports, which use templates only
- SQL refactoring (extract a CTE or function, add aliases)
- Choosing which schemas of one PostgreSQL or SQL Server database to show (system schemas can only be shown or hidden together)
- Editing a CSV file as a table (it can be imported into one); a notebook mode for the console
- Results inside the editor; tracking local changes to object source; run configurations for scripts; tSQLt and utPLSQL tests
- Introspection levels, linked server mapping, table sampling, per-cell language, a full SQL log (only query history), driver diagnostics
