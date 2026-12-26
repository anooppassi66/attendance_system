const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('./db');
const { cached, forget } = require('./cache');
const { unauthorized, forbidden, ApiError } = require('./errors');

const signAccessToken = (user) => jwt.sign({ tv: user.tokenVersion }, config.jwtSecret, {
  subject: String(user.id), algorithm: 'HS256', expiresIn: `${config.accessTtlMinutes}m`,
});

const loadUser = (id) => cached(`user:${id}`, 60, () => db.one(
  `SELECT id, company_id, role, name, email, employee_code, phone, department, position,
          default_shift_id, status, token_version FROM users WHERE id = ?`, [id],
));
const forgetUser = (id) => forget(`user:${id}`);

/** Company, settings and current subscription; everything needed to authorise a tenant request. */
const loadCompany = (id) => cached(`company:${id}`, 60, async () => {
  const company = await db.one('SELECT * FROM companies WHERE id = ?', [id]);
  if (!company) return undefined;
  const { companyId, ...settings } = await db.one('SELECT * FROM company_settings WHERE company_id = ?', [id]);
  const subscription = await db.one(
    `SELECT s.id, s.status, s.billing_cycle, s.starts_at, s.ends_at, p.id AS plan_id, p.code AS plan_code,
            p.name AS plan_name, p.max_employees, p.features
     FROM subscriptions s JOIN plans p ON p.id = s.plan_id
     WHERE s.company_id = ? AND s.status IN ('ACTIVE','TRIALING') ORDER BY s.ends_at DESC LIMIT 1`, [id],
  );
  return { ...company, settings, subscription: subscription ?? null };
});
const forgetCompany = (id) => forget(`company:${id}`);

const isSubscribed = (company) => !!company.subscription && new Date(company.subscription.endsAt) > new Date();

async function authenticate(req) {
  const token = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
  if (!token) throw unauthorized('UNAUTHENTICATED', 'Sign in required');
  let claims;
  try {
    claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    throw unauthorized('TOKEN_EXPIRED', 'Your session has expired');
  }
  const user = await loadUser(claims.sub);
  if (!user || user.status !== 'ACTIVE' || user.tokenVersion !== claims.tv) {
    throw unauthorized('SESSION_REVOKED', 'Please sign in again');
  }
  return user;
}

/**
 * Resolves which tenant a request may touch. Company users are always pinned to
 * their own company; only a SUPER_ADMIN may choose one, via X-Company-Id.
 */
async function resolveCompany(req, user) {
  const id = user.role === 'SUPER_ADMIN' ? Number(req.get('x-company-id')) : user.companyId;
  if (!id) throw new ApiError(400, 'COMPANY_REQUIRED', 'Send the X-Company-Id header to select a company');
  const company = await loadCompany(id);
  if (!company) throw new ApiError(404, 'NOT_FOUND', 'Company not found');
  if (company.status !== 'ACTIVE' && user.role !== 'SUPER_ADMIN') {
    throw new ApiError(403, 'COMPANY_SUSPENDED', 'Your company account is suspended');
  }
  return company;
}

function requireSubscription(company, feature) {
  if (!isSubscribed(company)) {
    throw new ApiError(402, 'SUBSCRIPTION_EXPIRED', 'Your company subscription has expired');
  }
  if (feature && !company.subscription.features.includes(feature)) {
    throw forbidden(`The ${company.subscription.planName} plan does not include ${feature}`);
  }
}

module.exports = {
  signAccessToken, loadUser, forgetUser, loadCompany, forgetCompany, isSubscribed,
  authenticate, resolveCompany, requireSubscription,
};
