const { DateTime } = require('luxon');
const db = require('../core/db');
const { cached, forget } = require('../core/cache');
const { route } = require('../core/api');
const { forgetCompany, isSubscribed } = require('../core/auth');
const { notFound, conflict, invalid } = require('../core/errors');
const { z, id, idParams, text, optionalText, paging } = require('../core/schemas');
const { notifyAdmins } = require('../services/notify');

const tag = 'Subscriptions';
const SUPER = ['SUPER_ADMIN'];
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const SELECT = `SELECT s.*, p.name AS plan_name, p.code AS plan_code, c.name AS company_name
  FROM subscriptions s JOIN plans p ON p.id = s.plan_id JOIN companies c ON c.id = s.company_id`;

route({
  method: 'get', path: '/plans', tag, isPublic: true, summary: 'List plans on offer',
  handler: () => cached('plans', 300, () => db.many('SELECT * FROM plans WHERE is_active ORDER BY price_monthly')),
});

const planFields = {
  name: text(100), description: z.string().trim().max(500), priceMonthly: z.number().min(0).max(1e7), priceYearly: z.number().min(0).max(1e7),
  maxEmployees: z.number().int().min(1).max(1_000_000), features: z.array(z.enum(['overtime', 'documents'])),
};
const savedPlan = async (planId) => {
  await forget('plans');
  const plan = await db.one('SELECT * FROM plans WHERE id = ?', [planId]);
  if (!plan) throw notFound('Plan');
  return plan;
};
route({
  method: 'post', path: '/plans', tag, roles: SUPER, status: 201, summary: 'Create a plan',
  body: z.object({ ...planFields, code: text(40).regex(/^[A-Z0-9_]+$/), currency: z.string().regex(/^[A-Z]{3}$/).default('USD') }),
  handler: async ({ body }) => savedPlan(await db.insert('plans', body)),
});
route({
  method: 'patch', path: '/plans/:id', tag, roles: SUPER, params: idParams, summary: 'Update a plan',
  description: 'Limits and features reach existing subscribers within a minute. Agreed prices do not change.',
  body: z.object({ ...planFields, isActive: z.boolean() }).partial(),
  handler: async ({ params, body }) => { await db.update('plans', { id: params.id }, body); return savedPlan(params.id); },
});

route({
  method: 'get', path: '/subscription', tag, tenant: true, roles: ADMINS, summary: 'Current plan, usage and pending change',
  handler: async ({ company }) => {
    const [{ used }, pending] = await Promise.all([
      db.one("SELECT COUNT(*) AS used FROM users WHERE company_id = ? AND status = 'ACTIVE'", [company.id]),
      db.one(`${SELECT} WHERE s.company_id = ? AND s.status = 'PENDING' ORDER BY s.id DESC LIMIT 1`, [company.id]),
    ]);
    return { current: company.subscription, isActive: isSubscribed(company), usedSeats: used, pending: pending ?? null };
  },
});

route({
  method: 'post', path: '/subscription/requests', tag, tenant: true, allowExpired: true, roles: ADMINS, status: 201,
  summary: 'Request a new plan or a renewal', description: 'Stays PENDING until a SUPER_ADMIN confirms payment. Replaces an earlier pending request.',
  body: z.object({ planId: id, billingCycle: z.enum(['MONTHLY', 'YEARLY']) }),
  handler: async ({ company, body }) => {
    const plan = await db.one('SELECT * FROM plans WHERE id = ? AND is_active', [body.planId]);
    if (!plan) throw notFound('Plan');
    const requestId = await db.transaction(async (tx) => {
      await tx.one('SELECT id FROM companies WHERE id = ? FOR UPDATE', [company.id]);
      await tx.run("UPDATE subscriptions SET status = 'CANCELLED' WHERE company_id = ? AND status = 'PENDING'", [company.id]);
      return tx.insert('subscriptions', {
        ...body, companyId: company.id, status: 'PENDING', currency: plan.currency,
        price: body.billingCycle === 'YEARLY' ? plan.priceYearly : plan.priceMonthly,
      });
    });
    return db.one(`${SELECT} WHERE s.id = ?`, [requestId]);
  },
});

route({
  method: 'get', path: '/subscriptions', tag, roles: SUPER, summary: 'All subscriptions',
  query: z.object({ ...paging, companyId: id.optional(), status: z.enum(['PENDING', 'TRIALING', 'ACTIVE', 'REJECTED', 'CANCELLED']).optional() }),
  handler: ({ query }) => {
    let sql = `${SELECT} WHERE 1 = 1`;
    const params = [];
    if (query.status) { sql += ' AND s.status = ?'; params.push(query.status); }
    if (query.companyId) { sql += ' AND s.company_id = ?'; params.push(query.companyId); }
    return db.paginate(`${sql} ORDER BY s.id DESC`, params, query);
  },
});

route({
  method: 'patch', path: '/subscriptions/:id/review', tag, roles: SUPER, params: idParams,
  summary: 'Activate (after payment) or reject a pending subscription',
  body: z.object({ status: z.enum(['ACTIVE', 'REJECTED']), paymentReference: optionalText(190) }),
  handler: async ({ params, body }) => {
    const found = await db.one('SELECT company_id FROM subscriptions WHERE id = ?', [params.id]);
    if (!found) throw notFound('Subscription');
    const { companyId } = found;
    await db.transaction(async (tx) => {
      await tx.one('SELECT id FROM companies WHERE id = ? FOR UPDATE', [companyId]);
      const request = await tx.one(
        'SELECT s.*, p.max_employees FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?', [params.id]);
      if (request.status !== 'PENDING') throw conflict('ALREADY_REVIEWED', 'This subscription is no longer pending');
      if (body.status === 'REJECTED') return tx.update('subscriptions', { id: params.id }, body);
      const { used } = await tx.one("SELECT COUNT(*) AS used FROM users WHERE company_id = ? AND status = 'ACTIVE'", [companyId]);
      if (used > request.maxEmployees) {
        throw invalid('SEAT_LIMIT', `The company has ${used} active users but this plan allows ${request.maxEmployees}`);
      }
      const current = await tx.one("SELECT plan_id, ends_at FROM subscriptions WHERE company_id = ? AND status = 'ACTIVE' AND ends_at > NOW() ORDER BY ends_at DESC LIMIT 1", [companyId]);
      const startsAt = new Date();
      // Renewing the same plan early keeps the time already paid for.
      const from = current?.planId === request.planId ? current.endsAt : startsAt;
      const endsAt = DateTime.fromJSDate(from, { zone: 'utc' }).plus(request.billingCycle === 'YEARLY' ? { years: 1 } : { months: 1 }).toJSDate();
      await tx.run("UPDATE subscriptions SET status = 'CANCELLED' WHERE company_id = ? AND status IN ('ACTIVE','TRIALING')", [companyId]);
      return tx.update('subscriptions', { id: params.id }, { ...body, startsAt, endsAt });
    });
    await forgetCompany(companyId);
    await notifyAdmins(companyId, {
      type: 'SUBSCRIPTION',
      title: body.status === 'ACTIVE' ? 'Subscription activated' : 'Subscription request rejected',
      body: body.status === 'ACTIVE' ? 'Your new plan is active.' : 'Please contact support about your subscription request.',
    });
    return db.one(`${SELECT} WHERE s.id = ?`, [params.id]);
  },
});
