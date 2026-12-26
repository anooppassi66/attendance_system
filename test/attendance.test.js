const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const h = require('./helper');
const { sendReminders } = require('../src/services/reminders');

// 2027-03-10 is a Wednesday. Tokens live 15 minutes, so each step signs in anew.
let c;
const as = async (user) => h.call(await h.login(user.email));
const admin = () => as({ email: c.adminEmail });
const punch = (api, action, fields = {}, photo = h.JPEG) => api.form(`/attendance/check-${action}`, { ...h.OFFICE, accuracy: 10, ...fields }, photo);

before(async () => {
  h.at('2027-03-09T12:00:00Z');
  await h.setup();
  c = await h.makeCompany();
  // These tests cover more days than the 14 day trial.
  await h.db.run("UPDATE subscriptions SET ends_at = '2027-12-31'");
});

test('a normal late day: photo stored, lateness, hours and early leave computed', async () => {
  h.at('2027-03-10T09:25:00Z');
  let api = await as(c.emp);
  assert.equal((await api.get('/attendance/today')).body.data.nextAction, 'CHECK_IN');
  assert.equal((await punch(api, 'out')).body.error.code, 'NOT_CHECKED_IN');
  assert.equal((await api.form('/attendance/check-in', h.OFFICE)).body.error.code, 'PHOTO_REQUIRED');
  const res = await punch(api, 'in');
  assert.equal(res.status, 201);
  const { data } = res.body;
  assert.deepEqual([data.status, data.lateMinutes, data.workDate, data.checkInOffline], ['LATE', 25, '2027-03-10', false]);
  assert.equal((await punch(api, 'in')).body.error.code, 'ALREADY_CHECKED_IN');

  const photo = await api.get(`/files/${data.checkInFileId}`);
  assert.equal(photo.status, 200);
  assert.deepEqual(photo.body, h.JPEG);
  const other = await c.employee();
  assert.equal((await other.api.get(`/files/${data.checkInFileId}`)).status, 403);
  assert.equal((await other.api.get(`/attendance/${data.id}`)).status, 403);
  const rival = await h.makeCompany();
  assert.equal((await rival.admin.get(`/files/${data.checkInFileId}`)).status, 404);

  h.at('2027-03-10T16:30:00Z');
  api = await as(c.emp);
  assert.equal((await api.get('/attendance/today')).body.data.nextAction, 'CHECK_OUT');
  const out = (await punch(api, 'out')).body.data;
  assert.deepEqual([out.workMinutes, out.earlyLeaveMinutes], [425 - 60, 30]);
  assert.equal((await api.get('/attendance/today')).body.data.nextAction, null);
  assert.equal((await punch(api, 'in')).body.error.code, 'ALREADY_RECORDED');
});

test('offline punches use their age, are flagged, and are applied once', async () => {
  const user = await c.employee();
  h.at('2027-03-11T18:00:00Z');
  const api = await as(user);
  const clientId = randomUUID();
  const body = { clientId, ageSeconds: 9 * 3600 };
  const results = await Promise.all([punch(api, 'in', body), punch(api, 'in', body)]);
  const again = await punch(api, 'in', body);
  assert.deepEqual([...results, again].map((r) => r.status), [201, 201, 201]);
  assert.equal(new Set([...results, again].map((r) => r.body.data.id)).size, 1);
  assert.deepEqual([again.body.data.checkInAt, again.body.data.checkInOffline, again.body.data.status], ['2027-03-11T09:00:00.000Z', true, 'ON_TIME']);
  const out = await punch(api, 'out', { clientId: randomUUID(), ageSeconds: 3600 });
  assert.equal(out.body.data.checkOutAt, '2027-03-11T17:00:00.000Z');
  assert.equal((await punch(api, 'in', { ageSeconds: 49 * 3600 })).body.error.code, 'OFFLINE_TOO_OLD');
});

test('geofence, accuracy and mock locations', async () => {
  h.at('2027-03-12T09:00:00Z');
  const boss = await admin();
  assert.equal((await boss.patch('/company', { settings: { geofenceEnforced: true } })).status, 422);
  const set = await boss.patch('/company', { settings: { geofenceEnforced: true, officeLatitude: h.OFFICE.latitude, officeLongitude: h.OFFICE.longitude } });
  assert.equal(set.status, 200);
  const api = await as(c.emp);
  assert.equal((await punch(api, 'in', { latitude: 13.0 })).body.error.code, 'OUTSIDE_GEOFENCE');
  assert.equal((await punch(api, 'in', { accuracy: 900 })).body.error.code, 'LOCATION_INACCURATE');
  assert.equal((await punch(api, 'in', { isMocked: true })).body.error.code, 'MOCK_LOCATION');
  assert.equal((await api.form('/attendance/check-in', {}, h.JPEG)).body.error.code, 'LOCATION_REQUIRED');
  assert.equal(fs.readdirSync(path.join(process.env.UPLOAD_DIR, String(c.id))).length, 4, 'rejected punches leave no files');
  const ok = await punch(api, 'in', { latitude: h.OFFICE.latitude + 0.001 });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.data.checkInDistanceM, 111);
  await boss.patch('/company', { settings: { geofenceEnforced: false } });
});

test('uploads are checked by content, not name', async () => {
  h.at('2027-03-15T09:00:00Z');
  const api = await as(c.emp);
  const res = await punch(api, 'in', {}, Buffer.from('<script>alert(1)</script>'));
  assert.equal(res.body.error.code, 'UNSUPPORTED_FILE');
});

test('a night shift belongs to the day it starts', async () => {
  h.at('2027-03-15T10:00:00Z');
  const boss = await admin();
  const night = (await boss.post('/shifts', { name: 'Night', startTime: '22:00', endTime: '06:00' })).body.data;
  const user = await c.employee();
  await boss.post('/schedules', { userIds: [user.id], shiftId: night.id, from: '2027-03-15', to: '2027-03-19' });
  h.at('2027-03-16T00:30:00Z');
  const checkIn = (await punch(await as(user), 'in')).body.data;
  assert.deepEqual([checkIn.workDate, checkIn.lateMinutes, checkIn.shiftName], ['2027-03-15', 150, 'Night']);
  h.at('2027-03-16T06:05:00Z');
  assert.equal((await punch(await as(user), 'out')).body.data.workMinutes, 335);
  h.at('2027-03-16T21:50:00Z');
  assert.equal((await punch(await as(user), 'in')).body.data.workDate, '2027-03-16');
});

test('a forgotten check-out does not block the next day and can be corrected', async () => {
  const user = await c.employee();
  h.at('2027-03-17T09:00:00Z');
  const first = (await punch(await as(user), 'in')).body.data;
  h.at('2027-03-18T08:55:00Z');
  assert.equal((await punch(await as(user), 'in')).status, 201);
  const boss = await admin();
  assert.equal((await boss.patch(`/attendance/${first.id}`, { checkOutAt: '2027-03-17T08:00:00Z' })).status, 422);
  const fixed = (await boss.patch(`/attendance/${first.id}`, { checkOutAt: '2027-03-17T17:00:00Z', note: 'Forgot' })).body.data;
  assert.deepEqual([fixed.workMinutes, fixed.correctedBy], [420, c.adminId]);
  assert.equal((await (await as(user)).patch(`/attendance/${first.id}`, { note: 'x' })).status, 403);
  const manual = await boss.post('/attendance/manual', { userId: user.id, workDate: '2027-03-16', checkInAt: '2027-03-16T09:00:00Z', checkOutAt: '2027-03-16T17:00:00Z' });
  assert.deepEqual([manual.status, manual.body.data.workMinutes], [201, 420]);
});

test('schedules: day off overrides the default, clearing restores it; dashboard counts', async () => {
  const user = await c.employee();
  h.at('2027-03-24T18:00:00Z');
  const boss = await admin();
  await boss.post('/schedules', { userIds: [user.id], shiftId: null, from: '2027-03-22', to: '2027-03-28', weekdays: [3] });
  const week = (await (await as(user)).get('/schedules?from=2027-03-22&to=2027-03-28')).body.data;
  assert.deepEqual(week.map((d) => !!d.shift), [true, true, false, true, true, false, false]);
  const stateOf = async () => (await boss.get('/attendance/dashboard')).body.data.employees.find((e) => e.userId === user.id).state;
  assert.equal(await stateOf(), 'OFF');
  await boss.delete(`/schedules?userId=${user.id}&from=2027-03-22&to=2027-03-28`);
  assert.equal(await stateOf(), 'ABSENT');
  const dash = (await boss.get('/attendance/dashboard')).body.data;
  assert.equal(Object.values(dash.counts).reduce((x, y) => x + y), dash.total);
  assert.equal((await (await as(user)).get(`/schedules?from=2027-03-22&to=2027-03-28&userId=${c.emp.id}`)).status, 403);
});

test('reminders go out once, only to people who need them', async () => {
  const user = await c.employee();
  const mine = async () => (await (await as(user)).get('/notifications')).body.data.map((n) => n.type);
  h.at('2027-03-25T08:30:00Z');
  await sendReminders();
  assert.deepEqual(await mine(), []);
  h.at('2027-03-25T08:50:00Z');
  await sendReminders(); await sendReminders();
  assert.deepEqual(await mine(), ['CHECK_IN_REMINDER']);
  await punch(await as(user), 'in');
  h.at('2027-03-25T17:01:00Z');
  await sendReminders(); await sendReminders();
  assert.deepEqual(await mine(), ['CHECK_OUT_REMINDER', 'CHECK_IN_REMINDER']);
  await punch(await as(user), 'out');
  h.at('2027-03-27T08:50:00Z'); // Saturday
  await sendReminders();
  assert.equal((await mine()).length, 2);
});
