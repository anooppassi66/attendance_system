const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const swaggerUi = require('swagger-ui-express');
const config = require('./config');
const db = require('./core/db');
const limits = require('./core/limits');
const { router, openapi } = require('./core/api');
const { ApiError, toApiError } = require('./core/errors');

for (const name of ['auth', 'companies', 'users', 'shifts', 'attendance', 'requests', 'documents', 'subscriptions', 'notifications']) {
  require(`./routes/${name}`);
}

const app = express();
app.set('trust proxy', config.trustProxy);
if (!config.isTest) app.use(morgan(config.isProduction ? 'combined' : 'dev'));

app.get('/health', async (req, res) => {
  try {
    await db.one('SELECT 1 AS ok');
    res.json({ status: 'ok' });
  } catch { res.status(503).json({ status: 'database unavailable' }); }
});
app.get('/openapi.json', (req, res) => res.json(openapi()));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi()));

app.use(helmet());
app.use(cors({ origin: config.corsOrigins }));
app.use(express.json({ limit: '200kb' }));
app.use('/api/v1', limits.general, router);
app.use((req, res, next) => next(new ApiError(404, 'NOT_FOUND', 'Endpoint not found')));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const known = toApiError(err);
  if (!known) console.error(err);
  const { status, code, message, details } = known ?? new ApiError(500, 'INTERNAL', 'Something went wrong');
  res.status(status).json({ error: { code, message, details } });
});

module.exports = app;
