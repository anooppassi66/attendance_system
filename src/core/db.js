const mysql = require('mysql2/promise');
const config = require('../config');

const pool = mysql.createPool({
  ...config.db,
  connectionLimit: 20,
  timezone: 'Z',
  dateStrings: ['DATE'],
  decimalNumbers: true,
  namedPlaceholders: true,
  typeCast(field, next) {
    if (field.type === 'TINY' && field.length === 1) {
      const value = field.string();
      return value === null ? null : value === '1';
    }
    if (field.type === 'TIME') return field.string()?.slice(0, 5) ?? null;
    return next();
  },
});
// Keep CURRENT_TIMESTAMP and NOW() in UTC, matching the `timezone` option above.
pool.on('connection', (connection) => connection.query("SET time_zone = '+00:00'"));

const toCamel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const toSnake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camelRow = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [toCamel(k), v]));

// Column names come from validated schemas, never from raw client keys.
const column = (key) => {
  const name = toSnake(key);
  if (!/^[a-z_]+$/.test(name)) throw new Error(`Unsafe column name: ${key}`);
  return name;
};
const toValue = (v) => (Array.isArray(v) ? JSON.stringify(v) : v);

function wrap(executor) {
  const many = async (sql, params) => (await executor.query(sql, params))[0].map(camelRow);
  const run = async (sql, params) => (await executor.query(sql, params))[0];
  return {
    many,
    run,
    one: async (sql, params) => (await many(sql, params))[0],
    insert: async (table, values) => {
      const entries = Object.entries(values).filter(([, v]) => v !== undefined);
      const result = await run(
        `INSERT INTO ${table} (${entries.map(([k]) => column(k)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`,
        entries.map(([, v]) => toValue(v)),
      );
      return result.insertId;
    },
    /** Returns the number of rows matched by `where`. */
    update: async (table, where, values) => {
      const set = Object.entries(values).filter(([, v]) => v !== undefined);
      if (!set.length) return 0;
      const cond = Object.entries(where);
      const result = await run(
        `UPDATE ${table} SET ${set.map(([k]) => `${column(k)} = ?`).join(', ')} WHERE ${cond.map(([k]) => `${column(k)} = ?`).join(' AND ')}`,
        [...set, ...cond].map(([, v]) => toValue(v)),
      );
      return result.affectedRows;
    },
  };
}

const db = wrap(pool);

async function transaction(fn) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await fn(wrap(connection));
    await connection.commit();
    return result;
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

/** Runs a list query plus its count. `sql` must start with SELECT and contain no LIMIT. */
async function paginate(sql, params, { page, pageSize }) {
  const [data, { total }] = await Promise.all([
    db.many(`${sql} LIMIT ${Number(pageSize)} OFFSET ${(Number(page) - 1) * Number(pageSize)}`, params),
    db.one(`SELECT COUNT(*) AS total FROM (${sql}) counted`, params),
  ]);
  return { data, meta: { page, pageSize, total } };
}

module.exports = { ...db, transaction, paginate, close: () => pool.end() };
