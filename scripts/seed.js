// Creates the first SUPER_ADMIN. `npm run seed -- --demo` also adds a demo company.
const db = require('../src/core/db');
const config = require('../src/config');
const cache = require('../src/core/cache');
const { hashPassword, createCompany } = require('../src/services/companies');

const DEMO_PASSWORD = 'Demo@12345';

async function seed() {
  const { SUPER_ADMIN_EMAIL: email, SUPER_ADMIN_PASSWORD: password } = process.env;
  if (!email || !password || password.length < 8) {
    throw new Error('Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD (8+ characters) in .env');
  }
  const exists = (address) => db.one('SELECT id FROM users WHERE email = ?', [address]);
  if (!await exists(email.toLowerCase())) {
    await db.insert('users', { role: 'SUPER_ADMIN', name: 'Super Admin', email: email.toLowerCase(), passwordHash: await hashPassword(password) });
    console.log(`Created SUPER_ADMIN ${email}`);
  }
  if (!process.argv.includes('--demo')) return;
  if (config.isProduction) throw new Error('Refusing to add demo accounts in production');
  if (await exists('admin@demo.test')) return;
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  await db.transaction(async (tx) => {
    const { companyId, userId } = await createCompany(tx, {
      company: { name: 'Demo Company', email: 'admin@demo.test' },
      admin: { name: 'Demo Admin', email: 'admin@demo.test' },
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      passwordHash,
    });
    const { defaultShiftId } = await tx.one('SELECT default_shift_id FROM users WHERE id = ?', [userId]);
    for (const [name, code] of [['Asha Employee', 'E001'], ['Ravi Employee', 'E002']]) {
      await tx.insert('users', {
        companyId, role: 'EMPLOYEE', name, email: `${name.split(' ')[0].toLowerCase()}@demo.test`, employeeCode: code,
        department: 'Operations', defaultShiftId, passwordHash,
      });
    }
  });
  console.log(`Created demo users admin@demo.test, asha@demo.test, ravi@demo.test (password ${DEMO_PASSWORD})`);
}

seed().catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => Promise.all([db.close(), cache.close()]));
