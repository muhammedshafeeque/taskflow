/** Test helper (AUT-155, AUT-310): reads back the text SimplePdf drew, page by page. */
import zlib from 'zlib';

/** Glyph number to text, for each embedded font, from its ToUnicode map; keyed by the font's object number. */
function unicodeMaps(s: string): Map<string, Map<string, string>> {
  const maps = new Map<string, Map<string, string>>();
  for (const m of s.matchAll(/(\d+) 0 obj\n<< \/Type \/Font \/Subtype \/Type0 [^\n]*?\/ToUnicode (\d+) 0 R >>/g)) {
    const cmapObj = new RegExp(`(?:^|\\n)${m[2]} 0 obj\\n<< /Type /ToUnicode /Length \\d+ >>\\nstream\\n([\\s\\S]*?)\\nendstream`).exec(s);
    const map = new Map<string, string>();
    for (const e of (cmapObj?.[1] ?? '').matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
      map.set(e[1], Buffer.from(e[2], 'hex').swap16().toString('utf16le'));
    }
    maps.set(m[1], map);
  }
  return maps;
}

/** The text drawn in a PDF made by SimplePdf, page by page: one line for each text call. */
export function pdfText(buf: Buffer): string[] {
  const s = buf.toString('latin1');
  const maps = unicodeMaps(s);
  // Font names in the page resources (/U1 12 0 R) to their object numbers.
  const names = new Map<string, string>();
  for (const m of s.matchAll(/\/(U\d+) (\d+) 0 R/g)) names.set(m[1], m[2]);
  const pages: string[] = [];
  const re = /<< \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const body = zlib.inflateSync(buf.subarray(start, start + Number(m[1]))).toString('latin1');
    const texts: string[] = [];
    for (const block of body.matchAll(/(?:\/Span << \/ActualText <FEFF([0-9A-F]*)> >> BDC )?BT ([\s\S]*?) ET/g)) {
      if (block[1] !== undefined) {
        texts.push(Buffer.from(block[1], 'hex').swap16().toString('utf16le'));
        continue;
      }
      let font = '';
      let text = '';
      for (const t of block[2].matchAll(/\/(\w+) [\d.]+ Tf|<([0-9A-F]+)>|\(((?:\\.|[^\\)])*)\) Tj/g)) {
        if (t[1]) font = t[1];
        else if (t[2]) {
          const map = maps.get(names.get(font) ?? '');
          for (let i = 0; i < t[2].length; i += 4) text += map?.get(t[2].slice(i, i + 4)) ?? '';
        } else if (t[3] !== undefined) text += t[3].replace(/\\(.)/g, '$1');
      }
      texts.push(text);
    }
    if (texts.length || body.includes(' re f')) pages.push(texts.join('\n'));
  }
  return pages;
}
