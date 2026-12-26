require('dotenv').config({ quiet: true });
const path = require('node:path');

const env = process.env;
const int = (name, fallback) => {
  const value = env[name] ? Number(env[name]) : fallback;
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
};

if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters (openssl rand -hex 48)');
}

const dbHost = env.DB_HOST || '127.0.0.1';
const isLocalDb = ['127.0.0.1', 'localhost', '::1'].includes(dbHost);

module.exports = {
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: int('PORT', 4000),
  db: {
    host: dbHost,
    port: int('DB_PORT', 3306),
    user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'attendance_saas',
    // Safe on this machine only: over a network the key could be swapped to
    // steal the password, so remote servers need DB_SSL=true instead.
    allowPublicKeyRetrieval: isLocalDb,
    ...(env.DB_SSL === 'true' && { ssl: {} }),
  },
  redisUrl: env.REDIS_URL || '',
  jwtSecret: env.JWT_SECRET,
  accessTtlMinutes: int('ACCESS_TOKEN_TTL_MINUTES', 15),
  refreshTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 30),
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: int('TRUST_PROXY', 0),
  rateLimitPerMinute: int('RATE_LIMIT_PER_MINUTE', 300),
  loginAttempts: int('LOGIN_ATTEMPTS_PER_15_MIN', 10),
  uploadDir: path.resolve(__dirname, '..', env.UPLOAD_DIR || 'uploads'),
  maxUploadBytes: int('MAX_UPLOAD_MB', 10) * 1024 * 1024,
  firebaseServiceAccount: env.FIREBASE_SERVICE_ACCOUNT || '',
  trialDays: 14,
};
