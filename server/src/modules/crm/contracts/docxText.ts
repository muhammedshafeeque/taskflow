/**
 * Plain text from a Word (.docx) file, for the contract review (AUT-144). A .docx is a zip; this reads its central
 * directory, inflates word/document.xml and keeps the paragraphs' text. No other part of the file is read, nothing
 * is written to disk, and a file that is not a well-formed .docx gives a readable error.
 */
import zlib from 'zlib';
import { ApiError } from '../../../utils/ApiError';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_XML = 20 * 1024 * 1024;

function entry(buf: Buffer, name: string): Buffer | null {
  // The end-of-central-directory record is in the last 64 KB plus 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== CENTRAL) return null;
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (entryName === name) {
      if (size > MAX_XML || localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== LOCAL) return null;
      const start = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
      const data = buf.subarray(start, start + compressed);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_XML });
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()] ?? _m
  );

/** The document's text, one paragraph per line. */
export function docxText(buf: Buffer): string {
  let xml: Buffer | null = null;
  try {
    xml = entry(buf, 'word/document.xml');
  } catch {
    xml = null;
  }
  if (!xml) throw new ApiError(422, 'This Word file could not be read. Save it again as .docx, or upload a PDF');
  const body = xml.toString('utf8');
  const runs = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g;
  return body
    .split(/<\/w:p>/)
    .map((p) => {
      let line = '';
      for (const m of p.matchAll(runs)) line += m[1] !== undefined ? decode(m[1]) : m[0] === '<w:tab/>' ? '\t' : '\n';
      return line.trim();
    })
    .filter(Boolean)
    .join('\n');
}
