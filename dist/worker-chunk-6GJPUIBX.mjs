import{createRequire as __cr}from'node:module';import{fileURLToPath as __fu}from'node:url';import{dirname as __dn}from'node:path';const require=__cr(import.meta.url),__filename=__fu(import.meta.url),__dirname=__dn(__filename);
import{a as L}from"./worker-chunk-U5ID4SEG.mjs";import{h as G,i as O}from"./worker-chunk-VIVKIROB.mjs";import{a as Y,b as V,c as z}from"./worker-chunk-TBUWCU5Z.mjs";import{k as H,q as y}from"./worker-chunk-KJUY45U4.mjs";import{A as J,C as K,E as W,a as g,b as I,d as _,f as B,j as P,k as U,l as $,m as Q,q as N,r as F,s as q}from"./worker-chunk-I2TIK47V.mjs";import{a as h}from"./worker-chunk-OT5ZEVJ3.mjs";import{execFile as se,spawn as re}from"node:child_process";import{createHash as X,randomUUID as ie}from"node:crypto";import{existsSync as M}from"node:fs";import{mkdir as Z,readFile as oe,rename as ee,writeFile as te}from"node:fs/promises";import{homedir as T}from"node:os";import{delimiter as ce,join as b}from"node:path";import{createInterface as le}from"node:readline";var v=[{id:"h2",label:"H2",url:"jdbc:h2:tcp://localhost/~/test",driverClass:"org.h2.Driver",jars:[{path:"com/h2database/h2/2.3.232/h2-2.3.232.jar",sha1:"4fcc05d966ccdb2812ae8b9a718f69226c0cf4e2"}]},{id:"hsqldb",label:"HSQLDB",url:"jdbc:hsqldb:hsql://localhost/",driverClass:"org.hsqldb.jdbc.JDBCDriver",jars:[{path:"org/hsqldb/hsqldb/2.7.4/hsqldb-2.7.4.jar",sha1:"4aad3c109b5b04927d3bc663bf13535f830401ce"}]},{id:"derby",label:"Apache Derby",url:"jdbc:derby:/path/to/db",driverClass:"org.apache.derby.iapi.jdbc.AutoloadedDriver",jars:[{path:"org/apache/derby/derby/10.16.1.1/derby-10.16.1.1.jar",sha1:"f9ca2054b3e33ec3f3f19df4a7490352d82de54a"},{path:"org/apache/derby/derbyshared/10.16.1.1/derbyshared-10.16.1.1.jar",sha1:"77a3ec6b9791c7c29c76148c5d56fc1f3f12d638"}]},{id:"db2",label:"IBM Db2",url:"jdbc:db2://localhost:50000/SAMPLE",driverClass:"com.ibm.db2.jcc.DB2Driver",jars:[{path:"com/ibm/db2/jcc/12.1.0.0/jcc-12.1.0.0.jar",sha1:"698e98dc690b5af9fce88e1dd6405a256edc5e30"}]},{id:"snowflake",label:"Snowflake",url:"jdbc:snowflake://<account>.snowflakecomputing.com/?warehouse=<wh>&db=<db>",driverClass:"net.snowflake.client.jdbc.SnowflakeDriver",jars:[{path:"net/snowflake/snowflake-jdbc/3.19.0/snowflake-jdbc-3.19.0.jar",sha1:"c140820bf97a359b60fcda6cb648f5d292229a06"}]},{id:"vertica",label:"Vertica",url:"jdbc:vertica://localhost:5433/<db>",driverClass:"com.vertica.jdbc.Driver",jars:[{path:"com/vertica/jdbc/vertica-jdbc/24.3.0-0/vertica-jdbc-24.3.0-0.jar",sha1:"01f196936c81017ab7642103733c0eedf56470a7"}]},{id:"exasol",label:"Exasol",url:"jdbc:exa:localhost:8563",driverClass:"com.exasol.jdbc.EXADriver",jars:[{path:"com/exasol/exasol-jdbc/24.1.1/exasol-jdbc-24.1.1.jar",sha1:"61fb5f889367536891b8a2820393fb15179b502d"}]},{id:"sybase",label:"Sybase ASE (jTDS)",url:"jdbc:jtds:sybase://localhost:5000/<db>",driverClass:"net.sourceforge.jtds.jdbc.Driver",jars:[{path:"net/sourceforge/jtds/jtds/1.3.1/jtds-1.3.1.jar",sha1:"1527f2fc2f040898625370a1687d902aa0743bcc"}]},{id:"custom",label:"Other JDBC driver",url:"jdbc:",driverClass:"",jars:[]}];var k=`import java.io.*;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.*;
import java.util.*;
import java.util.concurrent.*;

/**
 * JDBC over stdin and stdout for one connection. Requests are lines of base64 fields; answers are JSON lines.
 * Runs as a single source file (java Bridge.java), so nothing has to be compiled ahead.
 */
@SuppressWarnings("removal")
public class Bridge {
  static final PrintStream OUT = new PrintStream(new FileOutputStream(FileDescriptor.out), false, StandardCharsets.UTF_8);
  static final BlockingQueue<String[]> WORK = new LinkedBlockingQueue<>();
  static final BlockingQueue<Boolean> FLOW = new LinkedBlockingQueue<>();
  /** Held while a statement is stopped, so that a stop never meets the next one. */
  static final Object ENDING = new Object();
  static Statement running;
  static Connection db;
  /** Whether the driver can tell if a connection still works. */
  static boolean tells, oracle, tsql, postgres;
  /** The time limit of a request to Oracle, in milliseconds. */
  static int usual = -1;
  /** What was open could not be ended, so nobody knows what the next statement would be part of. */
  static boolean stuck;
  /** The commit just before failed and is taken back already. Asked for that once more, some drivers fail, though nothing is wrong. */
  static boolean undone;
  /** What runs now was told to stop, whether or not that came in time. */
  static boolean halted;
  /** How many statements were asked for and how many were taken up, and which one was told to stop before it was. */
  static int asked, taken, early;
  /** Requests that met a stop since the lost cursors were closed, each of which may have lost one, and the highest number of a cursor that was seen. */
  static int stops, top;

  public static void main(String[] a) throws Exception {
    System.setOut(System.err); // Drivers that print must not break the protocol.
    Integer only = Integer.getInteger("odbt.port");
    if (only != null) stayOn(only);
    Thread reader = new Thread(() -> {
      try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
        for (String line; (line = in.readLine()) != null;) {
          String[] f = line.split(" ", -1);
          for (int i = 1; i < f.length; i++) f[i] = f[i].equals("-") ? null : new String(Base64.getDecoder().decode(f[i]), StandardCharsets.UTF_8);
          switch (f[0]) {
            case "NEXT": FLOW.add(true); break;
            case "STOP": FLOW.add(false); break;
            case "CANCEL": stop(); break;
            default: if (f[0].equals("RUN")) synchronized (ENDING) { asked++; } WORK.add(f);
          }
        }
      } catch (IOException ignored) { }
      // The plugin went away. What runs is stopped, and what a file database still has to write gets the time for it.
      Thread last = new Thread(() -> { stop(); WORK.add(new String[] { "CLOSE" }); });
      last.setDaemon(true);
      last.start();
      // Whatever does not answer by then does not keep this process.
      try { Thread.sleep(1500); } catch (InterruptedException ignored) { }
      Runtime.getRuntime().halt(0);
    });
    reader.setDaemon(true);
    reader.start();
    for (;;) {
      String[] f = WORK.take();
      FLOW.clear();
      try { handle(f); } catch (Throwable e) { if (lost(e)) closeLost(); error(e); }
    }
  }
  /** A server may send its driver on to another one, which would be reached from this computer and not from the machine at the other end of this port. */
  static void stayOn(int port) {
    System.setSecurityManager(new SecurityManager() {
      @Override public void checkPermission(java.security.Permission p) { }
      @Override public void checkPermission(java.security.Permission p, Object context) { }
      @Override public void checkConnect(String host, int to) {
        // -1 asks for the address of a name.
        if (to != -1 && !(to == port && host.matches("127\\\\.0\\\\.0\\\\.1|localhost"))) throw new SecurityException("From another machine only one server can be reached with JDBC, and not " + host + ":" + to);
      }
      @Override public void checkConnect(String host, int to, Object context) { checkConnect(host, to); }
    });
  }
  static void stop() {
    synchronized (ENDING) {
      if (running == null) { early = asked; return; }
      halted = true;
      try { running.cancel(); }
      catch (SQLException e) { if (e instanceof SQLFeatureNotSupportedException || String.valueOf(e.getSQLState()).startsWith("0A")) send("{\\"unstoppable\\":true}"); }
      catch (Throwable ignored) { } // Some fail in odd ways when it has just ended.
    }
  }
  static void handle(String[] f) throws Exception {
    boolean nothing = undone;
    undone = false;
    switch (f[0]) {
      case "OPEN": {
        if (f[2] != null && !f[2].isEmpty()) Class.forName(f[2]);
        Properties p = new Properties();
        if (f[3] != null) p.setProperty("user", f[3]);
        if (f[4] != null) p.setProperty("password", f[4]);
        for (int i = 6; i + 1 < f.length; i += 2) p.setProperty(f[i], f[i + 1]);
        db = DriverManager.getConnection(f[1], p);
        if ("1".equals(f[5])) db.setReadOnly(true);
        DatabaseMetaData m = db.getMetaData();
        oracle = m.getDatabaseProductName().startsWith("Oracle");
        postgres = m.getDatabaseProductName().equals("PostgreSQL");
        tsql = m.getDatabaseProductName().matches("(?i).*(sql|adaptive) server.*");
        tells = works();
        if (stuck) throw new SQLException("The connection cannot be used: its time limit did not go back to what it was", "08000");
        String q = m.getIdentifierQuoteString();
        send("{\\"done\\":{\\"product\\":" + str(m.getDatabaseProductName() + " " + m.getDatabaseProductVersion()) + ",\\"quote\\":" + str(q) + ",\\"tx\\":" + m.supportsTransactions() + "}}");
        break;
      }
      case "RUN": run(f); break;
      case "BEGIN":
        db.setAutoCommit(false);
        if (f[1] != null) try { db.setTransactionIsolation(level(f[1])); } catch (Exception e) { undo(e); throw e; }
        ok();
        break;
      case "COMMIT": try { end(true); } catch (Exception e) { undo(e); throw e; } auto(); ok(); break;
      case "ROLLBACK": if (!nothing) try { end(false); } catch (Exception e) { stuck = true; throw e; } auto(); ok(); break;
      case "SCHEMA": if (usesCatalogs(db.getMetaData())) db.setCatalog(f[1]); else db.setSchema(f[1]); ok(); break;
      case "META": meta(f); break;
      // Some drivers commit what is open when they close.
      case "CLOSE": if (!db.getAutoCommit()) db.rollback(); db.close(); ok(); OUT.flush(); Runtime.getRuntime().halt(0); break;
      default: throw new IllegalArgumentException("Unknown request " + f[0]);
    }
  }
  /** A BEGIN that was typed is known to the server only: to the driver every statement still ends by itself. */
  static void end(boolean commit) throws SQLException {
    if (db.getAutoCommit()) try (Statement s = db.createStatement()) {
      // PostgreSQL rolls back a transaction in which something failed when it is told to commit, and calls that no error.
      if (commit) try { s.execute("SELECT 1"); } catch (SQLException e) { if ("25P02".equals(e.getSQLState())) throw e; }
      // T-SQL calls it an error where there is none.
      s.execute((tsql ? "IF @@TRANCOUNT > 0 " : "") + (commit ? "COMMIT" : "ROLLBACK"));
    }
    else if (commit) db.commit();
    else db.rollback();
  }
  /** After \`e\`, which is what is told, also when this fails. */
  static void undo(Exception e) {
    try { end(false); auto(); undone = true; } catch (Exception x) { stuck = true; e.addSuppressed(x); }
  }
  /** What runs next is committed by itself again. Only after a commit or a rollback: the switch alone would commit what is open. */
  static void auto() { try { db.setAutoCommit(true); } catch (Exception e) { stuck = true; } }
  static boolean works() {
    try {
      if (!oracle) return db.isValid(5);
      // Its driver takes in a late stop with a ping before the next request. When that is a ping itself, as here, it waits for ever.
      if (usual < 0) usual = db.getNetworkTimeout();
      db.setNetworkTimeout(Runnable::run, 5000);
      try (Statement s = db.createStatement()) { s.execute("SELECT 1 FROM dual"); note(s); } finally {
        // With the short one, long queries would end.
        try { db.setNetworkTimeout(Runnable::run, usual); } catch (Throwable e) { stuck = true; }
      }
      return !stuck;
    } catch (SQLFeatureNotSupportedException | LinkageError e) {
      // A driver of old. The catalog is asked of the server by most.
      try (ResultSet r = db.getMetaData().getTables(null, null, "odbt", null)) { return !stuck; } catch (Throwable x) { return false; }
    } catch (Throwable e) {
      // The server has answered.
      if (lost(e)) closeLost();
      return full(e) && !stuck;
    }
  }
  /** Whether nothing more can run on this connection. Asked twice, as a late cancel could end the first. */
  static boolean gone(Throwable e) {
    if (stuck || db == null) return stuck;
    try { if (db.isClosed()) return true; } catch (Throwable ignored) { }
    if (tells) return !works() && !works();
    String state = e instanceof SQLException ? ((SQLException) e).getSQLState() : null;
    return state != null && state.startsWith("08");
  }
  static int level(String s) {
    switch (s) { case "READ UNCOMMITTED": return 1; case "READ COMMITTED": return 2; case "REPEATABLE READ": return 4; default: return 8; }
  }
  static void run(String[] f) throws Exception {
    synchronized (ENDING) { taken++; }
    long max = Long.parseLong(f[2]);
    // Below zero it writes, and is committed by itself afterwards: whoever stops it then knows that nothing was saved.
    boolean prepared = f.length > 3, apart = max < 0 && db.getAutoCommit();
    if (apart) db.setAutoCommit(false);
    // One answer to each request, and that when nothing of it is left to go wrong.
    String done;
    try {
      try { done = execute(f, max, prepared); } catch (SQLException e) {
        // A block may have committed on its way. Of all else nothing is left.
        if (halted || !lost(e) || e.getMessage().contains("ORA-06512")) throw e;
        closeLost();
        done = execute(f, max, prepared);
      }
    } catch (Throwable e) {
      if (apart) try { db.rollback(); auto(); } catch (Throwable x) { stuck = true; }
      throw e;
    }
    if (apart) { try { db.commit(); } catch (Exception e) { undo(e); throw e; } auto(); }
    send(done);
  }
  /** Some drivers forget a stop that comes before the statement is sent. */
  static void wanted() throws SQLException {
    synchronized (ENDING) { if (halted) throw new SQLException("Cancelled", "57014"); }
  }
  static String execute(String[] f, long max, boolean prepared) throws Exception {
    String done;
    Statement s = prepared ? db.prepareStatement(f[1]) : db.createStatement();
    try {
      synchronized (ENDING) { running = s; halted = false; if (early == taken) { early = 0; throw new SQLException("Cancelled", "57014"); } }
      if (max > 0 && max < Integer.MAX_VALUE) try { s.setMaxRows((int) max); } catch (SQLException ignored) { }
      try { s.setFetchSize(500); } catch (SQLException ignored) { }
      boolean rs;
      if (prepared) {
        PreparedStatement p = (PreparedStatement) s;
        for (int i = 3; i + 1 < f.length; i += 2) bind(p, (i - 1) / 2, f[i], f[i + 1]);
        wanted();
        rs = p.execute();
      } else { wanted(); rs = s.execute(f[1]); }
      note(s);
      long changed = -1;
      for (;;) {
        if (rs) { try (ResultSet r = s.getResultSet()) { if (!rows(r)) break; } }
        else { long n = s.getUpdateCount(); if (n < 0) break; changed = Math.max(changed, 0) + n; }
        try { rs = s.getMoreResults(); } catch (SQLFeatureNotSupportedException e) { break; }
      }
      StringBuilder b = new StringBuilder("{\\"done\\":{");
      if (changed >= 0) b.append("\\"affected\\":").append(changed).append(',');
      b.append("\\"messages\\":[");
      int n = 0;
      for (SQLWarning w = s.getWarnings(); w != null && n < 50; w = w.getNextWarning()) b.append(n++ > 0 ? "," : "").append(str(w.getMessage()));
      done = b.append("]}}").toString();
    } catch (SQLException e) {
      // This one comes also when the server had finished just before. The server knows which it was.
      if (e.getSQLState() == null && e.getClass().getSimpleName().equals("MySQLStatementCancelledException")) try (Statement y = db.createStatement(); ResultSet r = y.executeQuery("SHOW ERRORS")) {
        while (r.next()) if (r.getInt(2) == 1317) throw new SQLException(e.getMessage(), "70100", 1317);
      }
      throw e;
    } finally {
      synchronized (ENDING) { running = null; }
      // A stop that came too late meets the next request to Oracle, and what closes this statement goes with that: its cursor would stay open for good.
      if (oracle && halted) for (int n = 0; n < 3 && !works(); n++) stops++;
      try { s.close(); } catch (Throwable ignored) { }
      if (oracle && halted) stops++;
    }
    return done;
  }
  /**
   * What closes a cursor goes with the next request, and is lost with it when that meets a late stop. The server tells nobody which: what is below the highest
   * number and has no statement here is closed. A cursor that a package keeps open cannot be told from it, so that is only done when nothing else would run any more.
   * One that is free already may be closed again, but never one that was not given out yet. The driver has no public way for this: where it is another one, nothing is done.
   */
  static void closeLost() {
    // Should that not be enough, it can be done again.
    stops = 10;
    try (Statement s = db.createStatement()) {
      Object connection = field(inner(s), "connection");
      Set<Object> known = new HashSet<>();
      for (Object x = field(connection, "statements"); x != null; x = field(x, "next")) known.add(field(x, "cursorId"));
      java.lang.reflect.Method close = null;
      for (Class<?> c = connection.getClass(); close == null; c = c.getSuperclass()) try { close = c.getDeclaredMethod("closeCursor", int.class); } catch (NoSuchMethodException ignored) { }
      close.setAccessible(true);
      for (int n = 1; n < top; n++) if (!known.contains(n)) close.invoke(connection, n);
    } catch (Throwable ignored) { }
  }
  static void note(Statement s) { if (oracle) try { top = Math.max(top, (Integer) field(inner(s), "cursorId")); } catch (Throwable ignored) { } }
  static final java.util.regex.Pattern FULL = java.util.regex.Pattern.compile("(?s)\\\\A(?!ORA-20\\\\d{3}:)(?:.*\\n)?ORA-01000:");
  /** Too many cursors: a line of the server, and not of an error that somebody wrote. */
  static boolean full(Throwable e) { return oracle && e instanceof SQLException && FULL.matcher(String.valueOf(e.getMessage())).find(); }
  /** The same, and enough statements were stopped for theirs to be why. */
  static boolean lost(Throwable e) { return stops >= 10 && full(e); }
  static Object inner(Statement s) throws Exception { try { return field(s, "statement"); } catch (NoSuchFieldException e) { return s; } }
  static Object field(Object of, String name) throws Exception {
    for (Class<?> c = of.getClass(); c != null; c = c.getSuperclass()) try { java.lang.reflect.Field f = c.getDeclaredField(name); f.setAccessible(true); return f.get(of); } catch (NoSuchFieldException ignored) { }
    throw new NoSuchFieldException(name);
  }
  static void bind(PreparedStatement p, int i, String kind, String v) throws SQLException {
    if (v == null) p.setObject(i, null);
    else if ("number".equals(kind)) p.setBigDecimal(i, new BigDecimal(v));
    else if ("bool".equals(kind)) p.setBoolean(i, v.equalsIgnoreCase("true") || v.equals("1"));
    else if ("binary".equals(kind)) { byte[] b = new byte[(v.length() - 2) / 2]; for (int k = 0; k < b.length; k++) b[k] = (byte) Integer.parseInt(v.substring(2 + k * 2, 4 + k * 2), 16); p.setBytes(i, b); }
    else if ("date".equals(kind)) {
      if (v.matches("\\\\d{4}-\\\\d\\\\d-\\\\d\\\\d")) p.setDate(i, java.sql.Date.valueOf(v));
      else if (v.matches("\\\\d{4}-\\\\d\\\\d-\\\\d\\\\d[ T]\\\\d\\\\d:\\\\d\\\\d:\\\\d\\\\d(\\\\.\\\\d+)?")) p.setTimestamp(i, Timestamp.valueOf(v.replace('T', ' ')));
      else if (v.matches("\\\\d\\\\d:\\\\d\\\\d:\\\\d\\\\d")) p.setTime(i, Time.valueOf(v));
      else p.setString(i, v);
    } else p.setString(i, v);
  }
  /** Sends one result set; false when the plugin wants no more. */
  static boolean rows(ResultSet r) throws Exception {
    ResultSetMetaData m = r.getMetaData();
    int n = m.getColumnCount();
    int[] types = new int[n];
    StringBuilder b = new StringBuilder("{\\"cols\\":[");
    for (int i = 0; i < n; i++) { types[i] = m.getColumnType(i + 1); if (postgres && types[i] == Types.BIT && m.getColumnTypeName(i + 1).equals("bit")) types[i] = Types.VARCHAR; /* bits, and no yes or no */ b.append(i > 0 ? "," : "").append('[').append(str(m.getColumnLabel(i + 1))).append(',').append(str(m.getColumnTypeName(i + 1))).append(',').append(types[i]).append(']'); }
    send(b.append("]}").toString());
    int count = 0;
    b = new StringBuilder();
    while (r.next()) {
      b.append(count++ == 0 ? "{\\"rows\\":[[" : ",[");
      for (int i = 0; i < n; i++) { if (i > 0) b.append(','); cell(b, r, i + 1, types[i]); }
      b.append(']');
      if (count == 500 || b.length() > 4_000_000) { send(b.append("]}").toString()); b = new StringBuilder(); count = 0; if (!FLOW.take()) return false; }
    }
    if (count > 0) { send(b.append("]}").toString()); return FLOW.take(); }
    return true;
  }
  static void cell(StringBuilder b, ResultSet r, int i, int type) throws SQLException {
    switch (type) {
      // SQL Server refuses to give its catalog's as a decimal.
      case Types.TINYINT: case Types.SMALLINT: case Types.INTEGER: { long v = r.getLong(i); b.append(r.wasNull() ? "null" : str(Long.toString(v))); return; }
      case Types.BIGINT: case Types.NUMERIC: case Types.DECIMAL: { BigDecimal d = r.getBigDecimal(i); b.append(d == null ? "null" : str(d.toPlainString())); return; }
      case Types.FLOAT: case Types.DOUBLE: case Types.REAL: { double d = r.getDouble(i); b.append(r.wasNull() ? "null" : Double.isFinite(d) ? r.getString(i).matches("-?[0-9.]+(E[+-]?[0-9]+)?") ? r.getString(i).replaceAll("\\\\.$", "") : Double.toString(d) : str(Double.toString(d))); return; }
      case Types.BOOLEAN: case Types.BIT: { boolean v = r.getBoolean(i); b.append(r.wasNull() ? "null" : v ? "true" : "false"); return; }
      case Types.BINARY: case Types.VARBINARY: case Types.LONGVARBINARY: case Types.BLOB: {
        byte[] v;
        if (type == Types.BLOB) { Blob x = r.getBlob(i); v = x == null ? null : x.getBytes(1, (int) Math.min(x.length(), 32 << 20)); } else v = r.getBytes(i);
        if (v == null) { b.append("null"); return; }
        b.append("\\"0x");
        for (byte x : v) b.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16));
        b.append('"');
        return;
      }
      // Times with a zone in Oracle, which its driver writes as 2024-01-02 3:04:05.0 +8:00.
      case -101: case -102: {
        java.time.OffsetDateTime v;
        try { v = r.getObject(i, java.time.OffsetDateTime.class); } catch (Exception e) { String x = r.getString(i); b.append(x == null ? "null" : str(x)); return; }
        b.append(v == null ? "null" : str(v.format(java.time.format.DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss")) + (v.getNano() == 0 ? "" : String.format(".%09d", v.getNano()).replaceAll("0+$", "")) + v.format(java.time.format.DateTimeFormatter.ofPattern(" xxx"))));
        return;
      }
      case Types.CLOB: case Types.NCLOB: { Clob x = r.getClob(i); b.append(x == null ? "null" : str(x.getSubString(1, (int) Math.min(x.length(), 32 << 20)))); return; }
      default: { String v = r.getString(i); b.append(v == null ? "null" : str(v)); }
    }
  }
  /** Catalog questions; \`where\` names a schema, or a catalog on databases that have only those. */
  static void meta(String[] f) throws Exception {
    DatabaseMetaData m = db.getMetaData();
    boolean cat = usesCatalogs(m);
    String c = cat ? f[2] : null, s = cat ? null : f[2], t = f.length > 3 ? f[3] : null;
    ResultSet r;
    switch (f[1]) {
      case "schemas": r = cat ? m.getCatalogs() : m.getSchemas(); break;
      case "tables": r = m.getTables(c, esc(m, s), t == null ? "%" : esc(m, t), null); break;
      case "columns": r = m.getColumns(c, esc(m, s), t == null ? "%" : esc(m, t), "%"); break;
      case "pk": r = m.getPrimaryKeys(c, s, t); break;
      case "fk": r = m.getImportedKeys(c, s, t); break;
      case "index": r = m.getIndexInfo(c, s, t, false, true); break;
      case "procedures": r = m.getProcedures(c, esc(m, s), "%"); break;
      case "functions": r = m.getFunctions(c, esc(m, s), "%"); break;
      case "current": send("{\\"done\\":{\\"value\\":" + str(cat ? db.getCatalog() : schema()) + "}}"); return;
      default: throw new IllegalArgumentException(f[1]);
    }
    try (ResultSet x = r) { rows(x); }
    ok();
  }
  static boolean usesCatalogs(DatabaseMetaData m) throws SQLException { try { return !m.supportsSchemasInDataManipulation() && m.supportsCatalogsInDataManipulation(); } catch (SQLException e) { return false; } }
  static String schema() { try { return db.getSchema(); } catch (Throwable e) { return null; } }
  static String esc(DatabaseMetaData m, String s) throws SQLException { if (s == null) return null; String e = m.getSearchStringEscape(); if (e == null || e.isEmpty()) return s; s = s.replace(e, e + e).replace("_", e + "_").replace("%", e + "%"); return tsql ? s.replace("[", e + "[") : s; }
  static void ok() { send("{\\"done\\":{}" + (stuck ? ",\\"gone\\":true" : "") + "}"); }
  static void error(Throwable e) {
    StringBuilder b = new StringBuilder();
    b.append(e instanceof ClassNotFoundException ? "Driver class not found: " + e.getMessage() : e.getMessage() == null ? e.toString() : e.getMessage());
    for (Throwable c = e.getCause(); c != null && b.length() < 4000; c = c.getCause()) if (c.getMessage() != null && b.indexOf(c.getMessage()) < 0) b.append("\\nCaused by: ").append(c.getMessage());
    send("{\\"error\\":{\\"message\\":" + str(b.toString()) + ",\\"code\\":" + str(e instanceof SQLFeatureNotSupportedException || e instanceof UnsupportedOperationException || e instanceof AbstractMethodError ? "0A000" : e instanceof SQLException ? ((SQLException) e).getSQLState() : null) + "}" + (gone(e) ? ",\\"gone\\":true" : "") + "}");
  }
  static synchronized void send(String line) { OUT.print(line); OUT.print('\\n'); OUT.flush(); }
  static String str(String s) {
    if (s == null) return "null";
    StringBuilder b = new StringBuilder(s.length() + 2).append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '"' || c == '\\\\') b.append('\\\\').append(c);
      else if (c < 32 || c == 0x2028 || c == 0x2029 || Character.isSurrogate(c)) b.append(String.format("\\\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }
}
`;function C(){let s=process.platform==="darwin"?b(T(),"Library","Caches"):process.platform==="win32"?process.env.LOCALAPPDATA??T():process.env.XDG_CACHE_HOME??b(T(),".cache");return b(s,"orca-database-tool")}h(C,"cacheDir");var w=h(s=>b(C(),"jdbc",s.split("/").at(-1)),"jarPath"),de=h(s=>(v.find(e=>e.id===s)?.jars??[]).filter(e=>!M(w(e.path))).map(e=>e.path),"missingJars");async function Re(s,e){let r=v.find(a=>a.id===s);if(!r)throw new g(`Unknown driver ${s}`);await Z(b(C(),"jdbc"),{recursive:!0});for(let a of r.jars){if(M(w(a.path)))continue;e(a.path.split("/").at(-1));let o=await fetch(`https://repo1.maven.org/maven2/${a.path}`);if(!o.ok)throw new g(`Maven Central answered ${o.status} for ${a.path}`);let l=Buffer.from(await o.arrayBuffer());if(X("sha1").update(l).digest("hex")!==a.sha1)throw new g(`The downloaded file does not match its checksum: ${a.path}`);await te(w(a.path)+".part",l),await ee(w(a.path)+".part",w(a.path))}}h(Re,"downloadJars");var j=new Map;function ue(s){let e=j.get(s);return e||(e=new Promise((r,a)=>se(s,["-version"],{windowsHide:!0,timeout:2e4},(o,l,u)=>{let d=/version "(?:1\.)?(\d+)/.exec(u)?.[1];if(d)return r(Number(d));j.delete(s),a(new g(o&&o.code!=="ENOENT"?`Java: ${o.message}`:"Java was not found. Install JDK 11 or newer, or set its path in the data source"))})),j.set(s,e)),e}h(ue,"versionOf");var pe=h(s=>s==null?"-":Buffer.from(s,"utf8").toString("base64"),"b64"),he=h(s=>[-7,16].includes(s)?"bool":[-6,5,4,-5,6,7,8,2,3].includes(s)?"number":[91,92,93,2013,2014,-101,-102,-155].includes(s)?"date":[-2,-3,-4,2004].includes(s)?"binary":"text","kindOf"),me=h((s,e)=>s==="jdbcms"?e.replace(/(\(\))? identity$/i,""):s==="jdbcpg"?{smallserial:"int2",serial:"int4",bigserial:"int8"}[e]??e:e,"bare"),D=class{constructor(e,r,a){this.child=e;this.kind=a;let o=L.here,[,,l,u]=Q.exec(r)??[];if(o?.also(()=>this.lose("The connection is closed")),l&&o&&!/^(localhost|127\.|\[::1])/.test(l)){let n=this,p=o.watch({remoteAddress:l.replace(/^\[|\]$/g,""),remotePort:Number(u),get bytesWritten(){return n.asked},get bytesRead(){return n.answered},aside:!0,destroy:h(t=>n.lose(t.message),"destroy")});e.once("exit",p)}le({input:e.stdout}).on("line",n=>{this.answered++;let p;try{p=JSON.parse(n)}catch{return}if(p.unstoppable){d(_,"FORCED"),e.kill();return}let t=this.waiting;t?(this.waiting=void 0,t(p)):this.queue.push(p)}),e.stderr.on("data",n=>{this.stderr=(this.stderr+n).slice(-4e3)});let d=h((n,p)=>{if(!this.open)return;this.open=!1;let t={error:{message:n,code:p,ours:!0}},i=this.waiting;this.waiting=void 0,i?i(t):this.queue.push(t)},"gone");this.lose=n=>{d(n),e.kill()},e.on("error",n=>d(n.code==="ENOENT"?"Java was not found. Install a JDK, version 11 or newer, or set the path to java in this data source.":n.message)),e.on("exit",n=>d(/jdk\.compiler/.test(this.stderr)?"This Java can only run finished programs. Install a JDK, version 11 or newer, instead of a JRE.":`The Java process ended (${n}).${this.stderr?`
${this.stderr.trim()}`:""}`)),e.stdin.on("error",()=>{})}child;kind;static{h(this,"JdbcConnection")}version="";open=!0;stderr="";waiting;queue=[];asked=0;answered=0;next(){let e=this.queue.shift();return e?Promise.resolve(e):this.open?new Promise(r=>{this.waiting=r}):Promise.resolve({error:{message:"The connection is closed",ours:!0}})}write(e,...r){this.asked++,this.child.stdin.write([e,...r.map(pe)].join(" ")+`
`)}async call(e,r,a={columns(){},rows:h(()=>!0,"rows")},o=!1){this.write(e,...r);let l=[],u=!1,d;for(;;){let n=await this.next();if(n.gone&&(this.open=!1,this.child.kill()),n.done){if(d)throw d;return n.done}if(n.error)throw new g(n.error.message,{code:n.error.code??"",lost:B.test(n.error.code),...n.error.ours||/From another machine only/.test(n.error.message)?{}:I(n.error)});try{if(n.cols){l=n.cols.map(([p,t,i])=>({name:p,type:t,kind:he(i)})),a.columns(l),u=!1;continue}u||=!await a.rows(n.rows.map(p=>p.map((t,i)=>typeof t=="string"&&l[i].kind==="number"?J(t):t))),this.write(u&&!o?"STOP":"NEXT")}catch(p){d=p,n.rows&&this.write("STOP")}}}stopped=!1;count=0;busy=!1;tx=!1;implicit=!1;undone(e,r=""){return this.kind==="jdbcora"?O(e,this.kind):/^(57014|70100)$/.test(r)&&!P(e)}async run(e,r,a={}){this.stopped=!1,this.busy=!0,this.count++;let o=G(e,this.kind),l=o?a.maxRows&&Number.isFinite(a.maxRows)?a.maxRows:0:this.kind==="jdbcora"?-1:0,u=!0,d=await this.call("RUN",[this.kind==="jdbcora"?U(e):this.kind==="jdbcms"?K(e.replace(/;\s*$/,"")):e.replace(/;\s*$/,""),String(l),...(a.params??[]).flatMap(n=>[n.kind??(typeof n.value=="number"?"number":typeof n.value=="boolean"?"bool":"text"),n.value===null?null:String(n.kind==="number"&&typeof n.value=="boolean"?Number(n.value):n.value)])],r,!o).then(n=>(u=!1,n)).catch(n=>{let p=n.message==="Cancelled"&&n.code==="57014";throw this.stopped&&!o&&!p&&!this.undone(e,n.code)&&(n.lost=!0),n}).finally(async()=>{this.busy=!1,this.implicit||=/implicit_transactions|ansi_defaults/i.test(e),(u||this.implicit||!O(e,this.kind)||/tran/i.test(e))&&await this.look()});return{...d.affected!==void 0?{affected:d.affected}:{},...d.messages?.length?{messages:d.messages}:{}}}async meta(e,r,a){let o=[],l=[],u=await this.call("META",[e,r??null,a??null],{columns:h(n=>{l=n.map(p=>p.name.toUpperCase())},"columns"),rows:h(n=>{for(let p of n)o.push(Object.fromEntries(p.map((t,i)=>[l[i],t])));return!0},"rows")});if(u.value!==void 0)return[{VALUE:u.value}];let d={fk:"FKTABLE",procedures:"PROCEDURE",functions:"FUNCTION"}[e]??"TABLE";return o.filter(n=>(!r||(n[`${d}_SCHEM`]??r)===r||n[`${d}_CAT`]===r)&&(a===void 0||(n[`${d}_NAME`]??a)===a))}async look(){this.open&&this.kind==="jdbcms"&&await this.call("RUN",["SELECT @@TRANCOUNT","0"],{columns(){},rows:h(e=>{let r=e[0]?.[0];return/^\d+$/.test(String(r))&&(this.tx=Number(r)>0),!0},"rows")}).catch(()=>{})}inTx(){return this.kind==="jdbcms"?this.open&&this.tx:void 0}async cancel(){if(!this.busy)return;this.stopped=!0,this.write("CANCEL");let e=this.count;this.kind!=="jdbcora"&&F(async()=>this.write("CANCEL"),()=>this.open&&this.busy&&this.count===e)}lose=h(()=>{},"lose");async close(){this.open&&(this.write("CLOSE"),this.open=!1,await new Promise(e=>{let r=setTimeout(()=>this.child.kill(),1500);this.child.once("exit",()=>{clearTimeout(r),e()})}))}async begin(e){await this.call("BEGIN",[e??null]),this.tx=!0}async commit(){try{this.kind==="jdbcms"&&await this.call("RUN",[$(1),"0"]),await this.call("COMMIT",[])}finally{await this.look()}}async rollback(){try{await this.call("ROLLBACK",[])}finally{await this.look()}}async use(e){await this.call("SCHEMA",[e])}};async function fe(){let s=b(C(),"jdbc",`bridge-${X("sha256").update(k).digest("hex").slice(0,16)}`),e=b(s,"Bridge.java");if(await oe(e,"utf8").catch(()=>"")===k)return e;await Z(s,{recursive:!0});let r=`${e}.${ie()}`;return await te(r,k),await ee(r,e),e}h(fe,"bridge");var ge=h(s=>/^(0A000|HYC00|IM001)$/.test(s.code??"")||/^((this )?(method|function|operation|feature) (is )?)?(not (yet )?(supported|implemented)|unsupported)[.!]?$/i.test(s.message.trim()),"noSuch"),be={jdbcms:Y,jdbcpg:V,jdbcora:z},Ie={params:"question",async connect(s){let e=s.source.jdbc;if(!e?.url)throw new g("Enter a JDBC URL");let r=v.find(t=>t.id===e.preset),a=(e.jars??"").split(/[\n;]/).map(t=>t.trim().replace(/^~(?=[/\\])/,T())).filter(Boolean);for(let t of a)if(!M(t))throw new g(`Driver file not found: ${t}`);if(!a.length&&de(e.preset??"").length)throw new g("Download the driver files first",{code:"JARS_MISSING"});let o=a.length?a:(r?.jars??[]).map(t=>w(t.path));if(!o.length)throw new g("Add the path of the JDBC driver file (.jar)");let l=await fe(),u=e.java||(process.env.JAVA_HOME?b(process.env.JAVA_HOME,"bin","java"):"java"),d=s.away?await ue(u):0;if(d>23)throw new g(`Java ${d} cannot keep a JDBC driver on the way over another machine. Choose Java 11 to 23 in the data source settings, or connect from this computer always`);if(L.here?.ended)throw new g("The connection is closed");let n=re(u,[...d?[`-Dodbt.port=${s.port}`,...d>11?["-Djava.security.manager=allow"]:[]]:[],"-Dfile.encoding=UTF-8","-Dderby.stream.error.field=java.lang.System.err","--class-path",o.join(ce),l],{stdio:["pipe","pipe","pipe"],windowsHide:!0,cwd:b(C(),"jdbc")}),p=new D(n,e.url,s.source.kind);try{let t=await p.call("OPEN",[e.url,e.driverClass||r?.driverClass||"",s.user??null,s.password??null,s.source.readOnly?"1":"0",...Object.entries(s.options).flat()]);return p.version=t.product,p}catch(t){throw n.kill(),t}},async schemas(s){let e=s,r=(await e.meta("current"))[0]?.VALUE;return(await e.meta("schemas")).map(a=>({name:String(a.TABLE_SCHEM??a.TABLE_CAT),current:(a.TABLE_SCHEM??a.TABLE_CAT)===r}))},async objects(s,e){let r=s,a=[];for(let l of await r.meta("tables",e)){let u=String(l.TABLE_TYPE??"TABLE").toUpperCase();if(/INDEX|SEQUENCE/.test(u)){/SEQUENCE/.test(u)&&a.push({name:l.TABLE_NAME,kind:"sequence"});continue}a.push({name:l.TABLE_NAME,kind:/MATERIALIZED/.test(u)?"matview":/VIEW/.test(u)?"view":/SYNONYM|ALIAS/.test(u)?"synonym":"table",...l.REMARKS?{comment:l.REMARKS}:{}})}let o=new Set;for(let[l,u,d]of[["procedures","PROCEDURE_NAME","procedure"],["functions","FUNCTION_NAME","function"]])for(let n of await r.meta(l,e).catch(()=>[]))o.has(n[u])||(o.add(n[u]),a.push({name:n[u],kind:d}));return a},async describe(s,e,r){let a=s,o=new W(e),l=h(t=>t==null?"":String(t),"str");for(let t of await a.meta("tables",e,r))if(!/INDEX|SEQUENCE/.test(l(t.TABLE_TYPE).toUpperCase())){let i=o.get(t.TABLE_NAME,/VIEW/.test(l(t.TABLE_TYPE).toUpperCase())?"view":"table");t.REMARKS&&(i.comment=t.REMARKS)}for(let t of await a.meta("columns",e,r)){let i=me(a.kind,l(t.TYPE_NAME)),m=t.COLUMN_SIZE,S=t.DECIMAL_DIGITS,E=/\(/.test(i)?i:a.kind==="jdbcpg"&&/^(var)?bit$/.test(i)&&m?`${i}(${m})`:a.kind==="jdbcms"&&/^(n?varchar|varbinary)$/i.test(i)&&m>8e3?`${i}(max)`:/CHAR|^VARBINARY|^BINARY$|^RAW$/i.test(i)&&!/LARGE|LONG/i.test(i)&&m&&m<1e7?/^CHARACTER VARYING$/i.test(i)?`VARCHAR(${m})`:/ FOR BIT DATA/i.test(i)?i.replace("()",`(${m})`):`${i}(${m})`:/^(DECIMAL|NUMERIC)$/i.test(i)&&m?`${i}(${m},${S??0})`:i;o.find(t.TABLE_NAME)?.columns.push({name:t.COLUMN_NAME,type:E,nullable:Number(t.NULLABLE)!==0,default:t.IS_AUTOINCREMENT==="YES"?null:t.COLUMN_DEF??null,...t.REMARKS?{comment:t.REMARKS}:{},...t.IS_AUTOINCREMENT==="YES"?{auto:!0}:{},...t.IS_GENERATEDCOLUMN==="YES"&&t.IS_AUTOINCREMENT!=="YES"||a.kind==="jdbcms"&&i==="timestamp"?{generated:!0}:{}})}if(a.kind==="jdbcms"&&o.all().some(t=>t.columns.some(i=>i.generated&&i.type!=="timestamp")))for(let t of await N(s,`SELECT OBJECT_NAME(object_id) AS t, name AS n, definition AS d FROM sys.computed_columns WHERE OBJECT_SCHEMA_NAME(object_id) = ${y("sqlserver",e)}${r===void 0?"":` AND OBJECT_NAME(object_id) = ${y("sqlserver",r)}`}`)){let i=o.find(t.t)?.columns.find(m=>m.name===t.n);i&&(i.default=t.d)}if(a.kind==="jdbcpg"&&o.all().some(t=>t.columns.some(i=>i.auto)))for(let t of await N(s,`SELECT t.relname AS t, a.attname AS n, pg_get_expr(d.adbin, d.adrelid) AS d, quote_ident(m.nspname) || '.' || quote_ident(s.relname) AS s, pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) AS o FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_depend p ON p.classid = 'pg_catalog.pg_attrdef'::regclass AND p.objid = d.oid AND p.refclassid = 'pg_catalog.pg_class'::regclass JOIN pg_catalog.pg_class s ON s.oid = p.refobjid AND s.relkind = 'S' JOIN pg_catalog.pg_namespace m ON m.oid = s.relnamespace JOIN pg_catalog.pg_class t ON t.oid = d.adrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE n.nspname = ${y("postgres",e)}${r===void 0?"":` AND t.relname = ${y("postgres",r)}`}`)){let i=o.find(t.t)?.columns.find(m=>m.name===t.n);!i||t.s===t.o&&/^nextval\('(?:[^']|'')+'::regclass\)$/.test(t.d)||(delete i.auto,i.default=t.d)}let u={0:"CASCADE",1:"RESTRICT",2:"SET NULL",3:"NO ACTION",4:"SET DEFAULT"},d=be[a.kind],n=d&&await q(()=>d(s,o,e,r),()=>s.open).then(()=>!0,()=>!1),p=n===!1&&/^(Microsoft SQL Server|PostgreSQL|Oracle)\b/i.test(a.version);for(let t of o.all()){if(t.kind!=="table")continue;let i=new Set,m=!p;p&&(t.indexes=[],i.add("indexes"),a.kind==="jdbcms"&&i.add("direction"));let S=h(async(c,f)=>await a.meta(f,e,t.name).catch(ne=>{i.add(c),ge(ne)||(m=!1)})??[],"read"),E=t.primaryKey?[]:(await S("primary key","pk")).sort((c,f)=>c.KEY_SEQ-f.KEY_SEQ);E.length&&(t.primaryKey={name:E[0].PK_NAME??"",columns:E.map(c=>c.COLUMN_NAME)});for(let c of await S("foreign keys","fk"))o.foreignKey(t.name,c.FK_NAME??"",{column:c.FKCOLUMN_NAME,refSchema:c.PKTABLE_SCHEM??c.PKTABLE_CAT??"",refTable:c.PKTABLE_NAME,refColumn:c.PKCOLUMN_NAME,onDelete:u[c.DELETE_RULE]??"",onUpdate:u[c.UPDATE_RULE]??""});let R=h(()=>{i.size&&Object.assign(t,{unknown:[...i],...m?{spare:m}:{}})},"tell");if(n||p){R();continue}let x=new Set,A=h((c,f)=>`${c}\0${f}`,"id");for(let c of await S("indexes","index"))c.INDEX_NAME&&c.COLUMN_NAME&&(o.index(t.name,c.INDEX_NAME,c.COLUMN_NAME,!c.NON_UNIQUE),c.ASC_OR_DESC==="D"&&x.add(A(c.INDEX_NAME,c.COLUMN_NAME)));for(let c of t.indexes)c.columns.some(f=>x.has(A(c.name,f)))&&(c.body=`(${c.columns.map(f=>H(a.kind,f)+(x.has(A(c.name,f))?" DESC":"")).join(", ")})`);R(),t.indexes=t.indexes.filter(c=>c.columns.join("\0")!==(t.primaryKey?.columns.join("\0")??"")&&!t.foreignKeys.some(f=>f.columns.join("\0")===c.columns.join("\0")&&!c.unique))}return o.all()}};export{C as a,w as b,de as c,Re as d,ge as e,Ie as f};
