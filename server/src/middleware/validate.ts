import { Request, Response, NextFunction } from 'express';
import { ZodSchema, ZodError } from 'zod';
import { ApiError } from '../utils/ApiError';

type ValidateSource = 'body' | 'query' | 'params';

/** Read by the MCP API catalog, so api_endpoints can show the fields a route takes (AUT-285). */
export const VALIDATE_TAG = Symbol.for('atrium.validates');
export type ValidateTag = { source: ValidateSource; schema: ZodSchema };

export function validate(schema: ZodSchema, source: ValidateSource = 'body') {
  const fn = (req: Request, _res: Response, next: NextFunction): void => {
    const data = req[source];
    const result = schema.safeParse(data);

    if (result.success) {
      req[source] = result.data;
      next();
      return;
    }

    const error = result.error as ZodError;
    const message = error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    next(new ApiError(400, message));
  };
  Object.defineProperty(fn, VALIDATE_TAG, { value: { source, schema } satisfies ValidateTag });
  return fn;
}
