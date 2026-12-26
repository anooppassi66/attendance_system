const db = require('../core/db');
const { route } = require('../core/api');
const { z, idParams, paging } = require('../core/schemas');

const tag = 'Notifications';

route({
  method: 'get', path: '/notifications', tag, summary: 'Own notifications, newest first', query: z.object(paging),
  handler: async ({ user, query }) => {
    const page = await db.paginate('SELECT id, type, title, body, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC', [user.id], query);
    const { unread } = await db.one('SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND read_at IS NULL', [user.id]);
    return { data: page.data, meta: { ...page.meta, unread } };
  },
});
route({
  method: 'post', path: '/notifications/read-all', tag, summary: 'Mark all as read',
  handler: async ({ user }) => { await db.run('UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL', [user.id]); },
});
route({
  method: 'post', path: '/notifications/:id/read', tag, summary: 'Mark one as read', params: idParams,
  handler: async ({ user, params }) => { await db.run('UPDATE notifications SET read_at = NOW() WHERE id = ? AND user_id = ? AND read_at IS NULL', [params.id, user.id]); },
});
route({
  method: 'put', path: '/devices', tag, summary: 'Register this device for push notifications',
  body: z.object({ installationId: z.string().min(10).max(190).describe('Firebase Installation ID'), platform: z.enum(['ANDROID', 'IOS']) }),
  // A shared phone moves to whoever signed in last.
  handler: async ({ user, body }) => {
    await db.run('INSERT INTO devices (user_id, installation_id, platform) VALUES (?, ?, ?) AS new ON DUPLICATE KEY UPDATE user_id = new.user_id, platform = new.platform',
      [user.id, body.installationId, body.platform]);
  },
});
