const db = require('../core/db');
const { route } = require('../core/api');
const { invalid, conflict, notFound } = require('../core/errors');
const idempotent = require('../core/idempotent');
const { z, id, idParams, date, time, text, optionalText, clientId, paging } = require('../core/schemas');
const { DOCUMENTS, withStoredFile } = require('../services/files');
const { workingDays, addDays, shiftWindow } = require('../services/shifts');
const { review, cancel, list } = require('../services/requests');
const { notifyAdmins } = require('../services/notify');

const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const MEMBERS = ['COMPANY_ADMIN', 'EMPLOYEE'];
const STATUS = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
const listQuery = z.object({ ...paging, status: STATUS.optional(), scope: z.enum(['own', 'company']).default('own') });
const reviewBody = z.object({ status: z.enum(['APPROVED', 'REJECTED']), note: optionalText(500) });

// ---------------------------------------------------------------- leave types
{
  const tag = 'Leave';
  const fields = { name: text(100), daysPerYear: z.number().int().min(1).max(366).nullable(), isPaid: z.boolean() };
  const find = async (companyId, typeId) => {
    const type = await db.one('SELECT * FROM leave_types WHERE company_id = ? AND id = ?', [companyId, typeId]);
    if (!type) throw notFound('Leave type');
    return type;
  };
  route({
    method: 'get', path: '/leave-types', tag, tenant: true, summary: 'List leave types',
    handler: ({ company }) => db.many('SELECT * FROM leave_types WHERE company_id = ? ORDER BY is_active DESC, name', [company.id]),
  });
  route({
    method: 'post', path: '/leave-types', tag, tenant: true, roles: ADMINS, status: 201, summary: 'Create a leave type',
    body: z.object({ ...fields, isPaid: fields.isPaid.default(true) }),
    handler: async ({ company, body }) => find(company.id, await db.insert('leave_types', { ...body, companyId: company.id })),
  });
  route({
    method: 'patch', path: '/leave-types/:id', tag, tenant: true, roles: ADMINS, params: idParams, summary: 'Update a leave type',
    body: z.object({ ...fields, isActive: z.boolean() }).partial(),
    handler: async ({ company, params, body }) => {
      await db.update('leave_types', { id: params.id, companyId: company.id }, body);
      return find(company.id, params.id);
    },
  });
}

// ------------------------------------------------------------ leave requests
{
  const tag = 'Leave';
  // Pending days count too, so a balance cannot be spent twice.
  const USED_DAYS = `SELECT COALESCE(SUM(days), 0) AS used FROM leave_requests WHERE user_id = ? AND leave_type_id = ?
    AND status IN ('PENDING','APPROVED') AND YEAR(start_date) = ?`;
  const COLUMNS = ', t.name AS leave_type_name';
  const JOINS = 'LEFT JOIN leave_types t ON t.id = r.leave_type_id';
  const byId = (requestId) => db.one(`SELECT r.*${COLUMNS} FROM leave_requests r ${JOINS} WHERE r.id = ?`, [requestId]);

  route({
    method: 'get', path: '/leave-balances', tag, tenant: true, roles: MEMBERS, summary: 'Own leave balance for a year',
    query: z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }),
    handler: async ({ company, user, query }) => {
      const year = query.year ?? new Date().getUTCFullYear();
      const types = await db.many('SELECT id, name, days_per_year, is_paid FROM leave_types WHERE company_id = ? AND is_active ORDER BY name', [company.id]);
      return Promise.all(types.map(async (type) => {
        const used = Number((await db.one(USED_DAYS, [user.id, type.id, year])).used);
        return { ...type, used, remaining: type.daysPerYear === null ? null : Math.max(0, type.daysPerYear - used) };
      }));
    },
  });

  route({
    method: 'get', path: '/leave-requests', tag, tenant: true, query: listQuery, summary: 'List leave and permission requests',
    handler: (ctx) => list('leave_requests', COLUMNS, JOINS, ctx),
  });

  route({
    method: 'post', path: '/leave-requests', tag, tenant: true, roles: MEMBERS, status: 201, file: 'attachment',
    summary: 'Request leave (full days) or permission (hours on one day)',
    body: z.object({
      kind: z.enum(['LEAVE', 'PERMISSION']), leaveTypeId: id.optional().describe('Required for LEAVE'),
      startDate: date, endDate: date.optional().describe('Defaults to startDate'),
      startTime: time.optional().describe('Required for PERMISSION'), endTime: time.optional().describe('Required for PERMISSION'),
      reason: text(1000), clientId,
    }),
    handler: async ({ company, user, body, file }) => byId(await idempotent(
      { table: 'leave_requests', userId: user.id, clientId: body.clientId },
      async () => {
        const isLeave = body.kind === 'LEAVE';
        const endDate = isLeave ? body.endDate ?? body.startDate : body.startDate;
        const base = { companyId: company.id, userId: user.id, kind: body.kind, startDate: body.startDate, endDate, reason: body.reason, clientId: body.clientId };
        let days = 0;
        if (isLeave) {
          if (!body.leaveTypeId) throw invalid('LEAVE_TYPE_REQUIRED', 'Choose a leave type');
          if (endDate < body.startDate) throw invalid('INVALID_RANGE', 'The end date is before the start date');
          if (endDate.slice(0, 4) !== body.startDate.slice(0, 4)) {
            throw invalid('CROSSES_YEAR', 'Leave across two years must be sent as two requests');
          }
          days = (await workingDays(company, user.id, body.startDate, endDate)).length;
          if (!days) throw invalid('NO_WORKING_DAYS', 'There are no working days in this period');
        } else if (!body.startTime || !body.endTime || body.endTime <= body.startTime) {
          throw invalid('INVALID_RANGE', 'Choose a start time and a later end time');
        }
        const stored = { file, allowed: DOCUMENTS, companyId: company.id, ownerId: user.id };
        return withStoredFile(stored, (insertFile) => db.transaction(async (tx) => {
          // Serialises this user's requests so the overlap and balance checks hold.
          await tx.one('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.id]);
          const overlap = await tx.one(
            `SELECT id FROM leave_requests WHERE user_id = ? AND status IN ('PENDING','APPROVED') AND start_date <= ? AND end_date >= ?
             AND (kind = 'LEAVE' OR ? = 'LEAVE' OR (start_time < ? AND end_time > ?)) LIMIT 1`,
            [user.id, endDate, body.startDate, body.kind, body.endTime ?? null, body.startTime ?? null]);
          if (overlap) throw conflict('OVERLAP', 'You already have a request for this period');
          if (!isLeave) {
            return tx.insert('leave_requests', { ...base, startTime: body.startTime, endTime: body.endTime, fileId: await insertFile(tx) });
          }
          const type = await tx.one('SELECT * FROM leave_types WHERE id = ? AND company_id = ? AND is_active', [body.leaveTypeId, company.id]);
          if (!type) throw notFound('Leave type');
          if (type.daysPerYear !== null) {
            const { used } = await tx.one(USED_DAYS, [user.id, type.id, Number(body.startDate.slice(0, 4))]);
            const remaining = type.daysPerYear - Number(used);
            if (days > remaining) throw invalid('INSUFFICIENT_BALANCE', `This needs ${days} days; you have ${Math.max(0, remaining)} left`);
          }
          return tx.insert('leave_requests', { ...base, leaveTypeId: type.id, days, fileId: await insertFile(tx) });
        })).then(async (requestId) => {
          await notifyAdmins(company.id, { type: 'APPROVAL', title: 'New leave request', body: `${user.name} sent a request for ${body.startDate}.` }, user.id);
          return requestId;
        });
      },
    )),
  });

  route({
    method: 'patch', path: '/leave-requests/:id/review', tag, tenant: true, roles: ADMINS, params: idParams, body: reviewBody,
    summary: 'Approve or reject a request',
    handler: async (ctx) => { await review('leave_requests', { ...ctx, id: ctx.params.id, ...ctx.body }); return byId(ctx.params.id); },
  });
  route({
    method: 'post', path: '/leave-requests/:id/cancel', tag, tenant: true, params: idParams, summary: 'Withdraw own pending request',
    handler: async (ctx) => { await cancel('leave_requests', { ...ctx, id: ctx.params.id }); return byId(ctx.params.id); },
  });
}

// ------------------------------------------------------------------ overtime
{
  const tag = 'Overtime';
  const feature = 'overtime';
  const byId = (requestId) => db.one('SELECT * FROM overtime_requests WHERE id = ?', [requestId]);

  route({
    method: 'get', path: '/overtime-requests', tag, tenant: true, feature, query: listQuery, summary: 'List overtime requests',
    handler: (ctx) => list('overtime_requests', '', '', ctx),
  });
  route({
    method: 'post', path: '/overtime-requests', tag, tenant: true, feature, roles: MEMBERS, status: 201, summary: 'Request overtime',
    description: 'An end time at or before the start time means the overtime ends the next day.',
    body: z.object({ workDate: date, startTime: time, endTime: time, reason: text(1000), clientId }),
    handler: async ({ company, user, body }) => byId(await idempotent(
      { table: 'overtime_requests', userId: user.id, clientId: body.clientId },
      async () => {
        const span = (r) => shiftWindow(r, r.workDate, company.settings.timezone);
        const wanted = span(body);
        const minutes = Math.round((wanted.end - wanted.start) / 60_000);
        const requestId = await db.transaction(async (tx) => {
          await tx.one('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.id]);
          const nearby = await tx.many(
            "SELECT work_date, start_time, end_time FROM overtime_requests WHERE user_id = ? AND status IN ('PENDING','APPROVED') AND work_date BETWEEN ? AND ?",
            [user.id, addDays(body.workDate, -1), addDays(body.workDate, 1)]);
          if (nearby.map(span).some((s) => s.start < wanted.end && s.end > wanted.start)) {
            throw conflict('OVERLAP', 'You already have an overtime request for this time');
          }
          return tx.insert('overtime_requests', { ...body, companyId: company.id, userId: user.id, minutes });
        });
        await notifyAdmins(company.id, { type: 'APPROVAL', title: 'New overtime request', body: `${user.name} requested overtime on ${body.workDate}.` }, user.id);
        return requestId;
      },
    )),
  });
  route({
    method: 'patch', path: '/overtime-requests/:id/review', tag, tenant: true, feature, roles: ADMINS, params: idParams, body: reviewBody,
    summary: 'Approve or reject overtime',
    handler: async (ctx) => { await review('overtime_requests', { ...ctx, id: ctx.params.id, ...ctx.body }); return byId(ctx.params.id); },
  });
  route({
    method: 'post', path: '/overtime-requests/:id/cancel', tag, tenant: true, feature, params: idParams, summary: 'Withdraw own pending overtime request',
    handler: async (ctx) => { await cancel('overtime_requests', { ...ctx, id: ctx.params.id }); return byId(ctx.params.id); },
  });
}
