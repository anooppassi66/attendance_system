const db = require('../core/db');
const { conflict, forbidden, notFound } = require('../core/errors');
const { notify } = require('./notify');

const LABELS = { leave_requests: 'Leave request', overtime_requests: 'Overtime request' };

/** Shared approve/reject step. The WHERE clause makes concurrent reviews safe. */
async function review(table, { company, user, id, status, note }) {
  const request = await db.one(`SELECT user_id, status FROM ${table} WHERE id = ? AND company_id = ?`, [id, company.id]);
  if (!request) throw notFound('Request');
  if (request.userId === user.id) {
    const others = await db.one(
      "SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND role = 'COMPANY_ADMIN' AND status = 'ACTIVE' AND id <> ?", [company.id, user.id]);
    if (others.n) throw forbidden('Another admin must review your own request');
  }
  const result = await db.run(
    `UPDATE ${table} SET status = ?, reviewed_by = ?, reviewed_at = NOW(), review_note = ? WHERE id = ? AND status = 'PENDING'`,
    [status, user.id, note ?? null, id]);
  if (!result.affectedRows) throw conflict('ALREADY_REVIEWED', 'This request is no longer pending');
  await notify([request.userId], {
    type: table.toUpperCase(),
    title: `${LABELS[table]} ${status.toLowerCase()}`,
    body: note || `Your ${LABELS[table].toLowerCase()} was ${status.toLowerCase()}.`,
  });
}

/** Employees may withdraw a request until it has been reviewed. */
async function cancel(table, { company, user, id }) {
  const result = await db.run(
    `UPDATE ${table} SET status = 'CANCELLED' WHERE id = ? AND company_id = ? AND user_id = ? AND status = 'PENDING'`, [id, company.id, user.id]);
  if (!result.affectedRows) throw conflict('NOT_CANCELLABLE', 'Only your own pending requests can be cancelled');
}

/** Paged list: own requests, or with scope=company everyone's (admins). */
function list(table, columns, joins, { company, user, query }) {
  let sql = `SELECT r.*, u.name AS user_name, v.name AS reviewer_name${columns} FROM ${table} r
    JOIN users u ON u.id = r.user_id LEFT JOIN users v ON v.id = r.reviewed_by ${joins} WHERE r.company_id = ?`;
  const params = [company.id];
  if (query.scope === 'company') {
    if (user.role === 'EMPLOYEE') throw forbidden();
  } else { sql += ' AND r.user_id = ?'; params.push(user.id); }
  if (query.status) { sql += ' AND r.status = ?'; params.push(query.status); }
  return db.paginate(`${sql} ORDER BY r.id DESC`, params, query);
}

module.exports = { review, cancel, list };
