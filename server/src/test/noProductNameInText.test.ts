import fs from 'fs';
import path from 'path';

/**
 * AUT-247: the product's name comes from PRODUCT_NAME (config/brand.ts), so no text people read may spell it out.
 * Comments, identifiers (AtriumApi, callAtrium) and header names (X-Atrium-…) are not text people read.
 */
const ROOT = path.join(__dirname, '..');
const ALLOWED = new Set([path.join('config', 'brand.ts')]);
// The mobile app's user agent names the app; matching it is not showing a name.
const ALLOWED_LINES = [/okhttp\|Dart\|Expo/];

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** The code without comments (good enough for this check: strings holding // or /* are rare and not names). */
const withoutComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

describe('product name (AUT-247)', () => {
  it('is never written out in text people read', () => {
    const found: string[] = [];
    for (const f of files(ROOT)) {
      const rel = path.relative(ROOT, f);
      if (ALLOWED.has(rel)) continue;
      withoutComments(fs.readFileSync(f, 'utf8'))
        .split('\n')
        .forEach((line, i) => {
          if (/(?<![A-Za-z0-9_$-])Atrium(?![A-Za-z0-9_-])/.test(line) && !ALLOWED_LINES.some((r) => r.test(line))) found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
    }
    expect(found).toEqual([]);
  });
});
