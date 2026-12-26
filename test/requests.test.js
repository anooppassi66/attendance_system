const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const h = require('./helper');

let c; let types;
const PDF = Buffer.from('%PDF-1.4 test');
before(async () => {
  await h.setup();
  c = await h.makeCompany();
  types = Object.fromEntries((await c.admin.get('/leave-types')).body.data.map((t) => [t.name, t]));
});
const leave = (api, startDate, endDate, extra = {}) => api.form('/leave-requests',
  { kind: 'LEAVE', leaveTypeId: types['Annual leave'].id, startDate, endDate, reason: 'Trip', ...extra });
const code = (res) => res.body.error?.code;

test('leave counts working days, holds balance and prevents overlap', async () => {
  const { api } = c.emp;
  const res = await leave(api, '2027-03-12', '2027-03-15'); // Friday to Monday
  assert.equal(res.status, 201);
  assert.equal(res.body.data.days, 2);
  assert.equal(code(await leave(api, '2027-03-15', '2027-03-16')), 'OVERLAP');
  assert.equal(code(await leave(api, '2027-03-20', '2027-03-21')), 'NO_WORKING_DAYS');
  assert.equal(code(await leave(api, '2027-12-30', '2028-01-04')), 'CROSSES_YEAR');
  assert.equal(code(await leave(api, '2027-06-01', '2027-06-30')), 'INSUFFICIENT_BALANCE');
  const annual = (await api.get('/leave-balances?year=2027')).body.data.find((b) => b.name === 'Annual leave');
  assert.deepEqual([annual.used, annual.remaining], [2, 18]);
});

test('parallel requests cannot overspend a balance', async () => {
  const user = await c.employee();
  // 15 working days each against a balance of 20.
  const results = await Promise.all([leave(user.api, '2027-05-03', '2027-05-21'), leave(user.api, '2027-07-05', '2027-07-23')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 422]);
});

test('retries with the same client id create one request', async () => {
  const user = await c.employee();
  const clientId = randomUUID();
  const results = await Promise.all([1, 2].map(() => leave(user.api, '2027-08-02', '2027-08-02', { clientId })));
  assert.deepEqual(results.map((r) => r.status), [201, 201]);
  assert.equal((await user.api.get('/leave-requests')).body.meta.total, 1);
});

test('permission, attachments, review and cancel', async () => {
  const user = await c.employee();
  const form = { kind: 'PERMISSION', startDate: '2027-04-01', startTime: '10:00', endTime: '12:00', reason: 'Dentist' };
  assert.equal(code(await user.api.form('/leave-requests', { ...form, endTime: '09:00' })), 'INVALID_RANGE');
  const res = await user.api.form('/leave-requests', form, PDF, 'note.pdf', 'attachment');
  assert.equal(res.status, 201);
  assert.ok(res.body.data.fileId);
  assert.equal((await user.api.form('/leave-requests', { ...form, startTime: '13:00', endTime: '14:00' })).status, 201, 'other hours are free');
  const { id } = res.body.data;
  assert.equal((await user.api.patch(`/leave-requests/${id}/review`, { status: 'APPROVED' })).status, 403);
  assert.equal((await user.api.get('/leave-requests?scope=company')).status, 403);
  const reviews = await Promise.all([1, 2].map(() => c.admin.patch(`/leave-requests/${id}/review`, { status: 'APPROVED', note: 'Ok' })));
  assert.deepEqual(reviews.map((r) => r.status).sort(), [200, 409]);
  assert.equal(code(await user.api.post(`/leave-requests/${id}/cancel`)), 'NOT_CANCELLABLE');
  assert.equal((await user.api.get('/notifications')).body.meta.unread, 1);
  await user.api.post('/notifications/read-all');
  assert.equal((await user.api.get('/notifications')).body.meta.unread, 0);
  const rival = await h.makeCompany();
  const pending = (await leave(user.api, '2027-09-01', '2027-09-01')).body.data;
  assert.equal((await rival.admin.patch(`/leave-requests/${pending.id}/review`, { status: 'APPROVED' })).status, 404);
  assert.equal((await user.api.post(`/leave-requests/${pending.id}/cancel`)).body.data.status, 'CANCELLED');
});

test('approved leave shows on the dashboard', async () => {
  const user = await c.employee();
  const { id } = (await leave(user.api, '2027-10-04', '2027-10-04')).body.data;
  await c.admin.patch(`/leave-requests/${id}/review`, { status: 'APPROVED' });
  const day = (await c.admin.get('/attendance/dashboard?date=2027-10-04')).body.data;
  assert.equal(day.employees.find((e) => e.userId === user.id).state, 'ON_LEAVE');
});

test('overtime spans midnight and detects overlap across days', async () => {
  const { api } = c.emp;
  const ask = (workDate, startTime, endTime) => api.post('/overtime-requests', { workDate, startTime, endTime, reason: 'Release' });
  const res = await ask('2027-03-10', '22:00', '01:30');
  assert.equal(res.body.data.minutes, 210);
  assert.equal(code(await ask('2027-03-11', '01:00', '02:00')), 'OVERLAP');
  assert.equal((await ask('2027-03-11', '01:30', '02:00')).status, 201);
  const done = await c.admin.patch(`/overtime-requests/${res.body.data.id}/review`, { status: 'REJECTED', note: 'No budget' });
  assert.equal(done.body.data.status, 'REJECTED');
});

test('an admin cannot approve their own request while another admin exists', async () => {
  const own = (await leave(c.admin, '2027-11-01', '2027-11-01')).body.data;
  const other = await c.employee();
  await c.admin.patch(`/users/${other.id}`, { role: 'COMPANY_ADMIN' });
  assert.equal((await c.admin.patch(`/leave-requests/${own.id}/review`, { status: 'APPROVED' })).status, 403);
  assert.equal((await other.api.patch(`/leave-requests/${own.id}/review`, { status: 'APPROVED' })).status, 200);
});

test('documents: visibility, download, delete', async () => {
  const other = await c.employee();
  const up = (fields) => c.admin.form('/documents', fields, PDF, 'Règlement.pdf', 'file');
  const shared = (await up({ title: 'Handbook' })).body.data;
  const secret = (await up({ title: 'Contract', userId: c.emp.id })).body.data;
  assert.equal(shared.originalName, 'Règlement.pdf');
  assert.equal((await c.emp.api.form('/documents', { title: 'x' }, PDF, 'a.pdf', 'file')).status, 403);
  assert.deepEqual((await other.api.get('/documents')).body.data.map((d) => d.title), ['Handbook']);
  assert.equal((await c.emp.api.get('/documents')).body.meta.total, 2);
  assert.equal((await other.api.get(`/files/${shared.fileId}`)).status, 200);
  assert.equal((await other.api.get(`/files/${secret.fileId}`)).status, 403);
  assert.equal((await c.admin.delete(`/documents/${shared.id}`)).status, 200);
  assert.equal((await c.admin.get(`/files/${shared.fileId}`)).status, 404);
});
