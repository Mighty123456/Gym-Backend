const multer = require('multer');
const path = require('path');
const { sanitizeMultipart } = require('./sanitize');

// Diet / workout plan attachments. Kept under Vercel's 4.5 MB request body limit.
const MAX_BYTES = 4 * 1024 * 1024;
const ALLOWED = {
  '.pdf': ['application/pdf'],
  '.txt': ['text/plain'],
  '.doc': ['application/msword'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.webp': ['image/webp']
};

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okTypes = ALLOWED[ext];
    // Some phones send octet-stream for documents: the extension + content check below decide then
    if (okTypes && (okTypes.includes(file.mimetype) || file.mimetype === 'application/octet-stream')) return cb(null, true);
    cb(new Error('Allowed files: PDF, TXT, DOC, DOCX, JPG, PNG, WEBP'));
  }
});

/** Check the file really is what its extension says (first bytes), so renamed files are rejected. */
const looksValid = (buf, ext) => {
  if (!buf || buf.length === 0) return false;
  const head = buf.subarray(0, 8);
  switch (ext) {
    case '.pdf': return head.toString('latin1', 0, 5) === '%PDF-';
    case '.png': return head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG';
    case '.jpg': case '.jpeg': return head[0] === 0xff && head[1] === 0xd8;
    case '.webp': return buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP';
    case '.docx': return head[0] === 0x50 && head[1] === 0x4b; // zip
    case '.doc': return head[0] === 0xd0 && head[1] === 0xcf; // OLE compound file
    case '.txt': return !buf.subarray(0, 4096).includes(0); // no binary NUL bytes
    default: return false;
  }
};

module.exports = { docUpload: sanitizeMultipart(docUpload), looksValid, MAX_BYTES };
