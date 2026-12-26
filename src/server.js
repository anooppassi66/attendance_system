const cron = require('node-cron');
const config = require('./config');
const app = require('./app');
const db = require('./core/db');
const cache = require('./core/cache');
const { sendReminders } = require('./services/reminders');

const server = app.listen(config.port, () => {
  console.log(`API on http://localhost:${config.port}/api/v1, docs on http://localhost:${config.port}/docs`);
  if (!config.redisUrl) console.warn('REDIS_URL is not set: caching and rate limits are per process');
  if (!config.firebaseServiceAccount) console.warn('FIREBASE_SERVICE_ACCOUNT is not set: push notifications are off');
});

const jobs = [
  cron.schedule('* * * * *', () => sendReminders().catch((err) => console.error('Reminder job failed:', err)), { noOverlap: true }),
  cron.schedule('0 3 * * *', () => db.run('DELETE FROM refresh_tokens WHERE expires_at < NOW()').catch(console.error)),
];

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  jobs.forEach((job) => job.stop());
  await new Promise((resolve) => { server.close(resolve); });
  await Promise.all([db.close(), cache.close()]);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
