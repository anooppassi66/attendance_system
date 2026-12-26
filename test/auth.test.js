const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helper');

let a; let b; let root;
before(async () => { await h.setup(); a = await h.makeCompany(); b = await h.makeCompany(); root = await h.makeSuperAdmin(); });

test('registration starts a trial and rejects a used email', async () => {
  assert.equal(a.auth.user.company.subscription.status, 'TRIALING');
  assert.equal(a.auth.user.company.isSubscribed, true);
  const again = await h.call().post('/auth/register-company', { companyName: 'x', name: 'x', email: a.adminEmail, password: h.PASSWORD });
  assert.equal(again.status, 409);
});

test('rejects missing, malformed and wrong credentials', async () => {
  assert.equal((await h.call().get('/me')).status, 401);
  assert.equal((await h.call('nonsense').get('/me')).status, 401);
  assert.equal((await h.call().post('/auth/login', { email: a.adminEmail, password: 'nope' })).status, 401);
  assert.equal((await h.call().post('/auth/login', { email: 'ghost@t.test', password: 'nope' })).status, 401);
});

test('roles: employees cannot reach admin endpoints, admins cannot reach platform endpoints', async () => {
  for (const url of ['/users', '/attendance/dashboard', '/subscription', '/companies']) {
    assert.equal((await a.emp.api.get(url)).status, 403, url);
  }
  assert.equal((await a.admin.get('/companies')).status, 403);
  assert.equal((await a.admin.post('/plans', {})).status, 403);
  assert.equal((await a.admin.post('/users', { name: 'x', email: 'x@t.test', password: h.PASSWORD, role: 'SUPER_ADMIN' })).status, 422);
});

test('tenants cannot read, change or link to each other', async () => {
  assert.equal((await a.admin.get(`/users/${b.emp.id}`)).status, 404);
  assert.equal((await a.admin.patch(`/users/${b.emp.id}`, { name: 'hacked' })).status, 404);
  assert.equal((await a.admin.patch(`/shifts/${b.shift.id}`, { name: 'hacked' })).status, 404);
  // The database rejects cross-tenant references.
  assert.equal((await a.admin.patch(`/users/${a.emp.id}`, { defaultShiftId: b.shift.id })).status, 422);
  assert.equal((await a.admin.post('/schedules', { userIds: [b.emp.id], shiftId: a.shift.id, from: '2027-01-01', to: '2027-01-02' })).status, 422);
  // X-Company-Id is ignored for company users.
  const spoofed = await h.call(a.auth.accessToken, b.id).get('/company');
  assert.equal(spoofed.body.data.id, a.id);
  const list = await a.admin.get('/users');
  assert.ok(list.body.data.every((u) => u.email !== b.emp.email));
});

test('super admin selects a company explicitly', async () => {
  assert.equal((await h.call(root).get('/users')).status, 400);
  assert.equal((await h.call(root, b.id).get('/users')).body.meta.total, 2);
  assert.equal((await h.call(root).get('/companies')).body.meta.total, 2);
});

test('refresh rotates; late reuse of an old token revokes the session', async () => {
  const first = (await h.call().post('/auth/login', { email: a.emp.email, password: h.PASSWORD })).body.data.refreshToken;
  const second = await h.call().post('/auth/refresh', { refreshToken: first });
  assert.equal(second.status, 200);
  assert.equal((await h.call().post('/auth/refresh', { refreshToken: first })).status, 200, 'lost response retry');
  await h.db.run('UPDATE refresh_tokens SET rotated_at = rotated_at - INTERVAL 5 MINUTE WHERE rotated_at IS NOT NULL');
  assert.equal((await h.call().post('/auth/refresh', { refreshToken: first })).status, 401);
  assert.equal((await h.call().post('/auth/refresh', { refreshToken: second.body.data.refreshToken })).status, 401);
});

test('logout revokes the refresh token', async () => {
  const { refreshToken } = (await h.call().post('/auth/login', { email: a.emp.email, password: h.PASSWORD })).body.data;
  assert.equal((await h.call().post('/auth/logout', { refreshToken })).status, 200);
  assert.equal((await h.call().post('/auth/refresh', { refreshToken })).status, 401);
});

test('password change and deactivation end existing sessions at once', async () => {
  const user = await a.employee();
  const changed = await user.api.post('/me/password', { currentPassword: h.PASSWORD, newPassword: 'NewPassword1!' });
  assert.equal(changed.status, 200);
  assert.equal((await user.api.get('/me')).status, 401);
  const fresh = h.call(changed.body.data.accessToken);
  assert.equal((await fresh.get('/me')).status, 200);
  assert.equal((await a.admin.patch(`/users/${user.id}`, { status: 'INACTIVE' })).status, 200);
  assert.equal((await fresh.get('/me')).status, 401);
  assert.equal((await a.admin.patch(`/users/${a.adminId}`, { status: 'INACTIVE' })).status, 422);
});

test('suspending a company blocks its users, reactivating restores them', async () => {
  await h.call(root).patch(`/companies/${b.id}/status`, { status: 'SUSPENDED' });
  assert.equal((await b.emp.api.get('/shifts')).body.error.code, 'COMPANY_SUSPENDED');
  await h.call(root).patch(`/companies/${b.id}/status`, { status: 'ACTIVE' });
  assert.equal((await b.emp.api.get('/shifts')).status, 200);
});

test('subscription: seat limits, feature gates, expiry and activation', async () => {
  const c = await h.makeCompany();
  const plan = (await h.call(root).post('/plans', {
    code: 'TINY', name: 'Tiny', description: '', priceMonthly: 5, priceYearly: 50, maxEmployees: 3, features: [],
  })).body.data;
  const asked = await c.admin.post('/subscription/requests', { planId: plan.id, billingCycle: 'MONTHLY' });
  assert.equal(asked.body.data.status, 'PENDING');
  assert.equal((await c.admin.patch(`/subscriptions/${asked.body.data.id}/review`, { status: 'ACTIVE' })).status, 403);
  assert.equal((await h.call(root).patch(`/subscriptions/${asked.body.data.id}/review`, { status: 'ACTIVE' })).status, 200);
  assert.equal((await h.call(root).patch(`/subscriptions/${asked.body.data.id}/review`, { status: 'ACTIVE' })).status, 409);

  assert.equal((await c.admin.get('/overtime-requests')).status, 403);
  // Two seats used, one left: parallel creates must not oversell it.
  const results = await Promise.all([1, 2, 3].map((n) => c.admin.post('/users', { name: 'n', email: `seat${n}@t.test`, password: h.PASSWORD })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);

  await h.db.run('UPDATE subscriptions SET ends_at = NOW() - INTERVAL 1 DAY WHERE company_id = ?', [c.id]);
  await require('../src/core/auth').forgetCompany(c.id);
  assert.equal((await c.admin.post('/shifts', { name: 'N', startTime: '10:00', endTime: '12:00' })).status, 402);
  assert.equal((await c.admin.get('/shifts')).status, 200, 'data stays readable');
  assert.equal((await c.admin.post('/subscription/requests', { planId: plan.id, billingCycle: 'YEARLY' })).status, 201, 'can still renew');
});

test('login attempts are limited per account', async () => {
  let last;
  for (let i = 0; i < 11; i += 1) last = await h.call().post('/auth/login', { email: 'victim@t.test', password: 'x' });
  assert.equal(last.status, 429);
  assert.equal((await h.call().post('/auth/login', { email: a.adminEmail, password: h.PASSWORD })).status, 200);
});

test('serves OpenAPI, docs and health', async () => {
  const spec = (await h.request(h.app).get('/openapi.json')).body;
  assert.ok(spec.paths['/attendance/check-in'].post.requestBody.content['multipart/form-data'].schema.properties.photo);
  assert.equal((await h.request(h.app).get('/docs/')).status, 200);
  assert.equal((await h.request(h.app).get('/health')).status, 200);
});
