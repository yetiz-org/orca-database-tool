import{createRequire as __cr}from'node:module';import{fileURLToPath as __fu}from'node:url';import{dirname as __dn}from'node:path';const require=__cr(import.meta.url),__filename=__fu(import.meta.url),__dirname=__dn(__filename);
import{a as p,b as y,k as C,m as T}from"./worker-chunk-BUAWPUAA.mjs";import{a as u}from"./worker-chunk-OT5ZEVJ3.mjs";import{execFile as L,spawn as k}from"node:child_process";import{createHash as M}from"node:crypto";import{existsSync as v}from"node:fs";import{mkdir as A,readFile as O,rename as x,writeFile as j}from"node:fs/promises";import{homedir as g}from"node:os";import{delimiter as R,join as f}from"node:path";import{createInterface as B}from"node:readline";var b=[{id:"h2",label:"H2",url:"jdbc:h2:tcp://localhost/~/test",driverClass:"org.h2.Driver",jars:[{path:"com/h2database/h2/2.3.232/h2-2.3.232.jar",sha1:"4fcc05d966ccdb2812ae8b9a718f69226c0cf4e2"}]},{id:"hsqldb",label:"HSQLDB",url:"jdbc:hsqldb:hsql://localhost/",driverClass:"org.hsqldb.jdbc.JDBCDriver",jars:[{path:"org/hsqldb/hsqldb/2.7.4/hsqldb-2.7.4.jar",sha1:"4aad3c109b5b04927d3bc663bf13535f830401ce"}]},{id:"derby",label:"Apache Derby",url:"jdbc:derby:/path/to/db",driverClass:"org.apache.derby.iapi.jdbc.AutoloadedDriver",jars:[{path:"org/apache/derby/derby/10.16.1.1/derby-10.16.1.1.jar",sha1:"f9ca2054b3e33ec3f3f19df4a7490352d82de54a"},{path:"org/apache/derby/derbyshared/10.16.1.1/derbyshared-10.16.1.1.jar",sha1:"77a3ec6b9791c7c29c76148c5d56fc1f3f12d638"}]},{id:"db2",label:"IBM Db2",url:"jdbc:db2://localhost:50000/SAMPLE",driverClass:"com.ibm.db2.jcc.DB2Driver",jars:[{path:"com/ibm/db2/jcc/12.1.0.0/jcc-12.1.0.0.jar",sha1:"698e98dc690b5af9fce88e1dd6405a256edc5e30"}]},{id:"snowflake",label:"Snowflake",url:"jdbc:snowflake://<account>.snowflakecomputing.com/?warehouse=<wh>&db=<db>",driverClass:"net.snowflake.client.jdbc.SnowflakeDriver",jars:[{path:"net/snowflake/snowflake-jdbc/3.19.0/snowflake-jdbc-3.19.0.jar",sha1:"c140820bf97a359b60fcda6cb648f5d292229a06"}]},{id:"vertica",label:"Vertica",url:"jdbc:vertica://localhost:5433/<db>",driverClass:"com.vertica.jdbc.Driver",jars:[{path:"com/vertica/jdbc/vertica-jdbc/24.3.0-0/vertica-jdbc-24.3.0-0.jar",sha1:"01f196936c81017ab7642103733c0eedf56470a7"}]},{id:"exasol",label:"Exasol",url:"jdbc:exa:localhost:8563",driverClass:"com.exasol.jdbc.EXADriver",jars:[{path:"com/exasol/exasol-jdbc/24.1.1/exasol-jdbc-24.1.1.jar",sha1:"61fb5f889367536891b8a2820393fb15179b502d"}]},{id:"sybase",label:"Sybase ASE (jTDS)",url:"jdbc:jtds:sybase://localhost:5000/<db>",driverClass:"net.sourceforge.jtds.jdbc.Driver",jars:[{path:"net/sourceforge/jtds/jtds/1.3.1/jtds-1.3.1.jar",sha1:"1527f2fc2f040898625370a1687d902aa0743bcc"}]},{id:"custom",label:"Other JDBC driver",url:"jdbc:",driverClass:"",jars:[]}];var w=`import java.io.*;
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
            case "CANCEL": Statement s = running; if (s != null) try { s.cancel(); } catch (SQLException ignored) { } break;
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
        if (to != -1 && !(to == port && host.matches("127\\\\.0\\\\.0\\\\.1|localhost"))) throw new SecurityException("From another machine only one server can be reached with JDBC, and not " + host + ":" + to);
      }
      @Override public void checkConnect(String host, int to, Object context) { checkConnect(host, to); }
    });
  }
  static void handle(String[] f) throws Exception {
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
        String q = m.getIdentifierQuoteString();
        send("{\\"done\\":{\\"product\\":" + str(m.getDatabaseProductName() + " " + m.getDatabaseProductVersion()) + ",\\"quote\\":" + str(q) + ",\\"tx\\":" + m.supportsTransactions() + "}}");
        break;
      }
      case "RUN": run(f); break;
      case "BEGIN":
        db.setAutoCommit(false);
        if (f[1] != null) try { db.setTransactionIsolation(level(f[1])); } catch (Exception e) { undo(); throw e; }
        ok();
        break;
      case "COMMIT": try { db.commit(); } catch (Exception e) { undo(); throw e; } db.setAutoCommit(true); ok(); break;
      case "ROLLBACK": undo(); ok(); break;
      case "SCHEMA": db.setSchema(f[1]); ok(); break;
      case "META": meta(f); break;
      case "CLOSE": db.close(); ok(); OUT.flush(); Runtime.getRuntime().halt(0); break;
      default: throw new IllegalArgumentException("Unknown request " + f[0]);
    }
  }
  /** What runs next is committed by itself again. Never without the rollback: the switch alone would commit what is open. */
  static void undo() throws SQLException {
    db.rollback();
    db.setAutoCommit(true);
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
      StringBuilder b = new StringBuilder("{\\"done\\":{");
      if (changed >= 0) b.append("\\"affected\\":").append(changed).append(',');
      b.append("\\"messages\\":[");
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
    for (int i = 0; i < n; i++) { types[i] = m.getColumnType(i + 1); b.append(i > 0 ? "," : "").append('[').append(str(m.getColumnLabel(i + 1))).append(',').append(str(m.getColumnTypeName(i + 1))).append(',').append(types[i]).append(']'); }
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
      case Types.TINYINT: case Types.SMALLINT: case Types.INTEGER: case Types.BIGINT: case Types.NUMERIC: case Types.DECIMAL: { BigDecimal d = r.getBigDecimal(i); b.append(d == null ? "null" : str(d.toPlainString())); return; }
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
  static String esc(DatabaseMetaData m, String s) throws SQLException { if (s == null) return null; String e = m.getSearchStringEscape(); return e == null || e.isEmpty() ? s : s.replace(e, e + e).replace("_", e + "_").replace("%", e + "%"); }
  static void ok() { send("{\\"done\\":{}}"); }
  static void error(Throwable e) {
    StringBuilder b = new StringBuilder();
    b.append(e instanceof ClassNotFoundException ? "Driver class not found: " + e.getMessage() : e.getMessage() == null ? e.toString() : e.getMessage());
    for (Throwable c = e.getCause(); c != null && b.length() < 4000; c = c.getCause()) if (c.getMessage() != null && b.indexOf(c.getMessage()) < 0) b.append("\\nCaused by: ").append(c.getMessage());
    send("{\\"error\\":{\\"message\\":" + str(b.toString()) + ",\\"code\\":" + str(e instanceof SQLException ? ((SQLException) e).getSQLState() : null) + "}}");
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
`;function h(){let s=process.platform==="darwin"?f(g(),"Library","Caches"):process.platform==="win32"?process.env.LOCALAPPDATA??g():process.env.XDG_CACHE_HOME??f(g(),".cache");return f(s,"orca-database-tool")}u(h,"cacheDir");var m=u(s=>f(h(),"jdbc",s.split("/").at(-1)),"jarPath"),I=u(s=>(b.find(t=>t.id===s)?.jars??[]).filter(t=>!v(m(t.path))).map(t=>t.path),"missingJars");async function z(s,t){let l=b.find(e=>e.id===s);if(!l)throw new p(`Unknown driver ${s}`);await A(f(h(),"jdbc"),{recursive:!0});for(let e of l.jars){if(v(m(e.path)))continue;t(e.path.split("/").at(-1));let o=await fetch(`https://repo1.maven.org/maven2/${e.path}`);if(!o.ok)throw new p(`Maven Central answered ${o.status} for ${e.path}`);let i=Buffer.from(await o.arrayBuffer());if(M("sha1").update(i).digest("hex")!==e.sha1)throw new p(`The downloaded file does not match its checksum: ${e.path}`);await j(m(e.path)+".part",i),await x(m(e.path)+".part",m(e.path))}}u(z,"downloadJars");var E=new Map;function P(s){let t=E.get(s);return t||(t=new Promise((l,e)=>L(s,["-version"],{windowsHide:!0,timeout:2e4},(o,i,a)=>{let n=/version "(?:1\.)?(\d+)/.exec(a)?.[1];if(n)return l(Number(n));E.delete(s),e(new p(o&&o.code!=="ENOENT"?`Java: ${o.message}`:"Java was not found. Install JDK 11 or newer, or set its path in the data source"))})),E.set(s,t)),t}u(P,"versionOf");var _=u(s=>s==null?"-":Buffer.from(s,"utf8").toString("base64"),"b64"),U=u(s=>[-7,16].includes(s)?"bool":[-6,5,4,-5,6,7,8,2,3].includes(s)?"number":[91,92,93,2013,2014].includes(s)?"date":[-2,-3,-4,2004].includes(s)?"binary":"text","kindOf"),S=class{constructor(t){this.child=t;B({input:t.stdout}).on("line",e=>{let o;try{o=JSON.parse(e)}catch{return}let i=this.waiting;i?(this.waiting=void 0,i(o)):this.queue.push(o)}),t.stderr.on("data",e=>{this.stderr=(this.stderr+e).slice(-4e3)});let l=u(e=>{if(!this.open)return;this.open=!1;let o={error:{message:e}},i=this.waiting;this.waiting=void 0,i?i(o):this.queue.push(o)},"gone");t.on("error",e=>l(e.code==="ENOENT"?"Java was not found. Install a JDK, version 11 or newer, or set the path to java in this data source.":e.message)),t.on("exit",e=>l(/jdk\.compiler/.test(this.stderr)?"This Java can only run finished programs. Install a JDK, version 11 or newer, instead of a JRE.":`The Java process ended (${e}).${this.stderr?`
${this.stderr.trim()}`:""}`)),t.stdin.on("error",()=>{})}child;static{u(this,"JdbcConnection")}version="";open=!0;stderr="";waiting;queue=[];next(){let t=this.queue.shift();return t?Promise.resolve(t):this.open?new Promise(l=>{this.waiting=l}):Promise.resolve({error:{message:"The connection is closed"}})}write(t,...l){this.child.stdin.write([t,...l.map(_)].join(" ")+`
`)}async call(t,l,e={columns(){},rows:u(()=>!0,"rows")}){this.write(t,...l);let o=[],i;for(;;){let a=await this.next();if(a.done){if(i)throw i;return a.done}if(a.error)throw new p(a.error.message,{code:a.error.code??"",.../From another machine only/.test(a.error.message)?{}:y(a.error)});try{if(a.cols){o=a.cols.map(([c,r,d])=>({name:c,type:r,kind:U(d)})),e.columns(o);continue}let n=await e.rows(a.rows.map(c=>c.map((r,d)=>typeof r=="string"&&o[d].kind==="number"?C(r):r)));this.write(n?"NEXT":"STOP")}catch(n){i=n,a.rows&&this.write("STOP")}}}async run(t,l,e={}){let o=e.maxRows&&Number.isFinite(e.maxRows)?e.maxRows:0,i=await this.call("RUN",[t.replace(/;\s*$/,""),String(o),...(e.params??[]).flatMap(a=>[a.kind??(typeof a.value=="number"?"number":typeof a.value=="boolean"?"bool":"text"),a.value===null?null:String(a.value)])],l);return{...i.affected!==void 0?{affected:i.affected}:{},...i.messages?.length?{messages:i.messages}:{}}}async meta(t,l,e){let o=[],i=[],a=await this.call("META",[t,l??null,e??null],{columns:u(n=>{i=n.map(c=>c.name.toUpperCase())},"columns"),rows:u(n=>{for(let c of n)o.push(Object.fromEntries(c.map((r,d)=>[i[d],r])));return!0},"rows")});return a.value!==void 0?[{VALUE:a.value}]:o}async cancel(){this.write("CANCEL")}async close(){this.open&&(this.write("CLOSE"),this.open=!1,setTimeout(()=>this.child.kill(),1500).unref?.())}async begin(t){await this.call("BEGIN",[t??null])}async commit(){await this.call("COMMIT",[])}async rollback(){await this.call("ROLLBACK",[])}async use(t){await this.call("SCHEMA",[t])}},Z={params:"question",async connect(s){let t=s.source.jdbc;if(!t?.url)throw new p("Enter a JDBC URL");let l=b.find(d=>d.id===t.preset),e=(t.jars??"").split(/[\n;]/).map(d=>d.trim().replace(/^~(?=[/\\])/,g())).filter(Boolean);for(let d of e)if(!v(d))throw new p(`Driver file not found: ${d}`);if(!e.length&&I(t.preset??"").length)throw new p("Download the driver files first",{code:"JARS_MISSING"});let o=e.length?e:(l?.jars??[]).map(d=>m(d.path));if(!o.length)throw new p("Add the path of the JDBC driver file (.jar)");let i=f(h(),"jdbc","Bridge.java");await A(f(h(),"jdbc"),{recursive:!0}),await O(i,"utf8").catch(()=>"")!==w&&await j(i,w);let a=t.java||(process.env.JAVA_HOME?f(process.env.JAVA_HOME,"bin","java"):"java"),n=s.away?await P(a):0;if(n>23)throw new p(`Java ${n} cannot keep a JDBC driver on the way over another machine. Choose Java 11 to 23 in the data source settings, or connect from this computer always`);let c=k(a,[...n?[`-Dodbt.port=${s.port}`,...n>11?["-Djava.security.manager=allow"]:[]]:[],"-Dfile.encoding=UTF-8","-Dderby.stream.error.field=java.lang.System.err","--class-path",o.join(R),i],{stdio:["pipe","pipe","pipe"],windowsHide:!0,cwd:f(h(),"jdbc")}),r=new S(c);try{let d=await r.call("OPEN",[t.url,t.driverClass||l?.driverClass||"",s.user??null,s.password??null,s.source.readOnly?"1":"0",...Object.entries(s.options).flat()]);return r.version=d.product,r}catch(d){throw c.kill(),d}},async schemas(s){let t=s,l=(await t.meta("current"))[0]?.VALUE;return(await t.meta("schemas")).map(e=>({name:String(e.TABLE_SCHEM??e.TABLE_CAT),current:(e.TABLE_SCHEM??e.TABLE_CAT)===l}))},async objects(s,t){let l=s,e=[];for(let i of await l.meta("tables",t)){let a=String(i.TABLE_TYPE??"TABLE").toUpperCase();if(/INDEX|SEQUENCE/.test(a)){/SEQUENCE/.test(a)&&e.push({name:i.TABLE_NAME,kind:"sequence"});continue}e.push({name:i.TABLE_NAME,kind:/MATERIALIZED/.test(a)?"matview":/VIEW/.test(a)?"view":/SYNONYM|ALIAS/.test(a)?"synonym":"table",...i.REMARKS?{comment:i.REMARKS}:{}})}let o=new Set;for(let[i,a,n]of[["procedures","PROCEDURE_NAME","procedure"],["functions","FUNCTION_NAME","function"]])for(let c of await l.meta(i,t).catch(()=>[]))o.has(c[a])||(o.add(c[a]),e.push({name:c[a],kind:n}));return e},async describe(s,t,l){let e=s,o=new T(t),i=u(n=>n==null?"":String(n),"str");for(let n of await e.meta("tables",t,l))if(!/INDEX|SEQUENCE/.test(i(n.TABLE_TYPE).toUpperCase())){let c=o.get(n.TABLE_NAME,/VIEW/.test(i(n.TABLE_TYPE).toUpperCase())?"view":"table");n.REMARKS&&(c.comment=n.REMARKS)}for(let n of await e.meta("columns",t,l)){let c=i(n.TYPE_NAME),r=n.COLUMN_SIZE,d=n.DECIMAL_DIGITS,N=/\(/.test(c)?c:/CHAR|^VARBINARY|^BINARY$/i.test(c)&&!/LARGE|LONG/i.test(c)&&r&&r<1e7?/^CHARACTER VARYING$/i.test(c)?`VARCHAR(${r})`:/ FOR BIT DATA/i.test(c)?c.replace("()",`(${r})`):`${c}(${r})`:/^(DECIMAL|NUMERIC)$/i.test(c)&&r?`${c}(${r},${d??0})`:c;o.find(n.TABLE_NAME)?.columns.push({name:n.COLUMN_NAME,type:N,nullable:Number(n.NULLABLE)!==0,default:n.IS_AUTOINCREMENT==="YES"?null:n.COLUMN_DEF??null,...n.REMARKS?{comment:n.REMARKS}:{},...n.IS_AUTOINCREMENT==="YES"?{auto:!0}:{},...n.IS_GENERATEDCOLUMN==="YES"&&n.IS_AUTOINCREMENT!=="YES"?{generated:!0}:{}})}let a={0:"CASCADE",1:"RESTRICT",2:"SET NULL",3:"NO ACTION",4:"SET DEFAULT"};for(let n of o.all()){if(n.kind!=="table")continue;let c=(await e.meta("pk",t,n.name).catch(()=>[])).sort((r,d)=>r.KEY_SEQ-d.KEY_SEQ);c.length&&(n.primaryKey={name:c[0].PK_NAME??"",columns:c.map(r=>r.COLUMN_NAME)});for(let r of await e.meta("fk",t,n.name).catch(()=>[]))o.foreignKey(n.name,r.FK_NAME??"",{column:r.FKCOLUMN_NAME,refSchema:r.PKTABLE_SCHEM??r.PKTABLE_CAT??"",refTable:r.PKTABLE_NAME,refColumn:r.PKCOLUMN_NAME,onDelete:a[r.DELETE_RULE]??"",onUpdate:a[r.UPDATE_RULE]??""});for(let r of await e.meta("index",t,n.name).catch(()=>[]))r.INDEX_NAME&&r.COLUMN_NAME&&o.index(n.name,r.INDEX_NAME,r.COLUMN_NAME,!r.NON_UNIQUE);n.indexes=n.indexes.filter(r=>r.columns.join("\0")!==(n.primaryKey?.columns.join("\0")??"")&&!n.foreignKeys.some(d=>d.columns.join("\0")===r.columns.join("\0")&&!r.unique))}return o.all()}};export{m as a,I as b,z as c,Z as d};
