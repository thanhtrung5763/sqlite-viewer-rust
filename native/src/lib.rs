//! Native SQLite engine for SQLite Studio.
//!
//! All database work runs on the libuv thread pool (napi `AsyncTask`), so the
//! extension host never blocks. A connection is guarded by a mutex; long
//! queries can be cancelled from the JS thread with `interrupt()`.

use napi::bindgen_prelude::*;
use napi::{Env, Task};
use napi_derive::napi;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, InterruptHandle, OpenFlags, Statement};
use std::io::Write;
use std::sync::{Arc, Mutex};

fn sql_err(e: rusqlite::Error) -> Error { Error::from_reason(e.to_string()) }
fn io_err(e: std::io::Error) -> Error { Error::from_reason(e.to_string()) }

/// Params arrive as a JSON array: null, number, string, bool, or {"$blob": "<hex>"}.
fn parse_params(json: &str) -> Result<Vec<Value>> {
  if json.is_empty() { return Ok(vec![]); }
  let v: serde_json::Value = serde_json::from_str(json).map_err(|e| Error::from_reason(e.to_string()))?;
  let arr = v.as_array().ok_or_else(|| Error::from_reason("params must be a JSON array"))?;
  arr.iter().map(|p| Ok(match p {
    serde_json::Value::Null => Value::Null,
    serde_json::Value::Bool(b) => Value::Integer(*b as i64),
    serde_json::Value::Number(n) => match n.as_i64() { Some(i) => Value::Integer(i), None => Value::Real(n.as_f64().unwrap_or(0.0)) },
    serde_json::Value::String(s) => Value::Text(s.clone()),
    serde_json::Value::Object(o) => match o.get("$blob").and_then(|h| h.as_str()) {
      Some(hex) => Value::Blob(decode_hex(hex)?),
      None => return Err(Error::from_reason("unsupported param object")),
    },
    serde_json::Value::Array(_) => return Err(Error::from_reason("unsupported param array")),
  })).collect()
}

fn decode_hex(s: &str) -> Result<Vec<u8>> {
  if s.len() % 2 != 0 { return Err(Error::from_reason("odd-length hex")); }
  (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| Error::from_reason(e.to_string()))).collect()
}

const HEX: &[u8; 16] = b"0123456789abcdef";

/// Columnar batch (little endian):
///   u32 ncols, u32 nrows
///   per column: u32 len + name bytes, u32 len + declared type bytes
///   per column: u32 vals_len, nrows type tags (0 null,1 int,2 real,3 text,4 blob), vals
///   (int/real = 8 bytes; text/blob = u32 len + bytes)
fn encode_columnar(stmt: &mut Statement, params: &[Value], max_rows: Option<u32>) -> Result<Vec<u8>> {
  let ncols = stmt.column_count();
  let meta: Vec<(String, String)> = stmt.columns().iter()
    .map(|c| (c.name().to_string(), c.decl_type().unwrap_or("").to_string())).collect();
  let mut tags: Vec<Vec<u8>> = vec![Vec::new(); ncols];
  let mut vals: Vec<Vec<u8>> = vec![Vec::new(); ncols];
  let mut rows = stmt.query(rusqlite::params_from_iter(params.iter())).map_err(sql_err)?;
  let mut n: u32 = 0;
  while let Some(row) = rows.next().map_err(sql_err)? {
    if max_rows.is_some_and(|m| n >= m) { break; }
    for c in 0..ncols {
      match row.get_ref_unwrap(c) {
        ValueRef::Null => tags[c].push(0),
        ValueRef::Integer(i) => { tags[c].push(1); vals[c].extend_from_slice(&i.to_le_bytes()); }
        ValueRef::Real(f) => { tags[c].push(2); vals[c].extend_from_slice(&f.to_le_bytes()); }
        ValueRef::Text(t) => { tags[c].push(3); vals[c].extend_from_slice(&(t.len() as u32).to_le_bytes()); vals[c].extend_from_slice(t); }
        ValueRef::Blob(b) => { tags[c].push(4); vals[c].extend_from_slice(&(b.len() as u32).to_le_bytes()); vals[c].extend_from_slice(b); }
      }
    }
    n += 1;
  }
  let mut out = Vec::with_capacity(8 + vals.iter().map(|v| v.len() + 4).sum::<usize>() + ncols * n as usize);
  out.extend_from_slice(&(ncols as u32).to_le_bytes());
  out.extend_from_slice(&n.to_le_bytes());
  for (name, ty) in &meta {
    out.extend_from_slice(&(name.len() as u32).to_le_bytes()); out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(&(ty.len() as u32).to_le_bytes()); out.extend_from_slice(ty.as_bytes());
  }
  for c in 0..ncols {
    out.extend_from_slice(&(vals[c].len() as u32).to_le_bytes());
    out.extend_from_slice(&tags[c]);
    out.extend_from_slice(&vals[c]);
  }
  Ok(out)
}

fn write_csv_text<W: Write>(w: &mut W, t: &[u8]) -> std::io::Result<()> {
  if t.iter().any(|&b| b == b',' || b == b'"' || b == b'\n' || b == b'\r') {
    w.write_all(b"\"")?;
    for chunk in t.split(|&b| b == b'"').enumerate() {
      if chunk.0 > 0 { w.write_all(b"\"\"")?; }
      w.write_all(chunk.1)?;
    }
    w.write_all(b"\"")
  } else { w.write_all(t) }
}

fn write_json_str<W: Write>(w: &mut W, s: &str) -> std::io::Result<()> {
  w.write_all(serde_json::to_string(s).unwrap().as_bytes())
}

fn write_sql_text<W: Write>(w: &mut W, t: &[u8]) -> std::io::Result<()> {
  w.write_all(b"'")?;
  for (i, chunk) in t.split(|&b| b == b'\'').enumerate() {
    if i > 0 { w.write_all(b"''")?; }
    w.write_all(chunk)?;
  }
  w.write_all(b"'")
}

fn write_hex<W: Write>(w: &mut W, b: &[u8]) -> std::io::Result<()> {
  let mut buf = Vec::with_capacity(b.len() * 2);
  for &x in b { buf.push(HEX[(x >> 4) as usize]); buf.push(HEX[(x & 15) as usize]); }
  w.write_all(&buf)
}

fn export(conn: &Connection, sql: &str, params: &[Value], path: &str, format: &str, table: &str) -> Result<u32> {
  let mut stmt = conn.prepare(sql).map_err(sql_err)?;
  let ncols = stmt.column_count();
  let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
  let f = std::fs::File::create(path).map_err(io_err)?;
  let mut w = std::io::BufWriter::with_capacity(1 << 20, f);
  let quoted_table = format!("\"{}\"", table.replace('"', "\"\""));
  let col_list = names.iter().map(|n| format!("\"{}\"", n.replace('"', "\"\""))).collect::<Vec<_>>().join(",");
  match format {
    "csv" => {
      for (i, n) in names.iter().enumerate() { if i > 0 { w.write_all(b",").map_err(io_err)?; } write_csv_text(&mut w, n.as_bytes()).map_err(io_err)?; }
      w.write_all(b"\n").map_err(io_err)?;
    }
    "json" => w.write_all(b"[").map_err(io_err)?,
    "sql" => w.write_all(b"BEGIN TRANSACTION;\n").map_err(io_err)?,
    _ => return Err(Error::from_reason(format!("unknown export format: {format}"))),
  }
  let mut rows = stmt.query(rusqlite::params_from_iter(params.iter())).map_err(sql_err)?;
  let mut n = 0u32;
  let mut num = String::with_capacity(32);
  while let Some(row) = rows.next().map_err(sql_err)? {
    let res: std::io::Result<()> = (|| {
      match format {
        "csv" => {
          for c in 0..ncols {
            if c > 0 { w.write_all(b",")?; }
            match row.get_ref_unwrap(c) {
              ValueRef::Null => {}
              ValueRef::Integer(i) => { num.clear(); use std::fmt::Write as _; let _ = write!(num, "{i}"); w.write_all(num.as_bytes())?; }
              ValueRef::Real(f) => write!(w, "{f}")?,
              ValueRef::Text(t) => write_csv_text(&mut w, t)?,
              ValueRef::Blob(b) => { w.write_all(b"x'")?; write_hex(&mut w, b)?; w.write_all(b"'")?; }
            }
          }
          w.write_all(b"\n")
        }
        "json" => {
          w.write_all(if n == 0 { b"\n  {" } else { b",\n  {" })?;
          for c in 0..ncols {
            if c > 0 { w.write_all(b", ")?; }
            write_json_str(&mut w, &names[c])?;
            w.write_all(b": ")?;
            match row.get_ref_unwrap(c) {
              ValueRef::Null => w.write_all(b"null")?,
              ValueRef::Integer(i) => write!(w, "{i}")?,
              ValueRef::Real(f) => if f.is_finite() { write!(w, "{f}")? } else { w.write_all(b"null")? },
              ValueRef::Text(t) => write_json_str(&mut w, &String::from_utf8_lossy(t))?,
              ValueRef::Blob(b) => { w.write_all(b"\"")?; write_hex(&mut w, b)?; w.write_all(b"\"")?; }
            }
          }
          w.write_all(b"}")
        }
        _ => {
          write!(w, "INSERT INTO {quoted_table} ({col_list}) VALUES (")?;
          for c in 0..ncols {
            if c > 0 { w.write_all(b",")?; }
            match row.get_ref_unwrap(c) {
              ValueRef::Null => w.write_all(b"NULL")?,
              ValueRef::Integer(i) => write!(w, "{i}")?,
              ValueRef::Real(f) => write!(w, "{f:?}")?,
              ValueRef::Text(t) => write_sql_text(&mut w, t)?,
              ValueRef::Blob(b) => { w.write_all(b"X'")?; write_hex(&mut w, b)?; w.write_all(b"'")?; }
            }
          }
          w.write_all(b");\n")
        }
      }
    })();
    res.map_err(io_err)?;
    n += 1;
  }
  match format {
    "json" => w.write_all(if n == 0 { b"]\n" } else { b"\n]\n" }).map_err(io_err)?,
    "sql" => w.write_all(b"COMMIT;\n").map_err(io_err)?,
    _ => {}
  }
  w.flush().map_err(io_err)?;
  Ok(n)
}

type Shared = Arc<Mutex<Option<Connection>>>;

fn with_conn<T>(shared: &Shared, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
  let guard = shared.lock().map_err(|_| Error::from_reason("connection lock poisoned"))?;
  let conn = guard.as_ref().ok_or_else(|| Error::from_reason("database is closed"))?;
  f(conn)
}

pub struct QueryTask { db: Shared, sql: String, params: String, max_rows: Option<u32> }
impl Task for QueryTask {
  type Output = Vec<u8>;
  type JsValue = Buffer;
  fn compute(&mut self) -> Result<Vec<u8>> {
    let params = parse_params(&self.params)?;
    with_conn(&self.db, |c| { let mut st = c.prepare_cached(&self.sql).map_err(sql_err)?; encode_columnar(&mut st, &params, self.max_rows) })
  }
  fn resolve(&mut self, _: Env, out: Vec<u8>) -> Result<Buffer> { Ok(out.into()) }
}

#[napi(object)]
pub struct RunResult { pub changes: i64, pub last_insert_rowid: i64 }

pub struct RunTask { db: Shared, sql: String, params: String }
impl Task for RunTask {
  type Output = (i64, i64);
  type JsValue = RunResult;
  fn compute(&mut self) -> Result<(i64, i64)> {
    let params = parse_params(&self.params)?;
    with_conn(&self.db, |c| {
      let mut st = c.prepare_cached(&self.sql).map_err(sql_err)?;
      let changes = st.execute(rusqlite::params_from_iter(params.iter())).map_err(sql_err)? as i64;
      Ok((changes, c.last_insert_rowid()))
    })
  }
  fn resolve(&mut self, _: Env, (changes, last_insert_rowid): (i64, i64)) -> Result<RunResult> { Ok(RunResult { changes, last_insert_rowid }) }
}

#[napi(object)]
pub struct StatementInfo { pub multiple: bool, pub readonly: bool, pub columns: u32 }

pub struct DescribeTask { db: Shared, sql: String }
impl Task for DescribeTask {
  type Output = (bool, bool, u32);
  type JsValue = StatementInfo;
  fn compute(&mut self) -> Result<(bool, bool, u32)> {
    with_conn(&self.db, |c| match c.prepare(&self.sql) {
      Ok(st) => Ok((false, st.readonly(), st.column_count() as u32)),
      Err(rusqlite::Error::MultipleStatement) => Ok((true, false, 0)),
      Err(e) => Err(sql_err(e)),
    })
  }
  fn resolve(&mut self, _: Env, (multiple, readonly, columns): (bool, bool, u32)) -> Result<StatementInfo> {
    Ok(StatementInfo { multiple, readonly, columns })
  }
}

pub struct BatchTask { db: Shared, sql: String }
impl Task for BatchTask {
  type Output = ();
  type JsValue = ();
  fn compute(&mut self) -> Result<()> { with_conn(&self.db, |c| c.execute_batch(&self.sql).map_err(sql_err)) }
  fn resolve(&mut self, _: Env, _: ()) -> Result<()> { Ok(()) }
}

pub struct ExportTask { db: Shared, sql: String, params: String, path: String, format: String, table: String }
impl Task for ExportTask {
  type Output = u32;
  type JsValue = u32;
  fn compute(&mut self) -> Result<u32> {
    let params = parse_params(&self.params)?;
    with_conn(&self.db, |c| export(c, &self.sql, &params, &self.path, &self.format, &self.table))
  }
  fn resolve(&mut self, _: Env, n: u32) -> Result<u32> { Ok(n) }
}

#[napi]
pub struct Database { db: Shared, interrupt: Arc<InterruptHandle> }

#[napi]
impl Database {
  /// Opens (or creates, when `create` is true) a database file.
  #[napi(factory)]
  pub fn open(path: String, readonly: bool, create: Option<bool>) -> Result<Database> {
    let mut flags = if readonly { OpenFlags::SQLITE_OPEN_READ_ONLY } else { OpenFlags::SQLITE_OPEN_READ_WRITE };
    if create.unwrap_or(false) && !readonly { flags |= OpenFlags::SQLITE_OPEN_CREATE; }
    flags |= OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&path, flags).map_err(sql_err)?;
    conn.busy_timeout(std::time::Duration::from_millis(2000)).map_err(sql_err)?;
    // The bundled SQLite defaults foreign_keys to ON; use SQLite's documented
    // default (OFF, like the sqlite3 CLI). Users can enable it per session.
    conn.pragma_update(None, "foreign_keys", false).map_err(sql_err)?;
    conn.set_prepared_statement_cache_capacity(64);
    let interrupt = Arc::new(conn.get_interrupt_handle());
    Ok(Database { db: Arc::new(Mutex::new(Some(conn))), interrupt })
  }

  /// Runs a statement that returns rows; resolves to a columnar batch.
  /// `max_rows` stops reading early (the query runner fetches limit + 1 to detect truncation).
  #[napi(ts_return_type = "Promise<Buffer>")]
  pub fn query(&self, sql: String, params_json: Option<String>, max_rows: Option<u32>) -> AsyncTask<QueryTask> {
    AsyncTask::new(QueryTask { db: self.db.clone(), sql, params: params_json.unwrap_or_default(), max_rows })
  }

  /// Classifies SQL without running it: single vs multiple statements, read-only, result columns.
  #[napi(ts_return_type = "Promise<StatementInfo>")]
  pub fn describe(&self, sql: String) -> AsyncTask<DescribeTask> {
    AsyncTask::new(DescribeTask { db: self.db.clone(), sql })
  }

  /// Runs one statement with parameters; resolves to changes + last insert rowid.
  #[napi(ts_return_type = "Promise<RunResult>")]
  pub fn run(&self, sql: String, params_json: Option<String>) -> AsyncTask<RunTask> {
    AsyncTask::new(RunTask { db: self.db.clone(), sql, params: params_json.unwrap_or_default() })
  }

  /// Runs one or more statements without parameters.
  #[napi(ts_return_type = "Promise<void>")]
  pub fn exec(&self, sql: String) -> AsyncTask<BatchTask> {
    AsyncTask::new(BatchTask { db: self.db.clone(), sql })
  }

  /// Streams a query to a file as csv, json or sql (INSERTs into `table`).
  #[napi(ts_return_type = "Promise<number>")]
  pub fn export(&self, sql: String, params_json: Option<String>, path: String, format: String, table: String) -> AsyncTask<ExportTask> {
    AsyncTask::new(ExportTask { db: self.db.clone(), sql, params: params_json.unwrap_or_default(), path, format, table })
  }

  /// Cancels the statement currently running on this connection, if any.
  #[napi]
  pub fn interrupt(&self) { self.interrupt.interrupt(); }

  /// True when no transaction is open. Returns null while another task holds the connection.
  #[napi]
  pub fn is_autocommit(&self) -> Option<bool> {
    self.db.try_lock().ok().and_then(|g| g.as_ref().map(|c| c.is_autocommit()))
  }

  #[napi]
  pub fn close(&self) -> Result<()> {
    let mut g = self.db.lock().map_err(|_| Error::from_reason("connection lock poisoned"))?;
    if let Some(c) = g.take() { c.close().map_err(|(_, e)| sql_err(e))?; }
    Ok(())
  }
}
