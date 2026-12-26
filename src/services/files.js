const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const config = require('../config');
const { invalid } = require('../core/errors');

const starts = (bytes, offset = 0) => (buf) => buf.subarray(offset, offset + bytes.length).equals(Buffer.from(bytes));
const ZIP = starts([0x50, 0x4b, 0x03, 0x04]);
const OLE = starts([0xd0, 0xcf, 0x11, 0xe0]);
const JPEG = { mime: 'image/jpeg', matches: starts([0xff, 0xd8, 0xff]) };
const office = (kind) => `application/vnd.openxmlformats-officedocument.${kind}`;

const IMAGES = {
  jpg: JPEG,
  jpeg: JPEG,
  png: { mime: 'image/png', matches: starts([0x89, 0x50, 0x4e, 0x47]) },
};
const DOCUMENTS = {
  ...IMAGES,
  pdf: { mime: 'application/pdf', matches: starts([0x25, 0x50, 0x44, 0x46]) },
  docx: { mime: office('wordprocessingml.document'), matches: ZIP },
  xlsx: { mime: office('spreadsheetml.sheet'), matches: ZIP },
  pptx: { mime: office('presentationml.presentation'), matches: ZIP },
  doc: { mime: 'application/msword', matches: OLE },
  xls: { mime: 'application/vnd.ms-excel', matches: OLE },
  txt: { mime: 'text/plain', matches: (buf) => !buf.includes(0) },
};

/** Checks the extension against the real content; the client's MIME type is ignored. */
function checkFile(file, allowed) {
  const ext = path.extname(file.originalname).slice(1).toLowerCase();
  const type = Object.hasOwn(allowed, ext) ? allowed[ext] : null;
  if (!type?.matches(file.buffer)) {
    throw invalid('UNSUPPORTED_FILE', `Upload a valid ${Object.keys(allowed).join(', ')} file`);
  }
  return { ext, mime: type.mime };
}

const fullPath = (relative) => path.join(config.uploadDir, relative);

/**
 * Stores an upload, then runs `fn(insertFile)` where `insertFile(tx)` creates
 * the files row. The stored file is removed again if `fn` fails.
 */
async function withStoredFile({ file, allowed, companyId, ownerId }, fn) {
  if (!file) return fn(async () => null);
  const { ext, mime } = checkFile(file, allowed);
  const relative = path.join(String(companyId), `${randomUUID()}.${ext}`);
  await fs.mkdir(path.dirname(fullPath(relative)), { recursive: true });
  await fs.writeFile(fullPath(relative), file.buffer);
  try {
    // Multer decodes multipart file names as latin1; browsers and Dio send UTF-8.
    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8').slice(0, 255);
    return await fn((tx) => tx.insert('files', { companyId, ownerId, path: relative, originalName, mime, size: file.size }));
  } catch (err) {
    await removeStored(relative);
    throw err;
  }
}

const removeStored = (relative) => fs.rm(fullPath(relative), { force: true });

module.exports = { IMAGES, DOCUMENTS, withStoredFile, removeStored, fullPath };
