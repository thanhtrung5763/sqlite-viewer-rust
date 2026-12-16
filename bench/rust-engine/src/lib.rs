use napi::bindgen_prelude::*;
use napi_derive::napi;
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use std::io::Write;

#[napi]
pub struct RustDb { conn: Connection }

fn err(e: rusqlite::Error) -> Error { Error::from_reason(e.to_string()) }

/// Columnar batch format (little endian):
/// u32 ncols, u32 nrows, then per column: u32 name_len, name bytes;
/// then per column: nrows type tags (u8: 0 null,1 int,2 real,3 text,4 blob),
/// then values: int/real as 8 bytes, text/blob as u32 len + bytes.
#[napi]
impl RustDb {
  #[napi(constructor)]
  pub fn new(path: String) -> Result<Self> {
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(err)?;
    Ok(RustDb { conn })
  }

  #[napi]
  pub fn exec(&self, sql: String) -> Result<()> { self.conn.execute_batch(&sql).map_err(err) }

  /// Returns row objects (like the other drivers) for a fair "rows" comparison.
  #[napi]
  pub fn query_columnar(&self, sql: String) -> Result<Buffer> {
    let mut stmt = self.conn.prepare_cached(&sql).map_err(err)?;
    let ncols = stmt.column_count();
    let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut tags: Vec<Vec<u8>> = vec![Vec::new(); ncols];
    let mut vals: Vec<Vec<u8>> = vec![Vec::new(); ncols];
    let mut rows = stmt.raw_query();
    let mut n: u32 = 0;
    while let Some(row) = rows.next().map_err(err)? {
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
    let mut out = Vec::with_capacity(8 + vals.iter().map(|v| v.len()).sum::<usize>() + tags.len() * n as usize);
    out.extend_from_slice(&(ncols as u32).to_le_bytes());
    out.extend_from_slice(&n.to_le_bytes());
    for name in &names { out.extend_from_slice(&(name.len() as u32).to_le_bytes()); out.extend_from_slice(name.as_bytes()); }
    for c in 0..ncols { out.extend_from_slice(&(vals[c].len() as u32).to_le_bytes()); out.extend_from_slice(&tags[c]); out.extend_from_slice(&vals[c]); }
    Ok(out.into())
  }

  /// Streams a query straight to a CSV file entirely in Rust. Returns rows written.
  #[napi]
  pub fn export_csv(&self, sql: String, path: String) -> Result<u32> {
    let mut stmt = self.conn.prepare(&sql).map_err(err)?;
    let ncols = stmt.column_count();
    let f = std::fs::File::create(&path).map_err(|e| Error::from_reason(e.to_string()))?;
    let mut w = std::io::BufWriter::with_capacity(1 << 20, f);
    let io = |e: std::io::Error| Error::from_reason(e.to_string());
    let header: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    writeln!(w, "{}", header.join(",")).map_err(io)?;
    let mut rows = stmt.raw_query();
    let mut n = 0u32;
    let mut ibuf = itoa_buf();
    while let Some(row) = rows.next().map_err(err)? {
      for c in 0..ncols {
        if c > 0 { w.write_all(b",").map_err(io)?; }
        match row.get_ref_unwrap(c) {
          ValueRef::Null => {}
          ValueRef::Integer(i) => { ibuf.clear(); write!(ibuf, "{}", i).unwrap(); w.write_all(&ibuf).map_err(io)?; }
          ValueRef::Real(f) => { write!(w, "{}", f).map_err(io)?; }
          ValueRef::Text(t) => {
            if t.iter().any(|&b| b == b',' || b == b'"' || b == b'\n' || b == b'\r') {
              w.write_all(b"\"").map_err(io)?;
              for &b in t { if b == b'"' { w.write_all(b"\"\"").map_err(io)?; } else { w.write_all(&[b]).map_err(io)?; } }
              w.write_all(b"\"").map_err(io)?;
            } else { w.write_all(t).map_err(io)?; }
          }
          ValueRef::Blob(b) => {
            const H: &[u8; 16] = b"0123456789abcdef";
            w.write_all(b"x'").map_err(io)?;
            for &x in b { w.write_all(&[H[(x >> 4) as usize], H[(x & 15) as usize]]).map_err(io)?; }
            w.write_all(b"'").map_err(io)?;
          }
        }
      }
      w.write_all(b"\n").map_err(io)?;
      n += 1;
    }
    w.flush().map_err(io)?;
    Ok(n)
  }

  /// N single-cell updates inside one savepoint, then rollback (so the dataset is unchanged).
  #[napi]
  pub fn update_many(&self, n: u32) -> Result<()> {
    self.conn.execute_batch("SAVEPOINT b").map_err(err)?;
    {
      let mut st = self.conn.prepare_cached("UPDATE t SET name = ?1 WHERE id = ?2").map_err(err)?;
      for i in 0..n { st.execute(rusqlite::params![format!("x{}", i), (i as i64) * 97 % 1_000_000 + 1]).map_err(err)?; }
    }
    self.conn.execute_batch("ROLLBACK TO b; RELEASE b").map_err(err)
  }

  #[napi]
  pub fn close(&self) {}
}

fn itoa_buf() -> Vec<u8> { Vec::with_capacity(24) }
