/** AUT-356: MCP calls keep 500 kB, the doc page tools take a whole page, and an oversize call says what fits. */
import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../middleware/errorHandler';
import { mcpJson, MCP_TOO_LARGE_MESSAGE } from './mcpBodyLimit';

const app = express();
app.use('/api/mcp', mcpJson);
app.post('/api/mcp', (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
app.use(errorHandler);

const call = (name: string, content: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { pageId: 'p', content } } });
const big = 'é'.repeat(900_000); // about 1.8 MB once sent: over 500 kB, a long but valid page

it('takes a page well over 500 kB through the doc page tools', async () => {
  for (const tool of ['docs_update_page', 'docs_create_page', 'docs_edit_page']) {
    const res = await request(app).post('/api/mcp').send(call(tool, big));
    expect([tool, res.status]).toEqual([tool, 200]);
  }
});

it('keeps 500 kB for every other call, with a message that says what fits', async () => {
  const res = await request(app).post('/api/mcp').send(call('create_issue', big));
  expect(res.status).toBe(413);
  expect(res.body.message).toBe(MCP_TOO_LARGE_MESSAGE);
  // A batch is only let through when every call in it is a page tool.
  const batch = await request(app).post('/api/mcp').send([call('docs_update_page', big), call('create_issue', 'x')]);
  expect(batch.status).toBe(413);
});

it('small calls are untouched', async () => {
  expect((await request(app).post('/api/mcp').send(call('create_issue', 'hello'))).status).toBe(200);
});
