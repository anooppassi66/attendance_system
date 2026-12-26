const db = require('../core/db');
const { route } = require('../core/api');
const { loadCompany, forgetCompany } = require('../core/auth');
const { notFound, invalid } = require('../core/errors');
const { z, idParams, text, optionalText, email, password, timezone, weekdays, paging } = require('../core/schemas');
const { createCompany, hashPassword } = require('../services/companies');

const tag = 'Companies';
const SUPER = ['SUPER_ADMIN'];
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];

route({
  method: 'get', path: '/companies', tag, roles: SUPER, summary: 'List companies',
  query: z.object({ ...paging, search: z.string().trim().max(100).optional(), status: z.enum(['ACTIVE', 'SUSPENDED']).optional() }),
  handler: ({ query }) => {
    const where = ['1 = 1'];
    const params = [];
    if (query.search) { where.push('c.name LIKE ?'); params.push(`%${query.search}%`); }
    if (query.status) { where.push('c.status = ?'); params.push(query.status); }
    return db.paginate(
      `SELECT c.id, c.name, c.email, c.phone, c.status, c.created_at,
              (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.status = 'ACTIVE') AS employee_count,
              (SELECT p.name FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.company_id = c.id
                AND s.status IN ('ACTIVE','TRIALING') AND s.ends_at > NOW() ORDER BY s.ends_at DESC LIMIT 1) AS plan_name
       FROM companies c WHERE ${where.join(' AND ')} ORDER BY c.name, c.id`, params, query);
  },
});

route({
  method: 'post', path: '/companies', tag, roles: SUPER, status: 201, summary: 'Create a company with its first admin',
  body: z.object({
    name: text(150), phone: optionalText(40), address: optionalText(300), timezone: timezone.default('UTC'),
    adminName: text(150), adminEmail: email, adminPassword: password,
  }),
  handler: async ({ body }) => {
    const passwordHash = await hashPassword(body.adminPassword);
    const { companyId } = await db.transaction((tx) => createCompany(tx, {
      company: { name: body.name, email: body.adminEmail, phone: body.phone, address: body.address },
      admin: { name: body.adminName, email: body.adminEmail },
      timezone: body.timezone,
      passwordHash,
    }));
    return loadCompany(companyId);
  },
});

route({
  method: 'get', path: '/companies/:id', tag, roles: SUPER, summary: 'Company details', params: idParams,
  handler: async ({ params }) => {
    const company = await loadCompany(params.id);
    if (!company) throw notFound('Company');
    return company;
  },
});

route({
  method: 'patch', path: '/companies/:id/status', tag, roles: SUPER, params: idParams,
  summary: 'Suspend or reactivate a company', description: 'Suspending blocks all its users immediately.',
  body: z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']) }),
  handler: async ({ params, body }) => {
    if (!await db.update('companies', { id: params.id }, body)) throw notFound('Company');
    await forgetCompany(params.id);
    return loadCompany(params.id);
  },
});

route({ method: 'get', path: '/company', tag, tenant: true, summary: 'Current company with settings', handler: ({ company }) => company });

route({
  method: 'patch', path: '/company', tag, tenant: true, roles: ADMINS, summary: 'Update the current company and its settings',
  body: z.object({
    name: text(150).optional(), email: email.optional(), phone: optionalText(40), address: optionalText(300),
    settings: z.object({
      timezone, workDays: weekdays,
      officeLatitude: z.number().min(-90).max(90).nullable(),
      officeLongitude: z.number().min(-180).max(180).nullable(),
      geofenceRadiusM: z.number().int().min(20).max(50_000),
      geofenceEnforced: z.boolean(), photoRequired: z.boolean(),
      lateGraceMinutes: z.number().int().min(0).max(240),
      reminderMinutesBefore: z.number().int().min(0).max(240),
      maxOfflineHours: z.number().int().min(0).max(168),
    }).partial().optional(),
  }),
  handler: async ({ company, body: { settings = {}, ...details } }) => {
    const merged = { ...company.settings, ...settings };
    if ((merged.officeLatitude === null) !== (merged.officeLongitude === null)) {
      throw invalid('INCOMPLETE_LOCATION', 'Set both office latitude and longitude');
    }
    if (merged.geofenceEnforced && merged.officeLatitude === null) {
      throw invalid('INCOMPLETE_LOCATION', 'Set the office location before enforcing the geofence');
    }
    await db.transaction(async (tx) => {
      await tx.update('companies', { id: company.id }, details);
      await tx.update('company_settings', { companyId: company.id }, settings);
    });
    await forgetCompany(company.id);
    return loadCompany(company.id);
  },
});
