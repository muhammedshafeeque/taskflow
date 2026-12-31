import { MCP_TOO_LARGE_MESSAGE } from '../modules/mcp/mcpBodyLimit';
import { UPLOAD_LIMITS, tooLargeMessage } from '../config/uploadLimits';
import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { ApiError } from '../utils/ApiError';
import { monitorError } from '../shared/monitorClient';

type FieldError = mongoose.Error.ValidatorError | mongoose.Error.CastError;

/** What is wrong with one field, without repeating the value that was sent. */
function fieldProblem(err: FieldError): string {
  if (err instanceof mongoose.Error.CastError) {
    return err.kind === 'ObjectId' ? 'is not a valid id' : `must be a valid ${String(err.kind).toLowerCase()}`;
  }
  if (err.kind === 'required') return 'is required';
  if (err.kind === 'enum') {
    const allowed = (err.properties as { enumValues?: unknown[] } | undefined)?.enumValues;
    return allowed?.length ? `must be one of ${allowed.join(', ')}` : 'is not an allowed value';
  }
  return err.message;
}

/** Input that Mongoose (or its id parser) refused: the caller's mistake, not a crash. Returns null for any other error. */
function invalidInput(err: unknown): { status: number; message: string } | null {
  if (err instanceof mongoose.Error.ValidationError) {
    const problems = Object.entries(err.errors)
      // A subdocument is listed as a whole as well as field by field; the fields say more.
      .filter(([, e]) => !((e as unknown) instanceof mongoose.Error.ValidationError))
      .map(([path, e]) => `${path}: ${fieldProblem(e)}`);
    return { status: 400, message: problems.join('; ') || err.message };
  }
  if (err instanceof mongoose.Error.CastError) {
    // No record can have a malformed id, so looking one up is the same as not finding it.
    if (err.path === '_id') return { status: 404, message: 'Not found: the id is not valid' };
    return { status: 400, message: `${err.path}: ${fieldProblem(err)}` };
  }
  // new Types.ObjectId('undefined'): the same malformed id, refused before it reaches a query.
  if (err instanceof Error && err.name === 'BSONError' && err.message.startsWith('input must be a 24 character hex string')) {
    return { status: 400, message: 'The id is not valid' };
  }
  return null;
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof ApiError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      ...(err.details !== undefined ? { data: err.details } : {}),
    });
    return;
  }

  // A file over the direct upload limit, refused by the upload parser (AUT-254): say the real limit.
  if ((err as { code?: unknown } | null)?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ success: false, message: tooLargeMessage(UPLOAD_LIMITS.directMaxBytes) });
    return;
  }

  // The JSON body parser refused the request before any route ran (AUT-229).
  const bodyType = (err as { type?: unknown } | null)?.type;
  if (bodyType === 'entity.too.large') {
    // Docs gives its own message for a page over its limit, whichever check stops it first (AUT-236).
    if (/^\/api\/docs\/pages(\/[^/?]*)?(\?|$)/.test(req.originalUrl ?? '')) {
      res.status(413).json({ success: false, message: 'Page is too large' });
      return;
    }
    if (/^\/api\/mcp(\/|\?|$)/.test(req.originalUrl ?? '')) {
      res.status(413).json({ success: false, message: MCP_TOO_LARGE_MESSAGE });
      return;
    }
    res.status(413).json({ success: false, message: 'The request is too large. Send a smaller file, or split it into several.' });
    return;
  }
  if (bodyType === 'entity.parse.failed') {
    res.status(400).json({ success: false, message: 'The request body is not valid JSON' });
    return;
  }

  const invalid = invalidInput(err);
  if (invalid) {
    // Kept in the log (not in error monitoring) in case our own code supplied the bad value.
    console.warn(`[errorHandler] ${req.method} ${req.path} ${invalid.status}: ${invalid.message}`);
    res.status(invalid.status).json({ success: false, message: invalid.message });
    return;
  }

  if (err instanceof Error) {
    monitorError(err);
    console.error('[errorHandler]', err);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
    return;
  }

  res.status(500).json({
    success: false,
    message: 'Internal server error',
  });
}
