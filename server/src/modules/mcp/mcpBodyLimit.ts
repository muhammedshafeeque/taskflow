/**
 * Body size for /api/mcp (AUT-356). A call is held to 500 kB, as before, unless every call in it is one of the doc
 * page tools: those carry a whole page, and Docs takes 2 million characters (docPages.service MAX_CONTENT), up to
 * 3 bytes each once sent plus JSON escaping, so they get the same 8 MB as saving a page in the app.
 */
import express, { type NextFunction, type Request, type Response } from 'express';

export const MCP_LIMIT_BYTES = 500 * 1024;
export const MCP_PAGE_TOOLS = new Set(['docs_create_page', 'docs_update_page', 'docs_edit_page']);
export const MCP_TOO_LARGE_MESSAGE = 'The request is too large. MCP calls take up to 500 kB; docs_create_page, docs_update_page and docs_edit_page take a page of up to 2 million characters.';

const parse = express.json({
  limit: '8mb',
  verify: (req, _res, buf) => {
    (req as unknown as { mcpBytes?: number }).mcpBytes = buf.length;
  },
});

function onlyPageTools(body: unknown): boolean {
  const calls = Array.isArray(body) ? body : [body];
  return calls.length > 0 && calls.every((c) => {
    const call = c as { method?: unknown; params?: { name?: unknown } } | null;
    return call?.method === 'tools/call' && typeof call.params?.name === 'string' && MCP_PAGE_TOOLS.has(call.params.name);
  });
}

export function mcpJson(req: Request, res: Response, next: NextFunction): void {
  parse(req, res, (err?: unknown) => {
    if (err) return next(err);
    const bytes = (req as unknown as { mcpBytes?: number }).mcpBytes ?? 0;
    if (bytes > MCP_LIMIT_BYTES && !onlyPageTools(req.body)) {
      return next(Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413 }));
    }
    next();
  });
}
