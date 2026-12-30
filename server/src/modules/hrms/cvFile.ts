/**
 * A candidate's CV as a file (AUT-287): PDF or Word (.docx), from the careers page or attached by a recruiter. The
 * file stays private to recruitment (its storage key is never sent to a client), and its text goes into the
 * candidate's `cvText` so the recruiting copilot (AUT-115) can compare it with the job without anyone pasting it.
 */
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { ApiError } from '../../utils/ApiError';
import { sniffMime } from '../uploads/fileValidation';

/** A CV is a few pages; 10 MB is generous and keeps the public careers form from taking huge files. */
export const CV_MAX_BYTES = 10 * 1024 * 1024;
/** Same cap as text a recruiter pastes (people.service). */
export const CV_TEXT_MAX = 60_000;
/** Text is read from the first pages only; a CV is never longer, and it bounds the work on a hostile file. */
const CV_MAX_PAGES = 20;

const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const CV_TYPES_MESSAGE = 'Upload the CV as a PDF or Word (.docx) file';

export type CvKind = 'pdf' | 'docx';
export type CvUpload = { buffer: Buffer; originalName: string; mimeType: string };

/**
 * What the file really is, from its bytes and name. Browsers send odd types for Word files (or none), so the type
 * is decided here and the upload is stored with the matching one. Old .doc files are refused with a clear message.
 */
export function cvKind(file: CvUpload): CvKind {
  const ext = path.extname(file.originalName || '').toLowerCase();
  const sniffed = sniffMime(file.buffer.subarray(0, 64));
  if (ext === '.pdf' && sniffed === PDF_MIME) return 'pdf';
  if (ext === '.docx' && sniffed === 'application/zip') return 'docx';
  if (ext === '.doc') throw new ApiError(400, 'Old Word (.doc) files can’t be read. Save the CV as PDF or .docx and upload it again.');
  if (ext === '.pdf' || ext === '.docx') throw new ApiError(400, 'This file doesn’t look like a real PDF or Word file');
  throw new ApiError(400, CV_TYPES_MESSAGE);
}

export const cvMimeType = (kind: CvKind) => (kind === 'pdf' ? PDF_MIME : DOCX_MIME);

/** Plain text: one line per line of the CV, no runs of blank lines or trailing spaces, capped. */
export function tidyCvText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, CV_TEXT_MAX);
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    if (e[0] !== '#') return XML_ENTITIES[e.toLowerCase()] ?? '';
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

/** The text of a Word document's XML part: paragraphs and breaks become new lines, tabs stay tabs. */
export function wordXmlToText(xml: string): string {
  return decodeXml(
    xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<w:delText\b[^>]*>[\s\S]*?<\/w:delText>/g, '')
      .replace(/<[^>]+>/g, '')
  );
}

async function docxText(buffer: Buffer): Promise<string> {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const body = zip.file('word/document.xml');
  if (!body) throw new Error('Not a Word document');
  // Headers often hold the name and contact line; footnotes rarely matter. Body first.
  const parts = [body, ...zip.file(/^word\/header\d*\.xml$/)];
  const texts: string[] = [];
  let size = 0;
  for (const part of parts) {
    const xml = await part.async('string');
    size += xml.length;
    if (size > 20 * CV_TEXT_MAX) break; // a zip bomb of XML; what was read is enough
    texts.push(wordXmlToText(xml));
  }
  return texts.join('\n');
}

async function pdfText(buffer: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 });
  try {
    const result = await parser.getText({ first: CV_MAX_PAGES, pageJoiner: '' });
    return result.text;
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

/**
 * The CV's text, or '' when none can be read (a scanned PDF, a damaged or locked file). A file that can't be read
 * is still kept; the recruiter can paste the text.
 */
export async function extractCvText(buffer: Buffer, kind: CvKind): Promise<string> {
  try {
    return tidyCvText(kind === 'pdf' ? await pdfText(buffer) : await docxText(buffer));
  } catch {
    return '';
  }
}

const memory = multer({ storage: multer.memoryStorage(), limits: { fileSize: CV_MAX_BYTES, files: 1 } });

/**
 * One optional multipart `cv` file, kept in memory. JSON requests pass straight through, so the careers form still
 * works without a file. The type is checked from the bytes afterwards (cvKind).
 */
export function cvFileField(field = 'cv') {
  const handler = memory.single(field);
  return (req: Request, res: Response, next: NextFunction) =>
    handler(req, res, (err: unknown) => {
      if (!err) return next();
      const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
      res.status(tooBig ? 413 : 400).json({ success: false, message: tooBig ? 'The CV file is too large. The limit is 10 MB.' : err instanceof Error ? err.message : 'Upload failed' });
    });
}

export const uploadedCv = (req: Request): CvUpload | undefined =>
  req.file ? { buffer: req.file.buffer, originalName: req.file.originalname, mimeType: req.file.mimetype } : undefined;
