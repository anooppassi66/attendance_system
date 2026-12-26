const db = require('../core/db');
const { loadCompany, isSubscribed } = require('../core/auth');
const { addDays, localDate } = require('./shifts');
const { rosterFor } = require('./roster');
const { notify } = require('./notify');

const CHECK_OUT_REMINDER_WINDOW_MS = 30 * 60_000;

/** Sends due check-in and check-out reminders. Runs every minute; duplicates are dropped by dedupeKey. */
async function sendReminders(now = new Date()) {
  const companies = await db.many("SELECT id FROM companies WHERE status = 'ACTIVE'");
  for (const { id } of companies) {
    try {
      const company = await loadCompany(id);
      if (isSubscribed(company)) await remindCompany(company, now);
    } catch (err) {
      console.error(`Reminders failed for company ${id}:`, err.message);
    }
  }
}

async function remindCompany(company, now) {
  const today = localDate(now, company.settings.timezone);
  const lead = company.settings.reminderMinutesBefore * 60_000;
  // Yesterday covers night shifts ending today; tomorrow covers shifts starting just after midnight.
  for (const date of [addDays(today, -1), today, addDays(today, 1)]) {
    for (const entry of await rosterFor(company, date, now)) {
      if (!entry.shift) continue;
      const { start, end } = entry.window;
      if (entry.state === 'NOT_CHECKED_IN' && now >= start - lead && now < start) {
        await notify([entry.userId], {
          type: 'CHECK_IN_REMINDER',
          title: 'Time to check in',
          body: `Your ${entry.shift.name} shift starts at ${entry.shift.startTime}.`,
          dedupeKey: `check-in:${date}`,
        });
      }
      if (entry.isOpen && now >= end && now - end < CHECK_OUT_REMINDER_WINDOW_MS) {
        await notify([entry.userId], {
          type: 'CHECK_OUT_REMINDER',
          title: 'Remember to check out',
          body: `Your ${entry.shift.name} shift ended at ${entry.shift.endTime}.`,
          dedupeKey: `check-out:${date}`,
        });
      }
    }
  }
}

module.exports = { sendReminders };
