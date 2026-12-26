const db = require('../core/db');
const { route } = require('../core/api');
const { notFound, forbidden, invalid } = require('../core/errors');
const { z, id, idParams, text, optionalText, paging } = require('../core/schemas');
const { DOCUMENTS, withStoredFile, removeStored, fullPath } = require('../services/files');
const { notify } = require('../services/notify');

const tag = 'Documents';
const feature = 'documents';
const ADMINS = ['SUPER_ADMIN', 'COMPANY_ADMIN'];
const SELECT = `SELECT d.id, d.title, d.category, d.description, d.user_id, d.file_id, d.created_at, f.original_name, f.mime, f.size,
  u.name AS user_name FROM documents d JOIN files f ON f.id = d.file_id LEFT JOIN users u ON u.id = d.user_id WHERE d.company_id = ?`;

route({
  method: 'get', path: '/documents', tag, tenant: true, feature, summary: 'List documents',
  description: 'Employees see company-wide documents and their own.',
  query: z.object({ ...paging, search: z.string().trim().max(100).optional(), category: z.string().max(80).optional() }),
  handler: ({ company, user, query }) => {
    let sql = SELECT;
    const params = [company.id];
    if (!ADMINS.includes(user.role)) { sql += ' AND (d.user_id IS NULL OR d.user_id = ?)'; params.push(user.id); }
    if (query.search) { sql += ' AND d.title LIKE ?'; params.push(`%${query.search}%`); }
    if (query.category) { sql += ' AND d.category = ?'; params.push(query.category); }
    return db.paginate(`${sql} ORDER BY d.id DESC`, params, query);
  },
});

route({
  method: 'post', path: '/documents', tag, tenant: true, feature, roles: ADMINS, status: 201, file: 'file', summary: 'Upload a document',
  body: z.object({
    title: text(200), category: text(80).default('General'), description: optionalText(1000),
    userId: id.optional().describe('Share with one employee only; omit for everyone'),
  }),
  handler: async ({ company, user, body, file }) => {
    if (!file) throw invalid('FILE_REQUIRED', 'Choose a file');
    const documentId = await withStoredFile({ file, allowed: DOCUMENTS, companyId: company.id, ownerId: user.id },
      (insertFile) => db.transaction(async (tx) => tx.insert('documents', {
        ...body, companyId: company.id, uploadedBy: user.id, fileId: await insertFile(tx),
      })));
    if (body.userId) await notify([body.userId], { type: 'DOCUMENT', title: 'New document', body: `"${body.title}" was shared with you.` });
    return db.one(`${SELECT} AND d.id = ?`, [company.id, documentId]);
  },
});

route({
  method: 'delete', path: '/documents/:id', tag, tenant: true, feature, roles: ADMINS, params: idParams, summary: 'Delete a document and its file',
  handler: async ({ company, params }) => {
    const row = await db.one('SELECT d.file_id, f.path FROM documents d JOIN files f ON f.id = d.file_id WHERE d.id = ? AND d.company_id = ?', [params.id, company.id]);
    if (!row) throw notFound('Document');
    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM documents WHERE id = ?', [params.id]);
      await tx.run('DELETE FROM files WHERE id = ?', [row.fileId]);
    });
    await removeStored(row.path);
  },
});

route({
  method: 'get', path: '/files/:id', tag, tenant: true, params: idParams, summary: 'Download an attendance photo, attachment or document',
  description: 'Admins may read all files of their company; employees only their own and documents shared with them.',
  handler: async ({ company, user, params, res }) => {
    const file = await db.one('SELECT * FROM files WHERE id = ? AND company_id = ?', [params.id, company.id]);
    if (!file) throw notFound('File');
    if (!ADMINS.includes(user.role) && file.ownerId !== user.id) {
      const shared = await db.one('SELECT id FROM documents WHERE file_id = ? AND (user_id IS NULL OR user_id = ?)', [file.id, user.id]);
      if (!shared) throw forbidden();
    }
    res.attachment(file.originalName).set({ 'Content-Type': file.mime, 'Cache-Control': 'private, max-age=3600' });
    await new Promise((resolve, reject) => {
      res.sendFile(fullPath(file.path), { dotfiles: 'allow', cacheControl: false }, (err) => {
        if (err && !res.headersSent) reject(err.code === 'ENOENT' ? notFound('File') : err);
        else resolve();
      });
    });
  },
});
