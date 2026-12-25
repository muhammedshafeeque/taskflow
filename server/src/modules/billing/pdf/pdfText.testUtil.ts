/** Test helper (AUT-155): reads back the text SimplePdf drew, page by page. */
import zlib from 'zlib';

/** The text drawn in a PDF made by SimplePdf, page by page. */
export function pdfText(buf: Buffer): string[] {
  const s = buf.toString('latin1');
  const pages: string[] = [];
  const re = /<< \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const body = zlib.inflateSync(buf.subarray(start, start + Number(m[1]))).toString('latin1');
    const texts = [...body.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((t) => t[1].replace(/\\(.)/g, '$1'));
    if (texts.length || body.includes(' re f')) pages.push(texts.join('\n'));
  }
  return pages;
}

