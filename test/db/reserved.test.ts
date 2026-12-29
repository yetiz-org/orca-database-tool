import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { paginate, prettyId, quoteId } from '../../src/shared/dialects.ts'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { at, connect } from './env.ts'

// Every word a database has a use for, as the name of a column: written the way a person would read it, it still has to be that column.
/** https://learn.microsoft.com/sql/t-sql/language-elements/reserved-keywords-transact-sql, all three lists: SQL Server cannot tell them itself. */
const MS =
  'ABSOLUTE ACTION ADA ADD ADMIN AFTER AGGREGATE ALIAS ALL ALLOCATE ALTER AND ANY ARE ARRAY AS ASC ASENSITIVE ASSERTION ASYMMETRIC AT ATOMIC AUTHORIZATION AVG BACKUP BEFORE BEGIN BETWEEN BINARY BIT BIT_LENGTH BLOB BOOLEAN BOTH BREADTH BREAK BROWSE BULK BY CALL CALLED CARDINALITY CASCADE CASCADED CASE CAST CATALOG CHAR CHARACTER CHARACTER_LENGTH CHAR_LENGTH CHECK CHECKPOINT CLASS CLOB CLOSE CLUSTERED COALESCE COLLATE COLLATION COLLECT COLUMN COMMIT COMPLETION COMPUTE CONDITION CONNECT CONNECTION CONSTRAINT CONSTRAINTS CONSTRUCTOR CONTAINS CONTAINSTABLE CONTINUE CONVERT CORR CORRESPONDING COUNT COVAR_POP COVAR_SAMP CREATE CROSS CUBE CUME_DIST CURRENT CURRENT_CATALOG CURRENT_DATE CURRENT_DEFAULT_TRANSFORM_GROUP CURRENT_PATH CURRENT_ROLE CURRENT_SCHEMA CURRENT_TIME CURRENT_TIMESTAMP CURRENT_TRANSFORM_GROUP_FOR_TYPE CURRENT_USER CURSOR CYCLE DATA DATABASE DATE DAY DBCC DEALLOCATE DEC DECIMAL DECLARE DEFAULT DEFERRABLE DEFERRED DELETE DENY DEPTH DEREF DESC DESCRIBE DESCRIPTOR DESTROY DESTRUCTOR DETERMINISTIC DIAGNOSTICS DICTIONARY DISCONNECT DISK DISTINCT DISTRIBUTED DOMAIN DOUBLE DROP DUMP DYNAMIC EACH ELEMENT ELSE END END-EXEC EQUALS ERRLVL ESCAPE EVERY EXCEPT EXCEPTION EXEC EXECUTE EXISTS EXIT EXTERNAL EXTRACT FALSE FETCH FILE FILLFACTOR FILTER FIRST FLOAT FOR FOREIGN FORTRAN FOUND FREE FREETEXT FREETEXTTABLE FROM FULL FULLTEXTTABLE FUNCTION FUSION GENERAL GET GLOBAL GO GOTO GRANT GROUP GROUPING HAVING HOLD HOLDLOCK HOST HOUR IDENTITY IDENTITYCOL IDENTITY_INSERT IF IGNORE IMMEDIATE IN INCLUDE INDEX INDICATOR INITIALIZE INITIALLY INNER INOUT INPUT INSENSITIVE INSERT INT INTEGER INTERSECT INTERSECTION INTERVAL INTO IS ISOLATION ITERATE JOIN KEY KILL LABEL LANGUAGE LARGE LAST LATERAL LEADING LEFT LESS LEVEL LIKE LIKE_REGEX LIMIT LINENO LN LOAD LOCAL LOCALTIME LOCALTIMESTAMP LOCATOR LOWER MAP MATCH MAX MEMBER MERGE METHOD MIN MINUTE MOD MODIFIES MODIFY MODULE MONTH MULTISET NAMES NATIONAL NATURAL NCHAR NCLOB NEW NEXT NO NOCHECK NONCLUSTERED NONE NORMALIZE NOT NULL NULLIF NUMERIC OBJECT OCCURRENCES_REGEX OCTET_LENGTH OF OFF OFFSETS OLD ON ONLY OPEN OPENDATASOURCE OPENQUERY OPENROWSET OPENXML OPERATION OPTION OR ORDER ORDINALITY OUT OUTER OUTPUT OVER OVERLAPS OVERLAY PAD PARAMETER PARAMETERS PARTIAL PARTITION PASCAL PATH PERCENT PERCENTILE_CONT PERCENTILE_DISC PERCENT_RANK PIVOT PLAN POSITION POSITION_REGEX POSTFIX PRECISION PREFIX PREORDER PREPARE PRESERVE PRIMARY PRINT PRIOR PRIVILEGES PROC PROCEDURE PUBLIC RAISERROR RANGE READ READS READTEXT REAL RECONFIGURE RECURSIVE REF REFERENCES REFERENCING REGR_AVGX REGR_AVGY REGR_COUNT REGR_INTERCEPT REGR_R2 REGR_SLOPE REGR_SXX REGR_SXY REGR_SYY RELATIVE RELEASE REPLICATION RESTORE RESTRICT RESULT RETURN RETURNS REVERT REVOKE RIGHT ROLE ROLLBACK ROLLUP ROUTINE ROW ROWCOUNT ROWGUIDCOL ROWS RULE SAVE SAVEPOINT SCHEMA SCOPE SCROLL SEARCH SECOND SECTION SECURITYAUDIT SELECT SEMANTICKEYPHRASETABLE SEMANTICSIMILARITYDETAILSTABLE SEMANTICSIMILARITYTABLE SENSITIVE SEQUENCE SESSION SESSION_USER SET SETS SETUSER SHUTDOWN SIMILAR SIZE SMALLINT SOME SPACE SPECIFIC SPECIFICTYPE SQL SQLCA SQLCODE SQLERROR SQLEXCEPTION SQLSTATE SQLWARNING START STATE STATEMENT STATIC STATISTICS STDDEV_POP STDDEV_SAMP STRUCTURE SUBMULTISET SUBSTRING SUBSTRING_REGEX SUM SYMMETRIC SYSTEM SYSTEM_USER TABLE TABLESAMPLE TEMPORARY TERMINATE TEXTSIZE THAN THEN TIME TIMESTAMP TIMEZONE_HOUR TIMEZONE_MINUTE TO TOP TRAILING TRAN TRANSACTION TRANSLATE TRANSLATE_REGEX TRANSLATION TREAT TRIGGER TRIM TRUE TRUNCATE TRY_CONVERT TSEQUAL UESCAPE UNDER UNION UNIQUE UNKNOWN UNNEST UNPIVOT UPDATE UPDATETEXT UPPER USAGE USE USER USING VALUE VALUES VARCHAR VARIABLE VARYING VAR_POP VAR_SAMP VIEW WAITFOR WHEN WHENEVER WHERE WHILE WIDTH_BUCKET WINDOW WITH WITHIN WITHOUT WORK WRITE WRITETEXT XMLAGG XMLATTRIBUTES XMLBINARY XMLCAST XMLCOMMENT XMLCONCAT XMLDOCUMENT XMLELEMENT XMLEXISTS XMLFOREST XMLITERATE XMLNAMESPACES XMLPARSE XMLPI XMLQUERY XMLSERIALIZE XMLTABLE XMLTEXT XMLVALIDATE YEAR ZONE'
const EACH: { source: () => Partial<DataSource> & { kind: DbKind }; schema: string; words: string }[] = [
  { source: () => ({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }), schema: 'public', words: 'SELECT word FROM pg_get_keywords()' },
  { source: () => ({ kind: 'mysql', ...at('mysql', 3306), user: 'root', ssl: { mode: 'prefer' } }), schema: 'app', words: 'SELECT LOWER(word) FROM information_schema.keywords' },
  { source: () => ({ kind: 'mariadb', ...at('mariadb', 3306), user: 'root', ssl: { mode: 'prefer' } }), schema: 'app', words: 'SELECT LOWER(word) FROM information_schema.keywords' },
  // Some of its list are names its parser has for itself, such as index_before_paren.
  { source: () => ({ kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root', database: 'defaultdb' }), schema: 'public', words: "SELECT word FROM pg_get_keywords() WHERE word !~ '_(before|after)_'" },
  { source: () => ({ kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } }), schema: 'dbo', words: '' },
  // All it knows, among them the reserved ones of its documentation.
  { source: () => ({ kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' }), schema: 'SYSTEM', words: "SELECT keyword FROM v$reserved_words WHERE REGEXP_LIKE(keyword, '^[A-Z]')" }
]
describe('a column can have the name of any word', { concurrency: true }, () => {
  for (const { source, schema, words } of EACH) {
    const { kind } = source()
    test(kind, async () => {
      const h = await connect(source(), kind === 'cockroachdb' ? '' : undefined)
      after(() => h.service.stop())
      const rows = async (sql: string, session = 's') => {
          const s = await h.wait(await h.m['exec.start']({ ds: h.ds, session, schema, maxRows: 500, statements: [{ text: sql }] })),
            x = s.statements[0]!
          if (x.error) throw new Error(x.error)
          return x.result ? (await h.m['result.page']({ id: x.result.id, offset: 0, limit: 500 })).rows : []
        },
        all: string[] = []
      if (words)
        for (let n = 0; ; n += 500) {
          const l = await rows(paginate(kind, words, '1', n, 500))
          all.push(...l.map((x) => String(x[0])))
          if (l.length < 500) break
        }
      else all.push(...MS.toLowerCase().split(' '))
      // What Oracle calls a row itself is no name for a column.
      const names = [...new Set(all)].filter((x) => kind !== 'oracle' || x !== 'ROWID'),
        wrong: string[] = [],
        q = (x: string) => quoteId(kind, x),
        size = 300
      assert.ok(names.length > 400, `${names.length}`)
      await Promise.all(
        Array.from({ length: Math.ceil(names.length / size) }, async (_, n) => {
          const own = names.slice(n * size, (n + 1) * size),
            t = `odbt_words_${n}`,
            s = `w${n}`
          await rows(`DROP TABLE IF EXISTS ${t}`, s)
          await rows(`CREATE TABLE ${t} (n_ int, ${own.map((x) => `${q(x)} ${kind === 'oracle' ? 'VARCHAR2(1)' : 'varchar(1)'}`).join(', ')})`, s)
          for (const [i, v] of [5, 3].entries()) await rows(`INSERT INTO ${t} VALUES (${[i + 1, ...own.map(() => `'${v}'`)].join(', ')})`, s)
          for (const name of own) {
            const w = prettyId(kind, name)
            for (const [sql, order, want] of [
              // The filter and the order of the table view, and what is generated from a table.
              [`SELECT ${w} FROM ${t} WHERE ${w} = '5'`, `${w} DESC`, '5'],
              [`SELECT n_, ${w} FROM ${t} WHERE ${w} IS NOT NULL AND ${w} IN ('3', '5') AND '1' < ${w} AND ${w} LIKE '%' AND ${w} BETWEEN '1' AND '9' AND (${w} <> '4')`, w, '2,3 1,5'],
              // The console, where several tables have it.
              [`SELECT a.${w} FROM ${t} a JOIN ${t} b ON a.${w} = b.${w}`, `a.${w}, b.${w}`, '3 5'],
              [`UPDATE ${t} SET ${w} = '5' WHERE ${w} = '5'`, '', ''],
              [`INSERT INTO ${t} (${w}) SELECT ${w} FROM ${t} WHERE ${w} = '7'`, '', '']
            ] as const) {
              const got = await rows(order ? paginate(kind, sql, order, 0, 10) : sql, s).then(
                (l) => l.map(String).join(' '),
                (e: Error) => e.message.split('\n')[0]!
              )
              if (got !== want) {
                wrong.push(`${name}: ${got}`)
                break
              }
            }
          }
          await rows(`DROP TABLE ${t}`, s)
        })
      )
      assert.deepEqual(wrong, [], `${wrong.length} of ${names.length}`)
    })
  }
})
