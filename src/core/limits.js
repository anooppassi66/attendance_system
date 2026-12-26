const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const config = require('../config');
const { redis, connected } = require('./cache');

const limiter = (prefix, options) => rateLimit({
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  passOnStoreError: true,
  store: redis ? new RedisStore({
    prefix: `rl:${prefix}:`,
    sendCommand: async (command, ...args) => { await connected; return redis.call(command, ...args); },
  }) : undefined,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later' } },
  ...options,
});

const QUARTER_HOUR = 15 * 60_000;

module.exports = {
  general: limiter('api', { windowMs: 60_000, limit: config.rateLimitPerMinute }),
  // Counts failures only, per address and account, to slow password guessing.
  login: limiter('login', {
    windowMs: QUARTER_HOUR,
    limit: config.loginAttempts,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.email).toLowerCase()}`,
  }),
  // Broader per-address cap so one client cannot spray many accounts.
  loginAddress: limiter('login-ip', { windowMs: QUARTER_HOUR, limit: config.loginAttempts * 10, skipSuccessfulRequests: true }),
  register: limiter('register', { windowMs: 60 * 60_000, limit: 10 }),
};
