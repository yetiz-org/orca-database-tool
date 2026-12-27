import java.io.*;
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
  static volatile Statement running;
  static Connection db;
  /** Whether the driver can tell if a connection still works. */
  static boolean tells;
  /** What was open could not be ended, so nobody knows what the next statement would be part of. */
  static boolean stuck;
  /** The commit just before failed and is taken back already. Asked for that once more, some drivers fail, though nothing is wrong. */
  static boolean undone;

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
            case "CANCEL": Statement s = running; if (s != null) try { s.cancel(); } catch (Throwable ignored) { } break; // Some fail in odd ways when it has just ended.
            default: WORK.add(f);
          }
        }
      } catch (IOException ignored) { }
      Runtime.getRuntime().halt(0); // The plugin went away.
    });
    reader.setDaemon(true);
    reader.start();
    for (;;) {
      String[] f = WORK.take();
      FLOW.clear();
      try { handle(f); } catch (Throwable e) { error(e); }
    }
  }
  /** A server may send its driver on to another one, which would be reached from this computer and not from the machine at the other end of this port. */
  static void stayOn(int port) {
    System.setSecurityManager(new SecurityManager() {
      @Override public void checkPermission(java.security.Permission p) { }
      @Override public void checkPermission(java.security.Permission p, Object context) { }
      @Override public void checkConnect(String host, int to) {
        // -1 asks for the address of a name.
        if (to != -1 && !(to == port && host.matches("127\\.0\\.0\\.1|localhost"))) throw new SecurityException("From another machine only one server can be reached with JDBC, and not " + host + ":" + to);
      }
      @Override public void checkConnect(String host, int to, Object context) { checkConnect(host, to); }
    });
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
        tells = works();
        DatabaseMetaData m = db.getMetaData();
        String q = m.getIdentifierQuoteString();
        send("{\"done\":{\"product\":" + str(m.getDatabaseProductName() + " " + m.getDatabaseProductVersion()) + ",\"quote\":" + str(q) + ",\"tx\":" + m.supportsTransactions() + "}}");
        break;
      }
      case "RUN": run(f); break;
      case "BEGIN":
        db.setAutoCommit(false);
        if (f[1] != null) try { db.setTransactionIsolation(level(f[1])); } catch (Exception e) { undo(e); throw e; }
        ok();
        break;
      case "COMMIT": try { db.commit(); } catch (Exception e) { undo(e); throw e; } auto(); ok(); break;
      case "ROLLBACK": if (!nothing) try { db.rollback(); } catch (Exception e) { stuck = true; throw e; } auto(); ok(); break;
      case "SCHEMA": db.setSchema(f[1]); ok(); break;
      case "META": meta(f); break;
      // Some drivers commit what is open when they close.
      case "CLOSE": if (!db.getAutoCommit()) db.rollback(); db.close(); ok(); OUT.flush(); Runtime.getRuntime().halt(0); break;
      default: throw new IllegalArgumentException("Unknown request " + f[0]);
    }
  }
  /** After `e`, which is what is told, also when this fails. */
  static void undo(Exception e) {
    try { db.rollback(); auto(); undone = true; } catch (Exception x) { stuck = true; e.addSuppressed(x); }
  }
  /** What runs next is committed by itself again. Only after a commit or a rollback: the switch alone would commit what is open. */
  static void auto() { try { db.setAutoCommit(true); } catch (Exception e) { stuck = true; } }
  static boolean works() { try { return db.isValid(5); } catch (Throwable e) { return false; } }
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
    long max = Long.parseLong(f[2]);
    boolean prepared = f.length > 3;
    try (Statement s = prepared ? db.prepareStatement(f[1]) : db.createStatement()) {
      running = s;
      if (max > 0 && max < Integer.MAX_VALUE) try { s.setMaxRows((int) max); } catch (SQLException ignored) { }
      try { s.setFetchSize(500); } catch (SQLException ignored) { }
      boolean rs;
      if (prepared) {
        PreparedStatement p = (PreparedStatement) s;
        for (int i = 3; i + 1 < f.length; i += 2) bind(p, (i - 1) / 2, f[i], f[i + 1]);
        rs = p.execute();
      } else rs = s.execute(f[1]);
      long changed = -1;
      for (;;) {
        if (rs) { try (ResultSet r = s.getResultSet()) { if (!rows(r)) break; } }
        else { long n = s.getUpdateCount(); if (n < 0) break; changed = Math.max(changed, 0) + n; }
        try { rs = s.getMoreResults(); } catch (SQLFeatureNotSupportedException e) { break; }
      }
      StringBuilder b = new StringBuilder("{\"done\":{");
      if (changed >= 0) b.append("\"affected\":").append(changed).append(',');
      b.append("\"messages\":[");
      int n = 0;
      for (SQLWarning w = s.getWarnings(); w != null && n < 50; w = w.getNextWarning()) b.append(n++ > 0 ? "," : "").append(str(w.getMessage()));
      send(b.append("]}}").toString());
    } finally { running = null; }
  }
  static void bind(PreparedStatement p, int i, String kind, String v) throws SQLException {
    if (v == null) p.setObject(i, null);
    else if ("number".equals(kind)) p.setBigDecimal(i, new BigDecimal(v));
    else if ("bool".equals(kind)) p.setBoolean(i, v.equalsIgnoreCase("true") || v.equals("1"));
    else if ("binary".equals(kind)) { byte[] b = new byte[(v.length() - 2) / 2]; for (int k = 0; k < b.length; k++) b[k] = (byte) Integer.parseInt(v.substring(2 + k * 2, 4 + k * 2), 16); p.setBytes(i, b); }
    else if ("date".equals(kind)) {
      if (v.matches("\\d{4}-\\d\\d-\\d\\d")) p.setDate(i, java.sql.Date.valueOf(v));
      else if (v.matches("\\d{4}-\\d\\d-\\d\\d[ T]\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?")) p.setTimestamp(i, Timestamp.valueOf(v.replace('T', ' ')));
      else if (v.matches("\\d\\d:\\d\\d:\\d\\d")) p.setTime(i, Time.valueOf(v));
      else p.setString(i, v);
    } else p.setString(i, v);
  }
  /** Sends one result set; false when the plugin wants no more. */
  static boolean rows(ResultSet r) throws Exception {
    ResultSetMetaData m = r.getMetaData();
    int n = m.getColumnCount();
    int[] types = new int[n];
    StringBuilder b = new StringBuilder("{\"cols\":[");
    for (int i = 0; i < n; i++) { types[i] = m.getColumnType(i + 1); b.append(i > 0 ? "," : "").append('[').append(str(m.getColumnLabel(i + 1))).append(',').append(str(m.getColumnTypeName(i + 1))).append(',').append(types[i]).append(']'); }
    send(b.append("]}").toString());
    int count = 0;
    b = new StringBuilder();
    while (r.next()) {
      b.append(count++ == 0 ? "{\"rows\":[[" : ",[");
      for (int i = 0; i < n; i++) { if (i > 0) b.append(','); cell(b, r, i + 1, types[i]); }
      b.append(']');
      if (count == 500 || b.length() > 4_000_000) { send(b.append("]}").toString()); b = new StringBuilder(); count = 0; if (!FLOW.take()) return false; }
    }
    if (count > 0) { send(b.append("]}").toString()); return FLOW.take(); }
    return true;
  }
  static void cell(StringBuilder b, ResultSet r, int i, int type) throws SQLException {
    switch (type) {
      case Types.TINYINT: case Types.SMALLINT: case Types.INTEGER: case Types.BIGINT: case Types.NUMERIC: case Types.DECIMAL: { BigDecimal d = r.getBigDecimal(i); b.append(d == null ? "null" : str(d.toPlainString())); return; }
      case Types.FLOAT: case Types.DOUBLE: case Types.REAL: { double d = r.getDouble(i); b.append(r.wasNull() ? "null" : Double.isFinite(d) ? r.getString(i).matches("-?[0-9.]+(E[+-]?[0-9]+)?") ? r.getString(i).replaceAll("\\.$", "") : Double.toString(d) : str(Double.toString(d))); return; }
      case Types.BOOLEAN: case Types.BIT: { boolean v = r.getBoolean(i); b.append(r.wasNull() ? "null" : v ? "true" : "false"); return; }
      case Types.BINARY: case Types.VARBINARY: case Types.LONGVARBINARY: case Types.BLOB: {
        byte[] v;
        if (type == Types.BLOB) { Blob x = r.getBlob(i); v = x == null ? null : x.getBytes(1, (int) Math.min(x.length(), 32 << 20)); } else v = r.getBytes(i);
        if (v == null) { b.append("null"); return; }
        b.append("\"0x");
        for (byte x : v) b.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16));
        b.append('"');
        return;
      }
      case Types.CLOB: case Types.NCLOB: { Clob x = r.getClob(i); b.append(x == null ? "null" : str(x.getSubString(1, (int) Math.min(x.length(), 32 << 20)))); return; }
      default: { String v = r.getString(i); b.append(v == null ? "null" : str(v)); }
    }
  }
  /** Catalog questions; `where` names a schema, or a catalog on databases that have only those. */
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
      case "current": send("{\"done\":{\"value\":" + str(cat ? db.getCatalog() : schema()) + "}}"); return;
      default: throw new IllegalArgumentException(f[1]);
    }
    try (ResultSet x = r) { rows(x); }
    ok();
  }
  static boolean usesCatalogs(DatabaseMetaData m) throws SQLException { try { return !m.supportsSchemasInDataManipulation() && m.supportsCatalogsInDataManipulation(); } catch (SQLException e) { return false; } }
  static String schema() { try { return db.getSchema(); } catch (Throwable e) { return null; } }
  static String esc(DatabaseMetaData m, String s) throws SQLException { if (s == null) return null; String e = m.getSearchStringEscape(); return e == null || e.isEmpty() ? s : s.replace(e, e + e).replace("_", e + "_").replace("%", e + "%"); }
  static void ok() { send("{\"done\":{}" + (stuck ? ",\"gone\":true" : "") + "}"); }
  static void error(Throwable e) {
    StringBuilder b = new StringBuilder();
    b.append(e instanceof ClassNotFoundException ? "Driver class not found: " + e.getMessage() : e.getMessage() == null ? e.toString() : e.getMessage());
    for (Throwable c = e.getCause(); c != null && b.length() < 4000; c = c.getCause()) if (c.getMessage() != null && b.indexOf(c.getMessage()) < 0) b.append("\nCaused by: ").append(c.getMessage());
    send("{\"error\":{\"message\":" + str(b.toString()) + ",\"code\":" + str(e instanceof SQLException ? ((SQLException) e).getSQLState() : null) + "}" + (gone(e) ? ",\"gone\":true" : "") + "}");
  }
  static synchronized void send(String line) { OUT.print(line); OUT.print('\n'); OUT.flush(); }
  static String str(String s) {
    if (s == null) return "null";
    StringBuilder b = new StringBuilder(s.length() + 2).append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 32 || c == 0x2028 || c == 0x2029 || Character.isSurrogate(c)) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }
}
