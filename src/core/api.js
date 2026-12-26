const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const config = require('../config');
const { ApiError, forbidden } = require('./errors');
const { authenticate, resolveCompany, requireSubscription } = require('./auth');

const router = express.Router();
const paths = {};
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1, fields: 20 } });

const jsonSchema = (schema) => {
  const { $schema, ...rest } = z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0', unrepresentable: 'any' });
  return rest;
};

function document({ method, path, tag, summary, description, isPublic, roles, tenant, feature, body, query, params, file, status = 200 }) {
  const parameters = [];
  for (const [where, schema] of [['path', params], ['query', query]]) {
    if (!schema) continue;
    const { properties = {}, required = [] } = jsonSchema(schema);
    for (const [name, property] of Object.entries(properties)) {
      parameters.push({ name, in: where, required: where === 'path' || required.includes(name), schema: property });
    }
  }
  if (tenant) {
    parameters.push({ name: 'X-Company-Id', in: 'header', schema: { type: 'integer' }, description: 'SUPER_ADMIN only: company to act on' });
  }
  let requestBody;
  if (file) {
    const schema = body ? jsonSchema(body) : { type: 'object', properties: {} };
    schema.properties[file] = { type: 'string', format: 'binary' };
    requestBody = { content: { 'multipart/form-data': { schema } } };
  } else if (body) {
    requestBody = { required: true, content: { 'application/json': { schema: jsonSchema(body) } } };
  }
  const error = (text) => ({ description: text, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
  const notes = [description, roles && `Roles: ${roles.join(', ')}.`, feature && `Requires the "${feature}" plan feature.`];
  const openPath = path.replace(/:(\w+)/g, '{$1}');
  (paths[openPath] ??= {})[method] = {
    tags: [tag],
    summary,
    description: notes.filter(Boolean).join(' '),
    parameters,
    requestBody,
    security: isPublic ? [] : [{ bearerAuth: [] }],
    responses: {
      [status]: { description: 'Success. The payload is in `data`.' },
      ...(!isPublic && { 401: error('Not signed in or session expired') }),
      ...(roles && { 403: error('Role not allowed') }),
      ...((body || query || params) && { 422: error('Validation failed') }),
    },
  };
}

const parse = (schema, value) => {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
  const first = details[0];
  throw new ApiError(422, 'VALIDATION_FAILED', first.field ? `${first.field}: ${first.message}` : first.message, details);
};

/**
 * Registers an endpoint and its OpenAPI entry from one definition.
 *
 * - `tenant`: resolves ctx.company; writes also need a live subscription
 *   unless `allowExpired` is set.
 * - `file`: name of an optional single multipart file, available as ctx.file.
 * - The handler's return value is sent as `{ data }`, or as is when it already
 *   has the `{ data, meta }` shape produced by paginate().
 */
function route(def) {
  document(def);
  const middlewares = [...(def.limits ?? [])];
  const guard = async (req, res, next) => {
    try {
      const ctx = { req, res };
      if (!def.isPublic) {
        ctx.user = await authenticate(req);
        if (def.roles && !def.roles.includes(ctx.user.role)) throw forbidden();
        if (def.tenant) {
          ctx.company = await resolveCompany(req, ctx.user);
          if ((def.method !== 'get' || def.feature) && !def.allowExpired) requireSubscription(ctx.company, def.feature);
        }
      }
      req.ctx = ctx;
      next();
    } catch (err) { next(err); }
  };
  // Authorise before accepting an upload into memory.
  middlewares.push(guard);
  if (def.file) middlewares.push(upload.single(def.file));
  router[def.method](def.path, ...middlewares, async (req, res, next) => {
    try {
      const { ctx } = req;
      if (def.params) ctx.params = parse(def.params, req.params);
      if (def.query) ctx.query = parse(def.query, req.query);
      if (def.body) ctx.body = parse(def.body, req.body);
      ctx.file = req.file;
      const result = await def.handler(ctx);
      if (res.headersSent) return;
      const isPage = result && typeof result === 'object' && 'data' in result && 'meta' in result;
      res.status(def.status ?? 200).json(isPage ? result : { data: result ?? null });
    } catch (err) { next(err); }
  });
}

const openapi = () => ({
  openapi: '3.0.3',
  info: {
    title: 'Attendance SaaS API',
    version: '1.0.0',
    description: 'Multi-tenant attendance API. Sign in with `POST /auth/login`, then press Authorize and paste the access token.',
  },
  servers: [{ url: '/api/v1' }],
  paths,
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: {
        type: 'object',
        properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: { type: 'array', items: { type: 'object' } } } } },
      },
    },
  },
});

module.exports = { route, router, openapi };
