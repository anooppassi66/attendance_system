const db = require('./db');

/**
 * Applies `create` at most once per client id. The mobile app retries queued
 * actions with the same id when it never saw the first response.
 * Returns the existing or newly created row id.
 */
async function idempotent({ table, column = 'client_id', userId, clientId }, create) {
  const existing = async () => clientId
    && (await db.one(`SELECT id FROM ${table} WHERE user_id = ? AND ${column} = ?`, [userId, clientId]))?.id;
  const found = await existing();
  if (found) return found;
  try {
    return await create();
  } catch (err) {
    // Two retries raced: the loser returns the winner's row.
    const winner = await existing();
    if (winner) return winner;
    throw err;
  }
}

module.exports = idempotent;
