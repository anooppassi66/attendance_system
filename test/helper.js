// Each test file runs in its own process with its own throwaway database.
// Point DB_HOST / DB_PORT / DB_USER / DB_PASSWORD at any MySQL 8+ server.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { after, mock } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.DB_NAME = `attendance_test_${process.pid}`;
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'attendance-test-'));
process.env.RATE_LIMIT_PER_MINUTE = '100000';
process.env.FIREBASE_SERVICE_ACCOUNT = '';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || '';

const request = require('supertest');
const migrate = require('../scripts/migrate');
const db = require('../src/core/db');
const cache = require('../src/core/cache');
const app = require('../src/app');
const { hashPassword } = require('../src/services/companies');

const PASSWORD = 'Password1!';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
const OFFICE = { latitude: 12.9716, longitude: 77.5946 };

const at = (iso) => { mock.timers.reset(); mock.timers.enable({ apis: ['Date'], now: new Date(iso) }); };

/** Small client: `const { status, body } = await call(token).get('/me')`. */
function call(token, companyId) {
  const send = (method) => (url, payload) => {
    let req = request(app)[method](`/api/v1${url}`);
    if (token) req = req.set('Authorization', `Bearer ${token}`);
    if (companyId) req = req.set('X-Company-Id', String(companyId));
    return payload === undefined ? req : req.send(payload);
  };
  return {
    ...Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map((m) => [m, send(m)])),
    form: (url, fields = {}, file, fileName = 'photo.jpg', fileField = 'photo') => {
      let req = send('post')(url);
      for (const [k, v] of Object.entries(fields)) req = req.field(k, String(v));
      return file ? req.attach(fileField, file, fileName) : req;
    },
  };
}

let counter = 0;
async function login(email) {
  const { body } = await call().post('/auth/login', { email, password: PASSWORD });
  return body.data.accessToken;
}

/** Registers a company with an admin and one employee on the default 09:00-17:00 UTC shift. */
async function makeCompany() {
  counter += 1;
  const adminEmail = `admin${counter}@t.test`;
  const reg = await call().post('/auth/register-company', { companyName: `Co ${counter}`, name: 'Admin', email: adminEmail, password: PASSWORD });
  if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
  const admin = call(reg.body.data.accessToken);
  const [shift] = (await admin.get('/shifts')).body.data;
  const employee = async () => {
    counter += 1;
    const email = `emp${counter}@t.test`;
    // Sign in again: tests move the clock past the first token's lifetime.
    const res = await call(await login(adminEmail)).post('/users', { name: `Emp ${counter}`, email, password: PASSWORD, defaultShiftId: shift.id });
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    const token = await login(email);
    return { id: res.body.data.id, email, token, api: call(token) };
  };
  return { id: reg.body.data.user.company.id, adminId: reg.body.data.user.id, adminEmail, auth: reg.body.data, admin, shift, employee, emp: await employee() };
}

async function makeSuperAdmin() {
  await db.insert('users', { role: 'SUPER_ADMIN', name: 'Root', email: 'root@t.test', passwordHash: await hashPassword(PASSWORD) });
  return login('root@t.test');
}

after(async () => {
  mock.timers.reset();
  await db.run(`DROP DATABASE IF EXISTS ${process.env.DB_NAME}`);
  await db.close();
  await cache.close();
  fs.rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true });
});

const log = console.log;
const setup = async () => { console.log = () => {}; await migrate(); console.log = log; };

module.exports = { setup, at, call, login, makeCompany, makeSuperAdmin, db, app, request, PASSWORD, JPEG, OFFICE };
