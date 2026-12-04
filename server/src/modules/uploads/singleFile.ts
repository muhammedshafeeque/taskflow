import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { isAllowedType, MAX_UPLOAD_BYTES } from './fileValidation';

const memory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => (isAllowedType(file.originalname, file.mimetype) ? cb(null, true) : cb(new Error('File type not allowed'))),
});

/**
 * One optional multipart `file` field, kept in memory so the route can hand it to saveUpload (which sniffs it) and
 * keep the storage key to itself. Fields sent beside it land in req.body as strings.
 */
export function singleFile(field = 'file') {
  const handler = memory.single(field);
  return (req: Request, res: Response, next: NextFunction) =>
    handler(req, res, (err: unknown) => {
      if (err) {
        res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
        return;
      }
      next();
    });
}

export const uploadedFile = (req: Request) =>
  req.file ? { buffer: req.file.buffer, originalName: req.file.originalname, mimeType: req.file.mimetype } : undefined;
