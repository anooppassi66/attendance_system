const { createHash, randomBytes, randomUUID } = require('node:crypto');
const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('../core/db');
const limits = require('../core/limits');
const { route } = require('../core/api');
const { signAccessToken, loadUser, forgetUser, loadCompany, isSubscribed } = require('../core/auth');
const { unauthorized, invalid, conflict, ApiError } = require('../core/errors');
const { z, text, optionalText, email, password, timezone } = require('../core/schemas');
const { createCompany, hashPassword } = require('../services/companies');

const tag = 'Auth';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
/** A client that lost the refresh response may retry with the old token for this long. */
const ROTATION_GRACE_MS = 60_000;
// Compared against when the email is unknown, so both cases take equally long.
const DUMMY_HASH = bcrypt.hashSync(randomUUID(), 12);

async function issueTokens(user, family = randomUUID()) {
  const refreshToken = randomBytes(48).toString('base64url');
  await db.insert('refresh_tokens', {
    userId: user.id, family, tokenHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + config.refreshTtlDays * 86_400_000),
  });
  return { accessToken: signAccessToken(user), refreshToken, expiresIn: config.accessTtlMinutes * 60 };
}

async function profile(userId) {
  const { tokenVersion, ...user } = await loadUser(userId);
  if (!user.companyId) return { ...user, company: null };
  const company = await loadCompany(user.companyId);
  return {
    ...user,
    company: {
      id: company.id, name: company.name, status: company.status, settings: company.settings,
      subscription: company.subscription, isSubscribed: isSubscribed(company),
    },
  };
}

route({
  method: 'post', path: '/auth/register-company', tag, isPublic: true, status: 201, limits: [limits.register],
  summary: 'Register a company and its first admin; starts a free trial',
  body: z.object({
    companyName: text(150), name: text(150), email, password, phone: optionalText(40), timezone: timezone.default('UTC'),
  }),
  handler: async ({ body }) => {
    if (await db.one('SELECT id FROM users WHERE email = ?', [body.email])) {
      throw conflict('EMAIL_TAKEN', 'This email is already registered');
    }
    const passwordHash = await hashPassword(body.password);
    const { userId } = await db.transaction((tx) => createCompany(tx, {
      company: { name: body.companyName, email: body.email, phone: body.phone },
      admin: { name: body.name, email: body.email, phone: body.phone },
      timezone: body.timezone,
      passwordHash,
    }));
    return { ...await issueTokens(await loadUser(userId)), user: await profile(userId) };
  },
});

route({
  method: 'post', path: '/auth/login', tag, isPublic: true, limits: [limits.loginAddress, limits.login],
  summary: 'Sign in with email and password',
  body: z.object({ email, password: z.string().min(1).max(200) }),
  handler: async ({ body }) => {
    const user = await db.one('SELECT id, password_hash, status, token_version FROM users WHERE email = ?', [body.email]);
    const matches = await bcrypt.compare(body.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !matches) throw unauthorized('INVALID_CREDENTIALS', 'Incorrect email or password');
    if (user.status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_INACTIVE', 'Your account is inactive');
    const details = await profile(user.id);
    if (details.company?.status === 'SUSPENDED') {
      throw new ApiError(403, 'COMPANY_SUSPENDED', 'Your company account is suspended');
    }
    return { ...await issueTokens(user), user: details };
  },
});

route({
  method: 'post', path: '/auth/refresh', tag, isPublic: true,
  summary: 'Exchange a refresh token for new tokens',
  description: 'Refresh tokens are single use. Reusing an old one revokes the whole session.',
  body: z.object({ refreshToken: z.string().min(20).max(200) }),
  handler: async ({ body }) => {
    const token = await db.one('SELECT * FROM refresh_tokens WHERE token_hash = ?', [sha256(body.refreshToken)]);
    const expired = () => unauthorized('SESSION_REVOKED', 'Please sign in again');
    if (!token || token.revokedAt || token.expiresAt < new Date()) throw expired();
    const user = await loadUser(token.userId);
    if (user.status !== 'ACTIVE') throw expired();
    const now = new Date();
    const claimed = await db.run('UPDATE refresh_tokens SET rotated_at = ? WHERE id = ? AND rotated_at IS NULL', [now, token.id]);
    if (!claimed.affectedRows && token.rotatedAt && now - token.rotatedAt > ROTATION_GRACE_MS) {
      await db.run('UPDATE refresh_tokens SET revoked_at = NOW() WHERE family = ?', [token.family]);
      throw expired();
    }
    return issueTokens(user, token.family);
  },
});

route({
  method: 'post', path: '/auth/logout', tag, isPublic: true,
  summary: 'End a session and stop pushes to this device',
  body: z.object({ refreshToken: z.string().max(200), installationId: z.string().max(190).optional() }),
  handler: async ({ body }) => {
    const token = await db.one('SELECT user_id, family FROM refresh_tokens WHERE token_hash = ?', [sha256(body.refreshToken)]);
    if (!token) return;
    await db.run('UPDATE refresh_tokens SET revoked_at = NOW() WHERE family = ?', [token.family]);
    if (body.installationId) await db.run('DELETE FROM devices WHERE installation_id = ? AND user_id = ?', [body.installationId, token.userId]);
  },
});

route({ method: 'get', path: '/me', tag, summary: 'Current user, company, settings and subscription', handler: ({ user }) => profile(user.id) });

route({
  method: 'patch', path: '/me', tag, summary: 'Update own profile',
  body: z.object({ name: text(150).optional(), phone: optionalText(40) }),
  handler: async ({ user, body }) => {
    await db.update('users', { id: user.id }, body);
    await forgetUser(user.id);
    return profile(user.id);
  },
});

route({
  method: 'post', path: '/me/password', tag, summary: 'Change own password; signs out every other session',
  limits: [limits.loginAddress],
  body: z.object({ currentPassword: z.string().max(200), newPassword: password }),
  handler: async ({ user, body }) => {
    const { passwordHash } = await db.one('SELECT password_hash FROM users WHERE id = ?', [user.id]);
    if (!await bcrypt.compare(body.currentPassword, passwordHash)) {
      throw invalid('WRONG_PASSWORD', 'The current password is incorrect');
    }
    await setPassword(user.id, body.newPassword);
    return issueTokens(await loadUser(user.id));
  },
});

/** Changes a password and invalidates all existing access and refresh tokens. */
async function setPassword(userId, newPassword) {
  const passwordHash = await hashPassword(newPassword);
  await db.transaction(async (tx) => {
    await tx.run('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', [passwordHash, userId]);
    await tx.run('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [userId]);
  });
  await forgetUser(userId);
}

module.exports = { setPassword };
