const db = require('../core/db');
const { route } = require('../core/api');
const { DateTime } = require('luxon');
const { notFound, forbidden, invalid } = require('../core/errors');
const { z, id, idParams, text, date, time, weekdays } = require('../core/schemas');
const { shiftResolver, datesBetween } = require('../services/shifts');
const { notify } = require('../services/notify');

const tag = 'Shifts & schedules';
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const MAX_RANGE_DAYS = 92;
const shiftFields = { name: text(100), startTime: time, endTime: time, breakMinutes: z.number().int().min(0).max(480) };

const findShift = async (companyId, shiftId) => {
  const shift = await db.one('SELECT * FROM shifts WHERE company_id = ? AND id = ?', [companyId, shiftId]);
  if (!shift) throw notFound('Shift');
  return shift;
};

route({
  method: 'get', path: '/shifts', tag, tenant: true, summary: 'List shifts',
  handler: ({ company }) => db.many('SELECT * FROM shifts WHERE company_id = ? ORDER BY is_active DESC, start_time, name', [company.id]),
});

route({
  method: 'post', path: '/shifts', tag, tenant: true, roles: ADMINS, status: 201, summary: 'Create a shift',
  description: 'An end time at or before the start time means the shift ends the next day.',
  body: z.object({ ...shiftFields, breakMinutes: shiftFields.breakMinutes.default(0) }),
  handler: async ({ company, body }) => findShift(company.id, await db.insert('shifts', { ...body, companyId: company.id })),
});

route({
  method: 'patch', path: '/shifts/:id', tag, tenant: true, roles: ADMINS, summary: 'Update a shift', params: idParams,
  body: z.object({ ...shiftFields, isActive: z.boolean() }).partial(),
  handler: async ({ company, params, body }) => {
    await db.update('shifts', { id: params.id, companyId: company.id }, body);
    return findShift(company.id, params.id);
  },
});

const range = { from: date, to: date };
const checkRange = ({ from, to }) => {
  const days = DateTime.fromISO(to).diff(DateTime.fromISO(from), 'days').days + 1;
  if (days < 1 || days > MAX_RANGE_DAYS) throw invalid('INVALID_RANGE', `Choose a range of 1 to ${MAX_RANGE_DAYS} days`);
};

route({
  method: 'get', path: '/schedules', tag, tenant: true, summary: 'Resolved shift per day',
  description: 'Includes the default shift on working days. Employees only see themselves; admins may pass userId.',
  query: z.object({ ...range, userId: id.optional() }),
  handler: async ({ company, user, query }) => {
    checkRange(query);
    const userId = query.userId ?? user.id;
    if (userId !== user.id && !ADMINS.includes(user.role)) throw forbidden();
    const resolve = await shiftResolver(company, [userId], query.from, query.to);
    return datesBetween(query.from, query.to).map((workDate) => ({ workDate, shift: resolve(userId, workDate) }));
  },
});

route({
  method: 'post', path: '/schedules', tag, tenant: true, roles: ADMINS, summary: 'Assign a shift or day off to several users',
  description: 'Overwrites existing assignments. shiftId null marks a day off.',
  body: z.object({
    ...range, userIds: z.array(id).min(1).max(200), shiftId: id.nullable(),
    weekdays: weekdays.optional().describe('Only these ISO weekdays (1 = Monday); default all'),
  }),
  handler: async ({ company, body }) => {
    checkRange(body);
    if (body.shiftId && !(await findShift(company.id, body.shiftId)).isActive) throw invalid('SHIFT_INACTIVE', 'This shift is inactive');
    const dates = datesBetween(body.from, body.to)
      .filter((d) => !body.weekdays || body.weekdays.includes(DateTime.fromISO(d, { zone: 'utc' }).weekday));
    const userIds = [...new Set(body.userIds)];
    if (dates.length) {
      const rows = userIds.flatMap((userId) => dates.map((d) => [company.id, userId, d, body.shiftId]));
      // The composite foreign key rejects users of another company.
      await db.run('INSERT INTO schedules (company_id, user_id, work_date, shift_id) VALUES ? AS new ON DUPLICATE KEY UPDATE shift_id = new.shift_id', [rows]);
      await notify(userIds, { type: 'SCHEDULE', title: 'Schedule updated', body: `Your schedule from ${body.from} to ${body.to} has changed.` });
    }
    return { assigned: dates.length * userIds.length };
  },
});

route({
  method: 'delete', path: '/schedules', tag, tenant: true, roles: ADMINS, summary: 'Clear assignments, returning to the default shift',
  query: z.object({ ...range, userId: id }),
  handler: async ({ company, query }) => {
    const result = await db.run('DELETE FROM schedules WHERE company_id = ? AND user_id = ? AND work_date BETWEEN ? AND ?',
      [company.id, query.userId, query.from, query.to]);
    return { cleared: result.affectedRows };
  },
});
