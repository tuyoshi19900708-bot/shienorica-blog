// ローカル検証専用：Cloudflare D1 の API（prepare/bind/first/all/run/batch）を
// Node.js 標準の node:sqlite で再現する最小限の互換レイヤー。本番では使用しない。
import { DatabaseSync } from 'node:sqlite';

const READ_RE = /^\s*(SELECT|PRAGMA|WITH)\b/i;

function plain(row) {
  return row ? { ...row } : row;
}

class Statement {
  constructor(db, sql, binds = []) {
    this.db = db;
    this.sql = sql;
    this.binds = binds;
  }

  bind(...values) {
    for (const v of values) {
      if (v === undefined) throw new Error('D1 shim: undefined は bind できません: ' + this.sql);
    }
    return new Statement(this.db, this.sql, values);
  }

  _exec() {
    const stmt = this.db.raw.prepare(this.sql);
    if (READ_RE.test(this.sql)) {
      const rows = stmt.all(...this.binds).map(plain);
      return { results: rows, success: true, meta: { changes: 0 } };
    }
    const r = stmt.run(...this.binds);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }

  async first(column) {
    const row = this._exec().results[0] ?? null;
    if (column) return row ? row[column] : null;
    return row;
  }

  async all() { return this._exec(); }

  async run() { return this._exec(); }
}

export class D1Shim {
  constructor(path) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA foreign_keys = ON');
  }

  prepare(sql) { return new Statement(this, sql); }

  /** D1 の batch と同様に、全体を1つのトランザクションとして実行する */
  async batch(statements) {
    this.raw.exec('BEGIN');
    try {
      const out = statements.map((s) => s._exec());
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  close() { this.raw.close(); }
}
