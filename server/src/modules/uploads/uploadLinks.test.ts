/**
 * Stored files are served only through signed, short-lived links handed out in API responses (AUT-82).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express, { Router } from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createLocalStorageDriver } from '../../services/storage/localStorage.driver';
import { setStorageForTests } from '../../services/storage';
import { errorHandler } from '../../middleware/errorHandler';
import { uploadsRoutes } from './uploads.routes';
import { uploadLinksMiddleware } from './uploadLinks.middleware';
import { saveUpload } from './files.service';
import {
  findUnsignedUploadLink,
  signUploadLinks,
  signUploadLinksInText,
  stripUploadLinksInText,
  uploadLinkExpiry,
  UPLOAD_LINK_TTL_MS,
  verifyUploadSignature,
} from './uploadLinks';

// Smallest valid PNG and PDF headers: enough for the magic-byte check.
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c50000000049454e44ae426082', 'hex');
const PDF = Buffer.from('%PDF-1.4\n%âã\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

let dir: string;
let server: Server;
let base = '';
let note = '';
let png = '';
let pdf = '';

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-links-'));
  setStorageForTests(createLocalStorageDriver(dir));
  png = (await saveUpload({ buffer: PNG, originalName: 'scan.png', mimeType: 'image/png' })).url;
  pdf = (await saveUpload({ buffer: PDF, originalName: 'contract.pdf', mimeType: 'application/pdf' })).url;

  // A record endpoint: whatever it returns is what its caller may see.
  const notes = Router();
  notes.get('/', (_req, res) => {
    res.json({ success: true, data: { text: note } });
  });
  notes.post('/', (req, res) => {
    note = String((req.body as { text?: string }).text ?? '');
    res.json({ success: true, data: { text: note } });
  });

  const app = express();
  app.use(express.json());
  app.use('/api', uploadLinksMiddleware);
  app.use('/api/uploads', uploadsRoutes);
  app.use('/api/notes', notes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  setStorageForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => fetch(`${base}${url.replace(/&amp;/g, '&')}`, { headers });
const post = (body: unknown) =>
  fetch(`${base}/api/notes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const linksIn = (text: string) => [...text.matchAll(/\/api\/uploads\/[^\s"')]+/g)].map((m) => m[0]);

describe('file links (AUT-82)', () => {
  it('a bare file URL is refused, images included and with any bearer token', async () => {
    expect((await get(png)).status).toBe(403);
    expect((await get(pdf)).status).toBe(403);
    expect((await get(pdf, { Authorization: 'Bearer anything' })).status).toBe(403);
  });

  it('the record that mentions a file hands out a link that opens it', async () => {
    note = `Scan: ![scan](${png}) and [contract](${pdf})`;
    const res = await get('/api/notes');
    const text = ((await res.json()) as { data: { text: string } }).data.text;
    const [imgLink, pdfLink] = linksIn(text);
    expect(imgLink).toMatch(/^\/api\/uploads\/[^?]+\.png\?e=\d+&s=[\w-]+$/);
    const img = await get(imgLink);
    expect(img.status).toBe(200);
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await get(pdfLink)).status).toBe(200);
    // Seeking in a video uses ranges; they work on signed links too.
    expect((await get(pdfLink, { Range: 'bytes=0-3' })).status).toBe(206);
  });

  it('a link does not open another file, and tampered or expired links fail', async () => {
    const signedPng = signUploadLinksInText(png);
    const sig = /s=([\w-]+)/.exec(signedPng)![1];
    const exp = /e=(\d+)/.exec(signedPng)![1];
    expect((await get(`${pdf}?e=${exp}&s=${sig}`)).status).toBe(403);
    expect((await get(`${png}?e=${Number(exp) + 3600}&s=${sig}`)).status).toBe(403);
    const old = signUploadLinksInText(png, Date.now() - UPLOAD_LINK_TTL_MS - 2 * 3_600_000);
    expect((await get(old)).status).toBe(403);
  });

  it('saving content stores plain paths, and needs links this app signed', async () => {
    const signed = signUploadLinksInText(`see ![x](${png})`);
    const saved = await post({ text: signed });
    expect(saved.status).toBe(200);
    expect(note).toBe(`see ![x](${png})`);
    // The response is signed again, so the editor keeps showing the image.
    expect(((await saved.json()) as { data: { text: string } }).data.text).toMatch(/\.png\?e=\d+&s=/);

    // A genuine link that expired recently is fine (a tab left open); one from weeks ago is not.
    const lastWeekend = signUploadLinksInText(png, Date.now() - 3 * 24 * 3_600_000);
    expect((await post({ text: lastWeekend })).status).toBe(200);
    const longAgo = signUploadLinksInText(png, Date.now() - 30 * 24 * 3_600_000);
    expect((await post({ text: longAgo })).status).toBe(400);

    // A bare or forged path would get signed in the echo: refused.
    const bare = await post({ text: `look ${pdf}` });
    expect(bare.status).toBe(400);
    expect(((await bare.json()) as { message: string }).message).toMatch(/did not come from this app/);
    expect((await post({ text: `${pdf}?e=9999999999&s=forged` })).status).toBe(400);
  });
});

describe('link helpers', () => {
  const key = '1733500000000-abcdef0123456789.png';

  it('signs paths inside HTML, markdown and absolute URLs, and re-signs old signatures', () => {
    const now = Date.UTC(2026, 11, 7, 10, 30);
    const html = `<img src="/api/uploads/${key}"> ![a](/api/uploads/${key}) https://app.example.com/api/uploads/${key}?e=1&s=old`;
    const out = signUploadLinksInText(html, now);
    const exp = uploadLinkExpiry(now);
    expect(out.match(new RegExp(`\\?e=${exp}&s=`, 'g'))).toHaveLength(3);
    expect(out).toContain(')');
    expect(out).not.toContain('s=old');
    expect(stripUploadLinksInText(out)).toBe(html.replace('?e=1&s=old', ''));
  });

  it('expiry is rounded up to the hour and at least the TTL away', () => {
    const now = Date.UTC(2026, 11, 7, 10, 30);
    const exp = uploadLinkExpiry(now) * 1000;
    expect(exp - now).toBeGreaterThanOrEqual(UPLOAD_LINK_TTL_MS);
    expect(exp - now).toBeLessThan(UPLOAD_LINK_TTL_MS + 3_600_000);
    expect(exp % 3_600_000).toBe(0);
    expect(uploadLinkExpiry(now + 60_000)).toBe(uploadLinkExpiry(now));
  });

  it('reads &amp; between the parameters (HTML that was re-serialised)', () => {
    const signed = signUploadLinksInText(`/api/uploads/${key}`).replace('&', '&amp;');
    expect(findUnsignedUploadLink({ html: `<a href="${signed}">x</a>` })).toBeNull();
    const [, e, s] = /e=(\d+)&amp;s=([\w-]+)/.exec(signed)!;
    expect(verifyUploadSignature(key, e, s)).toBe(true);
  });

  it('walks nested objects and arrays, leaving dates and the session endpoints alone', () => {
    const when = new Date();
    const value = { a: [{ url: `/api/uploads/${key}` }], when, other: '/api/uploads/session' };
    const out = signUploadLinks(value);
    expect(out.a[0].url).toMatch(/\?e=\d+&s=/);
    expect(out.when).toBe(when);
    expect(out.other).toBe('/api/uploads/session');
    expect(findUnsignedUploadLink({ deep: [[{ x: `text /api/uploads/${key} more` }]] })).toBe(`/api/uploads/${key}`);
    expect(findUnsignedUploadLink(out)).toBeNull();
  });
});
