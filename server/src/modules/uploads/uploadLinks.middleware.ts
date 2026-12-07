import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../../utils/ApiError';
import { hasInternalKey } from '../../middleware/internalAuth';
import { findUnsignedUploadLink, signUploadLinks, stripUploadLinks } from './uploadLinks';

/**
 * Signs file links in every JSON response and takes the signatures off incoming JSON bodies (AUT-82, see
 * uploadLinks.ts). A body naming a stored file must use a link this server handed out; the internal service
 * key (PA) and provider webhooks are trusted as they are.
 */
export function uploadLinksMiddleware(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as unknown;
  if (body && typeof body === 'object' && !Buffer.isBuffer(body) && !/^\/api\/webhooks\//.test(req.originalUrl)) {
    if (!hasInternalKey(req)) {
      const unsigned = findUnsignedUploadLink(body);
      if (unsigned) {
        next(new ApiError(400, 'This request contains a file link that did not come from this app. Upload the file again, or copy its link from the app.'));
        return;
      }
    }
    // MCP tool calls are forwarded to this API as the user, so they keep their signed links until that call saves them.
    if (!/^\/api\/mcp(\/|\?|$)/.test(req.originalUrl)) req.body = stripUploadLinks(body);
  }
  const json = res.json.bind(res);
  res.json = ((payload: unknown) => json(signUploadLinks(payload))) as Response['json'];
  next();
}
