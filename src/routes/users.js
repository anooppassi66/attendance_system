const db = require('../core/db');
const { route } = require('../core/api');
const { forgetUser } = require('../core/auth');
const { notFound, conflict, invalid } = require('../core/errors');
const { z, id, idParams, text, optionalText, email, password, paging } = require('../core/schemas');
const { hashPassword } = require('../services/companies');
const { setPassword } = require('./auth');

const tag = 'Users';
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const COLUMNS = `u.id, u.role, u.name, u.email, u.employee_code, u.phone, u.department, u.position,
  u.default_shift_id, u.status, u.created_at, s.name AS default_shift_name`;
const FROM = 'FROM users u LEFT JOIN shifts s ON s.id = u.default_shift_id WHERE u.company_id = ?';

const fields = {
  name: text(150), email, role: z.enum(['EMPLOYEE', 'COMPANY_ADMIN']),
  employeeCode: optionalText(40), phone: optionalText(40), department: optionalText(100), position: optionalText(100),
  defaultShiftId: id.nullish(),
};

const find = async (companyId, userId) => {
  const user = await db.one(`SELECT ${COLUMNS} ${FROM} AND u.id = ?`, [companyId, userId]);
  if (!user) throw notFound('User');
  return user;
};

/** Locks the company row so parallel requests cannot exceed the plan's seat limit. */
async function claimSeat(tx, company) {
  await tx.one('SELECT id FROM companies WHERE id = ? FOR UPDATE', [company.id]);
  const { used } = await tx.one("SELECT COUNT(*) AS used FROM users WHERE company_id = ? AND status = 'ACTIVE'", [company.id]);
  if (used >= company.subscription.maxEmployees) {
    throw conflict('SEAT_LIMIT', `Your plan allows ${company.subscription.maxEmployees} active users. Upgrade to add more.`);
  }
}

route({
  method: 'get', path: '/users', tag, tenant: true, roles: ADMINS, summary: 'List users of the company',
  query: z.object({ ...paging, search: z.string().trim().max(100).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() }),
  handler: ({ company, query }) => {
    let sql = `SELECT ${COLUMNS} ${FROM}`;
    const params = [company.id];
    if (query.status) { sql += ' AND u.status = ?'; params.push(query.status); }
    if (query.search) {
      sql += ' AND (u.name LIKE ? OR u.email LIKE ? OR u.employee_code LIKE ?)';
      params.push(...Array(3).fill(`%${query.search}%`));
    }
    return db.paginate(`${sql} ORDER BY u.name, u.id`, params, query);
  },
});

route({
  method: 'post', path: '/users', tag, tenant: true, roles: ADMINS, status: 201, summary: 'Create a user',
  body: z.object({ ...fields, role: fields.role.default('EMPLOYEE'), password }),
  handler: async ({ company, body: { password: plain, ...values } }) => {
    const passwordHash = await hashPassword(plain);
    const userId = await db.transaction(async (tx) => {
      await claimSeat(tx, company);
      return tx.insert('users', { ...values, companyId: company.id, passwordHash });
    });
    return find(company.id, userId);
  },
});

route({
  method: 'get', path: '/users/:id', tag, tenant: true, roles: ADMINS, summary: 'User details', params: idParams,
  handler: ({ company, params }) => find(company.id, params.id),
});

route({
  method: 'patch', path: '/users/:id', tag, tenant: true, roles: ADMINS, params: idParams,
  summary: 'Update a user', description: 'Setting `password` resets it and signs the user out. Set status INACTIVE to remove access while keeping history.',
  body: z.object({ ...fields, status: z.enum(['ACTIVE', 'INACTIVE']), password }).partial(),
  handler: async ({ company, user, params, body: { password: plain, ...values } }) => {
    const current = await find(company.id, params.id);
    if (current.id === user.id && (values.status === 'INACTIVE' || (values.role && values.role !== current.role))) {
      throw invalid('SELF_CHANGE', 'You cannot deactivate yourself or change your own role');
    }
    await db.transaction(async (tx) => {
      if (values.status === 'ACTIVE' && current.status === 'INACTIVE') await claimSeat(tx, company);
      await tx.update('users', { id: params.id, companyId: company.id }, values);
      if (values.status === 'INACTIVE') {
        await tx.run('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [params.id]);
        await tx.run('DELETE FROM devices WHERE user_id = ?', [params.id]);
      }
    });
    await forgetUser(params.id);
    if (plain) await setPassword(params.id, plain);
    return find(company.id, params.id);
  },
});
