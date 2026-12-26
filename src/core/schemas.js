const { z } = require('zod');
const { DateTime, IANAZone } = require('luxon');

const id = z.coerce.number().int().positive();
const date = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && DateTime.fromISO(v).isValid, 'Use YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const text = (max) => z.string().trim().min(1).max(max);
const optionalText = (max) => z.string().trim().max(max).nullish().transform((v) => (v === '' ? null : v));

module.exports = {
  z,
  id,
  date,
  time,
  text,
  optionalText,
  email: z.string().trim().toLowerCase().max(190).pipe(z.email()),
  // bcrypt only reads the first 72 bytes.
  password: z.string().min(8).refine((v) => Buffer.byteLength(v) <= 72, 'Too long'),
  timezone: z.string().refine((v) => IANAZone.isValidZone(v), 'Unknown timezone'),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((v) => [...new Set(v)].sort()),
  clientId: z.uuid().optional().describe('Client generated id; retries with the same id are not applied twice'),
  idParams: z.object({ id }),
  paging: { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) },
};
