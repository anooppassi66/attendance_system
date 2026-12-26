const db = require('../core/db');
const { shiftResolver, shiftWindow, isStillOpen } = require('./shifts');

/** One entry per active employee for a date: shift, attendance and derived state. */
async function rosterFor(company, date, now = new Date()) {
  const [users, attendances, leaves] = await Promise.all([
    db.many("SELECT id, name, department FROM users WHERE company_id = ? AND status = 'ACTIVE' ORDER BY name", [company.id]),
    db.many('SELECT * FROM attendances WHERE company_id = ? AND work_date = ?', [company.id, date]),
    db.many(`SELECT user_id FROM leave_requests WHERE company_id = ? AND kind = 'LEAVE' AND status = 'APPROVED'
             AND ? BETWEEN start_date AND end_date`, [company.id, date]),
  ]);
  const resolve = await shiftResolver(company, users.map((u) => u.id), date, date);
  const byUser = new Map(attendances.map((a) => [a.userId, a]));
  const onLeave = new Set(leaves.map((l) => l.userId));
  const zone = company.settings.timezone;
  return users.map((user) => {
    const shift = resolve(user.id, date);
    const attendance = byUser.get(user.id) ?? null;
    const window = shift && shiftWindow(shift, date, zone);
    let state;
    if (attendance) state = attendance.status;
    else if (onLeave.has(user.id)) state = 'ON_LEAVE';
    else if (!shift) state = 'OFF';
    else state = now > window.end ? 'ABSENT' : 'NOT_CHECKED_IN';
    return {
      userId: user.id, name: user.name, department: user.department, state, shift, window, attendance,
      isOpen: !!attendance && isStillOpen(attendance, shift, zone, now),
    };
  });
}

module.exports = { rosterFor };
