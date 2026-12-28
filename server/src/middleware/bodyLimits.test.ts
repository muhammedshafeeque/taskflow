import request from 'supertest';
import app from '../app';

// The module kill-switch reads platform settings from the database; these requests only need it to say yes.
jest.mock('../modules/core/core.service', () => ({
  ...jest.requireActual('../modules/core/core.service'),
  isPlatformModuleEnabled: jest.fn().mockResolvedValue(true),
}));

/** A punch file of roughly `bytes` bytes, the shape a device export has. */
function punchCsv(bytes: number): string {
  const lines = ['employee_code,timestamp'];
  let size = lines[0].length;
  for (let i = 0; size < bytes; i += 1) {
    const line = `E${String(i % 900).padStart(3, '0')},2026-11-${String((i % 28) + 1).padStart(2, '0')} 09:${String(i % 60).padStart(2, '0')}`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join('\n');
}

describe('JSON body limits (AUT-229)', () => {
  it('lets a punch file over 100 kB through to the import route', async () => {
    const csv = punchCsv(150_000);
    expect(Buffer.byteLength(JSON.stringify({ csv }))).toBeGreaterThan(100_000);
    // Without a token the route answers 401: the body was read, not refused for its size.
    for (const path of ['/api/hrms/punches/import/preview', '/api/hrms/punches/import']) {
      const res = await request(app).post(path).send({ csv, dateOrder: 'dmy' });
      expect(res.status).toBe(401);
    }
  });

  it('lets an employee file over 100 kB through to the employee import', async () => {
    const res = await request(app).post('/api/hrms/employees/import/preview').send({ csv: punchCsv(150_000), dateOrder: 'dmy' });
    expect(res.status).toBe(401);
  });

  it('refuses a punch request over the import limit with a clear message', async () => {
    const res = await request(app).post('/api/hrms/punches/import/preview').send({ csv: punchCsv(4_300_000), dateOrder: 'dmy' });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ success: false, message: expect.stringMatching(/too large/) });
  });

  it('keeps the usual 100 kB limit on other routes, with the same message', async () => {
    const res = await request(app).post('/api/hrms/punches').send({ reason: 'x'.repeat(150_000) });
    expect(res.status).toBe(413);
    expect(res.body.message).toMatch(/too large/);
  });

  it('answers 400, not 500, to a body that is not JSON', async () => {
    const res = await request(app).post('/api/hrms/punches').set('Content-Type', 'application/json').send('{"reason":');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'The request body is not valid JSON' });
  });

  it('lets a doc page over 100 kB through to Docs, up to its 2 million characters (AUT-236)', async () => {
    // Malayalam letters take 3 bytes each: 1.9 million of them is about 5.7 MB.
    const content = `<p>${'മ'.repeat(1_900_000)}</p>`;
    expect(await request(app).post('/api/docs/pages').send({ spaceKey: 'DOC', title: 'Long', content }).then((r) => r.status)).toBe(401);
    expect(await request(app).patch('/api/docs/pages/abc').send({ content }).then((r) => r.status)).toBe(401);
  });

  it('answers a page over the Docs limit with the Docs message', async () => {
    const res = await request(app).patch('/api/docs/pages/abc').send({ content: 'മ'.repeat(3_000_000) });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ success: false, message: 'Page is too large' });
  });

  it('keeps 100 kB on other doc routes, such as comments', async () => {
    const res = await request(app).post('/api/docs/pages/abc/comments').send({ body: 'x'.repeat(150_000) });
    expect(res.status).toBe(413);
    expect(res.body.message).toMatch(/request is too large/);
  });
});
