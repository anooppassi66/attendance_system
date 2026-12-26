const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const config = require('../src/config');

async function migrate() {
  const { database, ...server } = config.db;
  if (!/^\w+$/.test(database)) throw new Error('DB_NAME may only contain letters, digits and underscores');
  const connection = await mysql.createConnection({ ...server, multipleStatements: true });
  try {
    await connection.query(`CREATE DATABASE IF NOT EXISTS ${database} CHARACTER SET utf8mb4; USE ${database};
      CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(190) PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    const [done] = await connection.query('SELECT name FROM schema_migrations');
    const applied = new Set(done.map((r) => r.name));
    const dir = path.join(__dirname, '../migrations');
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue;
      await connection.query(fs.readFileSync(path.join(dir, name), 'utf8'));
      await connection.query('INSERT INTO schema_migrations (name) VALUES (?)', [name]);
      console.log(`Applied ${name}`);
    }
  } finally {
    await connection.end();
  }
}

module.exports = migrate;
if (require.main === module) migrate().catch((err) => { console.error(err.message); process.exit(1); });
