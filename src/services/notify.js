const db = require('../core/db');
const config = require('../config');

let messaging = null;
if (config.firebaseServiceAccount) {
  const { initializeApp, cert } = require('firebase-admin/app');
  const { getMessaging } = require('firebase-admin/messaging');
  messaging = getMessaging(initializeApp({ credential: cert(config.firebaseServiceAccount) }));
}

const PUSH_BATCH = 500; // FCM multicast limit
const DEAD_DEVICE_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

async function push(userIds, { type, title, body }) {
  const devices = await db.many('SELECT installation_id FROM devices WHERE user_id IN (?)', [userIds]);
  for (let i = 0; i < devices.length; i += PUSH_BATCH) {
    const fids = devices.slice(i, i + PUSH_BATCH).map((d) => d.installationId);
    const { responses } = await messaging.sendEachForMulticast({
      fids,
      notification: { title, body },
      data: { type },
      android: { priority: 'high', notification: { channelId: 'attendance' } },
      apns: { payload: { aps: { sound: 'default' } } },
    });
    const dead = fids.filter((_, n) => DEAD_DEVICE_CODES.has(responses[n].error?.code));
    if (dead.length) await db.run('DELETE FROM devices WHERE installation_id IN (?)', [dead]);
  }
}

/**
 * Stores an in-app notification and pushes it. With a dedupeKey, a user gets
 * the message at most once, even with several API instances running.
 * Never throws: a failed notification must not fail the action behind it.
 */
async function notify(userIds, { type, title, body, dedupeKey = null }) {
  try {
    const fresh = [];
    for (const userId of new Set(userIds)) {
      const result = await db.run(
        'INSERT IGNORE INTO notifications (user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?)',
        [userId, type, title, body.slice(0, 500), dedupeKey],
      );
      if (result.affectedRows) fresh.push(userId);
    }
    if (messaging && fresh.length) await push(fresh, { type, title, body });
  } catch (err) {
    console.error('Notification failed:', err.message);
  }
}

async function notifyAdmins(companyId, message, exceptUserId) {
  const admins = await db.many(
    "SELECT id FROM users WHERE company_id = ? AND role = 'COMPANY_ADMIN' AND status = 'ACTIVE'", [companyId]);
  await notify(admins.map((a) => a.id).filter((id) => id !== exceptUserId), message);
}

module.exports = { notify, notifyAdmins };
