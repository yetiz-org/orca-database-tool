/** JDBC drivers the plugin can fetch from Maven Central, pinned by SHA-1 as Maven publishes it. */
interface JdbcPreset {
  id: string
  label: string
  url: string
  driverClass: string
  jars: { path: string; sha1: string }[]
}
export const JDBC_PRESETS: JdbcPreset[] = [
  {
    id: 'h2',
    label: 'H2',
    url: 'jdbc:h2:tcp://localhost/~/test',
    driverClass: 'org.h2.Driver',
    jars: [{ path: 'com/h2database/h2/2.3.232/h2-2.3.232.jar', sha1: '4fcc05d966ccdb2812ae8b9a718f69226c0cf4e2' }]
  },
  {
    id: 'hsqldb',
    label: 'HSQLDB',
    url: 'jdbc:hsqldb:hsql://localhost/',
    driverClass: 'org.hsqldb.jdbc.JDBCDriver',
    jars: [{ path: 'org/hsqldb/hsqldb/2.7.4/hsqldb-2.7.4.jar', sha1: '4aad3c109b5b04927d3bc663bf13535f830401ce' }]
  },
  {
    id: 'derby',
    label: 'Apache Derby',
    url: 'jdbc:derby:/path/to/db',
    driverClass: 'org.apache.derby.iapi.jdbc.AutoloadedDriver',
    jars: [
      { path: 'org/apache/derby/derby/10.16.1.1/derby-10.16.1.1.jar', sha1: 'f9ca2054b3e33ec3f3f19df4a7490352d82de54a' },
      { path: 'org/apache/derby/derbyshared/10.16.1.1/derbyshared-10.16.1.1.jar', sha1: '77a3ec6b9791c7c29c76148c5d56fc1f3f12d638' }
    ]
  },
  {
    id: 'db2',
    label: 'IBM Db2',
    url: 'jdbc:db2://localhost:50000/SAMPLE',
    driverClass: 'com.ibm.db2.jcc.DB2Driver',
    jars: [{ path: 'com/ibm/db2/jcc/12.1.0.0/jcc-12.1.0.0.jar', sha1: '698e98dc690b5af9fce88e1dd6405a256edc5e30' }]
  },
  {
    id: 'snowflake',
    label: 'Snowflake',
    url: 'jdbc:snowflake://<account>.snowflakecomputing.com/?warehouse=<wh>&db=<db>',
    driverClass: 'net.snowflake.client.jdbc.SnowflakeDriver',
    jars: [{ path: 'net/snowflake/snowflake-jdbc/3.19.0/snowflake-jdbc-3.19.0.jar', sha1: 'c140820bf97a359b60fcda6cb648f5d292229a06' }]
  },
  {
    id: 'vertica',
    label: 'Vertica',
    url: 'jdbc:vertica://localhost:5433/<db>',
    driverClass: 'com.vertica.jdbc.Driver',
    jars: [{ path: 'com/vertica/jdbc/vertica-jdbc/24.3.0-0/vertica-jdbc-24.3.0-0.jar', sha1: '01f196936c81017ab7642103733c0eedf56470a7' }]
  },
  {
    id: 'exasol',
    label: 'Exasol',
    url: 'jdbc:exa:localhost:8563',
    driverClass: 'com.exasol.jdbc.EXADriver',
    jars: [{ path: 'com/exasol/exasol-jdbc/24.1.1/exasol-jdbc-24.1.1.jar', sha1: '61fb5f889367536891b8a2820393fb15179b502d' }]
  },
  {
    id: 'sybase',
    label: 'Sybase ASE (jTDS)',
    url: 'jdbc:jtds:sybase://localhost:5000/<db>',
    driverClass: 'net.sourceforge.jtds.jdbc.Driver',
    jars: [{ path: 'net/sourceforge/jtds/jtds/1.3.1/jtds-1.3.1.jar', sha1: '1527f2fc2f040898625370a1687d902aa0743bcc' }]
  },
  { id: 'custom', label: 'Other JDBC driver', url: 'jdbc:', driverClass: '', jars: [] }
]
