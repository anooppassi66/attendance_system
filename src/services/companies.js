const bcrypt = require('bcryptjs');
const config = require('../config');

const hashPassword = (password) => bcrypt.hash(password, 12);

/** Creates a tenant with settings, starter data, its first admin and a trial. */
async function createCompany(tx, { company, admin, timezone, passwordHash }) {
  const companyId = await tx.insert('companies', company);
  await tx.insert('company_settings', { companyId, timezone, workDays: [1, 2, 3, 4, 5] });
  const shiftId = await tx.insert('shifts', { companyId, name: 'Office hours', startTime: '09:00', endTime: '17:00', breakMinutes: 60 });
  await tx.insert('leave_types', { companyId, name: 'Annual leave', daysPerYear: 20 });
  await tx.insert('leave_types', { companyId, name: 'Sick leave', daysPerYear: 10 });
  await tx.insert('leave_types', { companyId, name: 'Unpaid leave', daysPerYear: null, isPaid: false });
  // Trials use the largest plan so every feature can be evaluated.
  const plan = await tx.one('SELECT id, currency FROM plans WHERE is_active ORDER BY max_employees DESC LIMIT 1');
  const now = new Date();
  await tx.insert('subscriptions', {
    companyId, planId: plan.id, status: 'TRIALING', price: 0, currency: plan.currency,
    startsAt: now, endsAt: new Date(now.getTime() + config.trialDays * 86_400_000),
  });
  const userId = await tx.insert('users', { ...admin, companyId, role: 'COMPANY_ADMIN', passwordHash, defaultShiftId: shiftId });
  return { companyId, userId };
}

module.exports = { hashPassword, createCompany };
