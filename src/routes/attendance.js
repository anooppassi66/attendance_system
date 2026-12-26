const db = require('../core/db');
const { route } = require('../core/api');
const { notFound, forbidden, invalid, conflict } = require('../core/errors');
const idempotent = require('../core/idempotent');
const { z, id, idParams, date, optionalText, clientId, paging } = require('../core/schemas');
const { IMAGES, withStoredFile } = require('../services/files');
const { resolveWorkDay, shiftResolver, shiftWindow, isStillOpen, localDate } = require('../services/shifts');
const { rosterFor } = require('../services/roster');

const tag = 'Attendance';
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const MEMBERS = ['COMPANY_ADMIN', 'EMPLOYEE'];
const EARTH_RADIUS_M = 6_371_000;
/** GPS readings worse than this cannot support a geofence decision. */
const MAX_ACCURACY_M = 200;

const SELECT = `SELECT a.*, u.name AS user_name, s.name AS shift_name, s.start_time AS shift_start, s.end_time AS shift_end
  FROM attendances a JOIN users u ON u.id = a.user_id LEFT JOIN shifts s ON s.id = a.shift_id`;

const minutesBetween = (from, to) => Math.max(0, Math.floor((to - from) / 60_000));

function distanceM(lat1, lon1, lat2, lon2) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** Derived columns, recomputed whenever a time changes. */
function evaluate({ company, shift, workDate, checkInAt, checkOutAt }) {
  const window = shift && shiftWindow(shift, workDate, company.settings.timezone);
  const late = window ? minutesBetween(window.start, checkInAt) : 0;
  const isLate = late > company.settings.lateGraceMinutes;
  let workMinutes = null;
  let earlyLeaveMinutes = 0;
  if (checkOutAt) {
    workMinutes = minutesBetween(checkInAt, checkOutAt);
    // The break only counts once more than half of the shift was worked.
    if (window && workMinutes > minutesBetween(window.start, window.end) / 2) {
      workMinutes = Math.max(0, workMinutes - shift.breakMinutes);
    }
    earlyLeaveMinutes = window ? minutesBetween(checkOutAt, window.end) : 0;
  }
  return { status: isLate ? 'LATE' : 'ON_TIME', lateMinutes: isLate ? late : 0, workMinutes, earlyLeaveMinutes };
}

const flag = z.union([z.boolean(), z.stringbool()]);
const punch = z.object({
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  accuracy: z.coerce.number().min(0).optional().describe('GPS accuracy in metres'),
  isMocked: flag.default(false).describe('Whether the device reported a fake location provider'),
  ageSeconds: z.coerce.number().int().min(0).default(0)
    .describe('For offline punches: seconds since the punch. An age is used, not a time, so a wrong device clock does no harm'),
  clientId, note: optionalText(500),
});

/** Validates a punch and returns the shared columns. */
function verifyPunch(company, body, file) {
  const { settings } = company;
  const at = new Date(Date.now() - body.ageSeconds * 1000);
  if (body.ageSeconds > settings.maxOfflineHours * 3600) {
    throw invalid('OFFLINE_TOO_OLD', `Offline records older than ${settings.maxOfflineHours} hours are not accepted`);
  }
  if (settings.photoRequired && !file) throw invalid('PHOTO_REQUIRED', 'A photo is required');
  if (body.isMocked) throw invalid('MOCK_LOCATION', 'Turn off mock locations and try again');
  const located = body.latitude !== undefined && body.longitude !== undefined;
  const hasOffice = settings.officeLatitude !== null;
  const distance = located && hasOffice
    ? distanceM(body.latitude, body.longitude, settings.officeLatitude, settings.officeLongitude) : null;
  if (settings.geofenceEnforced) {
    if (!located) throw invalid('LOCATION_REQUIRED', 'Location is required');
    if ((body.accuracy ?? Infinity) > MAX_ACCURACY_M) throw invalid('LOCATION_INACCURATE', 'Location is not accurate enough, try again outdoors');
    if (distance > settings.geofenceRadiusM) {
      throw invalid('OUTSIDE_GEOFENCE', `You are ${distance} m from the office; the limit is ${settings.geofenceRadiusM} m`);
    }
  }
  return { at, latitude: body.latitude, longitude: body.longitude, distanceM: distance, offline: body.ageSeconds > 0, clientId: body.clientId };
}

const prefixed = (prefix, { at, latitude, longitude, distanceM: distance, offline, clientId: key }, fileId) => ({
  [`${prefix}At`]: at, [`${prefix}Latitude`]: latitude, [`${prefix}Longitude`]: longitude, [`${prefix}DistanceM`]: distance,
  [`${prefix}Offline`]: offline, [`${prefix}ClientId`]: key, [`${prefix}FileId`]: fileId,
});

const findShift = (shiftId) => (shiftId ? db.one('SELECT * FROM shifts WHERE id = ?', [shiftId]) : null);

/** The attendance that can be checked out at `instant`, if any. */
async function findOpen(company, userId, instant) {
  const latest = await db.one('SELECT * FROM attendances WHERE user_id = ? AND check_in_at <= ? ORDER BY check_in_at DESC LIMIT 1', [userId, instant]);
  if (!latest) return null;
  const shift = await findShift(latest.shiftId);
  return isStillOpen(latest, shift, company.settings.timezone, instant) ? { ...latest, shift } : null;
}

const byId = (attendanceId) => db.one(`${SELECT} WHERE a.id = ?`, [attendanceId]);

route({
  method: 'post', path: '/attendance/check-in', tag, tenant: true, roles: MEMBERS, status: 201, file: 'photo', body: punch,
  summary: 'Check in with location and photo',
  handler: async ({ company, user, body, file }) => byId(await idempotent(
    { table: 'attendances', column: 'check_in_client_id', userId: user.id, clientId: body.clientId },
    async () => {
      const verified = verifyPunch(company, body, file);
      if (await findOpen(company, user.id, verified.at)) throw conflict('ALREADY_CHECKED_IN', 'You are already checked in');
      const { workDate, shift } = await resolveWorkDay(company, user.id, verified.at);
      if (await db.one('SELECT id FROM attendances WHERE user_id = ? AND work_date = ?', [user.id, workDate])) {
        throw conflict('ALREADY_RECORDED', `Attendance for ${workDate} is already recorded`);
      }
      const stored = { file, allowed: IMAGES, companyId: company.id, ownerId: user.id };
      return withStoredFile(stored, (insertFile) => db.transaction(async (tx) => tx.insert('attendances', {
        companyId: company.id, userId: user.id, shiftId: shift?.id, workDate, note: body.note,
        ...evaluate({ company, shift, workDate, checkInAt: verified.at }),
        ...prefixed('checkIn', verified, await insertFile(tx)),
      })));
    },
  )),
});

route({
  method: 'post', path: '/attendance/check-out', tag, tenant: true, roles: MEMBERS, file: 'photo', body: punch,
  summary: 'Check out with location and photo',
  handler: async ({ company, user, body, file }) => byId(await idempotent(
    { table: 'attendances', column: 'check_out_client_id', userId: user.id, clientId: body.clientId },
    async () => {
      const verified = verifyPunch(company, body, file);
      const open = await findOpen(company, user.id, verified.at);
      if (!open) throw conflict('NOT_CHECKED_IN', 'You are not checked in');
      const stored = { file, allowed: IMAGES, companyId: company.id, ownerId: user.id };
      return withStoredFile(stored, (insertFile) => db.transaction(async (tx) => {
        const row = await tx.one('SELECT check_out_at FROM attendances WHERE id = ? FOR UPDATE', [open.id]);
        if (row.checkOutAt) throw conflict('NOT_CHECKED_IN', 'You have already checked out');
        await tx.update('attendances', { id: open.id }, {
          ...evaluate({ company, shift: open.shift, workDate: open.workDate, checkInAt: open.checkInAt, checkOutAt: verified.at }),
          ...prefixed('checkOut', verified, await insertFile(tx)),
          note: body.note ?? undefined,
        });
        return open.id;
      }));
    },
  )),
});

route({
  method: 'get', path: '/attendance/today', tag, tenant: true, roles: MEMBERS, summary: 'Own current shift and attendance',
  handler: async ({ company, user }) => {
    const now = new Date();
    const open = await findOpen(company, user.id, now);
    if (open) return { workDate: open.workDate, shift: open.shift, attendance: await byId(open.id), nextAction: 'CHECK_OUT' };
    const { workDate, shift } = await resolveWorkDay(company, user.id, now);
    const attendance = (await db.one(`${SELECT} WHERE a.user_id = ? AND a.work_date = ?`, [user.id, workDate])) ?? null;
    return { workDate, shift, attendance, nextAction: attendance ? null : 'CHECK_IN' };
  },
});

route({
  method: 'get', path: '/attendance', tag, tenant: true, summary: 'Attendance history',
  description: 'Employees only see their own records. Admins see everyone unless userId is given.',
  query: z.object({ ...paging, from: date.optional(), to: date.optional(), userId: id.optional(), status: z.enum(['ON_TIME', 'LATE']).optional() }),
  handler: ({ company, user, query }) => {
    const userId = ADMINS.includes(user.role) ? query.userId : user.id;
    const where = ['a.company_id = ?'];
    const params = [company.id];
    const add = (sql, value) => { if (value) { where.push(sql); params.push(value); } };
    add('a.user_id = ?', userId);
    add('a.work_date >= ?', query.from);
    add('a.work_date <= ?', query.to);
    add('a.status = ?', query.status);
    return db.paginate(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.work_date DESC, a.id DESC`, params, query);
  },
});

route({
  method: 'get', path: '/attendance/dashboard', tag, tenant: true, roles: ADMINS, summary: 'Who is present, late, absent or away on a date',
  query: z.object({ date: date.optional() }),
  handler: async ({ company, query }) => {
    const day = query.date ?? localDate(new Date(), company.settings.timezone);
    const roster = await rosterFor(company, day);
    const counts = { ON_TIME: 0, LATE: 0, NOT_CHECKED_IN: 0, ABSENT: 0, ON_LEAVE: 0, OFF: 0 };
    roster.forEach((entry) => { counts[entry.state] += 1; });
    const pending = await db.one(
      `SELECT (SELECT COUNT(*) FROM leave_requests WHERE company_id = ? AND status = 'PENDING') AS leave_requests,
              (SELECT COUNT(*) FROM overtime_requests WHERE company_id = ? AND status = 'PENDING') AS overtime_requests`,
      [company.id, company.id]);
    return {
      date: day, total: roster.length, counts, pending,
      employees: roster.map(({ userId, name, department, state, shift, attendance }) => ({
        userId, name, department, state, shiftName: shift?.name ?? null,
        checkInAt: attendance?.checkInAt ?? null, checkOutAt: attendance?.checkOutAt ?? null,
      })),
    };
  },
});

const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

function checkTimes(company, workDate, checkInAt, checkOutAt) {
  const now = new Date();
  if (checkInAt > now || checkOutAt > now) throw invalid('INVALID_TIME', 'Times cannot be in the future');
  if (checkOutAt && checkOutAt <= checkInAt) throw invalid('INVALID_TIME', 'Check-out must be after check-in');
  const DAY = 86_400_000;
  const dayStart = shiftWindow({ startTime: '00:00', endTime: '00:00' }, workDate, company.settings.timezone).start.getTime();
  if (Math.abs(checkInAt - dayStart) > 2 * DAY || (checkOutAt && checkOutAt - checkInAt > DAY)) {
    throw invalid('INVALID_TIME', 'Times must belong to the work date');
  }
}

route({
  method: 'post', path: '/attendance/manual', tag, tenant: true, roles: ADMINS, status: 201,
  summary: 'Record attendance for someone who could not check in',
  body: z.object({ userId: id, workDate: date, checkInAt: instant, checkOutAt: instant.nullish(), note: optionalText(500) }),
  handler: async ({ company, user, body }) => {
    checkTimes(company, body.workDate, body.checkInAt, body.checkOutAt);
    const shift = (await shiftResolver(company, [body.userId], body.workDate, body.workDate))(body.userId, body.workDate);
    return byId(await db.insert('attendances', {
      ...body, companyId: company.id, shiftId: shift?.id, correctedBy: user.id, ...evaluate({ company, shift, ...body }),
    }));
  },
});

route({
  method: 'patch', path: '/attendance/:id', tag, tenant: true, roles: ADMINS, params: idParams, summary: 'Correct check-in or check-out times',
  body: z.object({ checkInAt: instant.optional(), checkOutAt: instant.nullish(), note: optionalText(500) }),
  handler: async ({ company, user, params, body }) => {
    const current = await db.one('SELECT * FROM attendances WHERE id = ? AND company_id = ?', [params.id, company.id]);
    if (!current) throw notFound('Attendance');
    const checkInAt = body.checkInAt ?? current.checkInAt;
    const checkOutAt = body.checkOutAt === undefined ? current.checkOutAt : body.checkOutAt;
    checkTimes(company, current.workDate, checkInAt, checkOutAt);
    const shift = await findShift(current.shiftId);
    await db.update('attendances', { id: current.id }, {
      ...body, correctedBy: user.id, ...evaluate({ company, shift, workDate: current.workDate, checkInAt, checkOutAt }),
    });
    return byId(current.id);
  },
});

route({
  method: 'get', path: '/attendance/:id', tag, tenant: true, params: idParams, summary: 'Attendance details',
  handler: async ({ company, user, params }) => {
    const row = await db.one(`${SELECT} WHERE a.id = ? AND a.company_id = ?`, [params.id, company.id]);
    if (!row) throw notFound('Attendance');
    if (row.userId !== user.id && !ADMINS.includes(user.role)) throw forbidden();
    return row;
  },
});
