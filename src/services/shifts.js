const { DateTime } = require('luxon');
const db = require('../core/db');

const HOUR = 60;
/** How long before a shift someone may check in for it. */
const EARLY_CHECK_IN_MINUTES = 4 * HOUR;
/** How long after a shift a check-out still belongs to it. */
const LATE_CHECK_OUT_MINUTES = 6 * HOUR;
/** Without a shift, an open attendance is considered forgotten after this. */
const UNSCHEDULED_WINDOW_MINUTES = 16 * HOUR;

const addDays = (date, days) => DateTime.fromISO(date, { zone: 'utc' }).plus({ days }).toISODate();
const localDate = (instant, zone) => DateTime.fromJSDate(instant, { zone }).toISODate();
const datesBetween = (from, to) => {
  const dates = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  return dates;
};

/** Start and end instants of a shift on a date, in the company timezone. */
function shiftWindow(shift, date, zone) {
  const start = DateTime.fromISO(`${date}T${shift.startTime}`, { zone });
  const endDate = shift.endTime <= shift.startTime ? addDays(date, 1) : date;
  return { start: start.toJSDate(), end: DateTime.fromISO(`${endDate}T${shift.endTime}`, { zone }).toJSDate() };
}

/**
 * Returns `(userId, date) => shift | null`. An explicit schedule wins (its
 * shift may be null for a day off); otherwise the default shift applies on
 * company working days.
 */
async function shiftResolver(company, userIds, from, to) {
  if (!userIds.length) return () => null;
  const [shifts, users, rows] = await Promise.all([
    db.many('SELECT id, name, start_time, end_time, break_minutes FROM shifts WHERE company_id = ?', [company.id]),
    db.many('SELECT id, default_shift_id FROM users WHERE company_id = ? AND id IN (?)', [company.id, userIds]),
    db.many('SELECT user_id, work_date, shift_id FROM schedules WHERE company_id = ? AND user_id IN (?) AND work_date BETWEEN ? AND ?',
      [company.id, userIds, from, to]),
  ]);
  const shiftById = new Map(shifts.map((s) => [s.id, s]));
  const defaults = new Map(users.map((u) => [u.id, u.defaultShiftId]));
  const scheduled = new Map(rows.map((r) => [`${r.userId}:${r.workDate}`, r.shiftId]));
  return (userId, date) => {
    const key = `${userId}:${date}`;
    if (scheduled.has(key)) return shiftById.get(scheduled.get(key)) ?? null;
    const isWorkDay = company.settings.workDays.includes(DateTime.fromISO(date, { zone: 'utc' }).weekday);
    return (isWorkDay && shiftById.get(defaults.get(userId))) || null;
  };
}

/** Dates in the range that count as working days for leave purposes. */
async function workingDays(company, userId, from, to) {
  const [resolve, user, dayOffs] = await Promise.all([
    shiftResolver(company, [userId], from, to),
    db.one('SELECT default_shift_id FROM users WHERE id = ?', [userId]),
    db.many('SELECT work_date FROM schedules WHERE user_id = ? AND shift_id IS NULL AND work_date BETWEEN ? AND ?', [userId, from, to]),
  ]);
  const off = new Set(dayOffs.map((r) => r.workDate));
  return datesBetween(from, to).filter((date) => {
    if (resolve(userId, date)) return true;
    // Employees without any default shift still work on company working days.
    return !user.defaultShiftId && !off.has(date)
      && company.settings.workDays.includes(DateTime.fromISO(date, { zone: 'utc' }).weekday);
  });
}

/** Picks the work date an instant belongs to, which matters for night shifts. */
async function resolveWorkDay(company, userId, instant) {
  const zone = company.settings.timezone;
  const today = localDate(instant, zone);
  const candidates = [addDays(today, -1), today, addDays(today, 1)];
  const [resolve, taken] = await Promise.all([
    shiftResolver(company, [userId], candidates[0], candidates[2]),
    db.many('SELECT work_date FROM attendances WHERE user_id = ? AND work_date BETWEEN ? AND ?', [userId, candidates[0], candidates[2]]),
  ]);
  const used = new Set(taken.map((r) => r.workDate));
  for (const workDate of candidates) {
    const shift = resolve(userId, workDate);
    if (!shift || used.has(workDate)) continue;
    const { start, end } = shiftWindow(shift, workDate, zone);
    if (instant >= start - EARLY_CHECK_IN_MINUTES * 60_000 && instant < end) return { workDate, shift };
  }
  return { workDate: today, shift: resolve(userId, today) };
}

/** Whether an attendance without check-out can still be checked out at `instant`. */
function isStillOpen(attendance, shift, zone, instant) {
  if (attendance.checkOutAt) return false;
  const limit = shift
    ? shiftWindow(shift, attendance.workDate, zone).end.getTime() + LATE_CHECK_OUT_MINUTES * 60_000
    : new Date(attendance.checkInAt).getTime() + UNSCHEDULED_WINDOW_MINUTES * 60_000;
  return instant.getTime() <= limit;
}

module.exports = { addDays, localDate, datesBetween, shiftWindow, shiftResolver, workingDays, resolveWorkDay, isStillOpen };
