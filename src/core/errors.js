class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

const notFound = (what) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
const conflict = (code, message) => new ApiError(409, code, message);
const invalid = (code, message) => new ApiError(422, code, message);
const forbidden = (message = 'You do not have access to this') => new ApiError(403, 'FORBIDDEN', message);
const unauthorized = (code, message) => new ApiError(401, code, message);

function toApiError(err) {
  if (err instanceof ApiError) return err;
  if (err.code === 'ER_DUP_ENTRY') return conflict('DUPLICATE', 'A record with the same value already exists');
  if (err.code === 'ER_NO_REFERENCED_ROW_2') return invalid('INVALID_REFERENCE', 'A referenced record does not exist');
  if (err.code === 'ER_ROW_IS_REFERENCED_2') return conflict('IN_USE', 'This record is still in use');
  if (err.code === 'LIMIT_FILE_SIZE') return new ApiError(413, 'FILE_TOO_LARGE', 'The file is too large');
  if (err.name === 'MulterError') return new ApiError(400, 'BAD_UPLOAD', err.message);
  if (err.type === 'entity.parse.failed') return new ApiError(400, 'BAD_JSON', 'Malformed JSON body');
  if (err.type === 'entity.too.large') return new ApiError(413, 'BODY_TOO_LARGE', 'Request body is too large');
  return null;
}

module.exports = { ApiError, notFound, conflict, invalid, forbidden, unauthorized, toApiError };
