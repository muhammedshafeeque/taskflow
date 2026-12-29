/** AUT-260: reading GeoNames postal code files, zipped or not. */
import { codeKeyOf, parseGeoNames, readGeoNamesUpload, unzip } from './postalCodes';
import { INDIA_SAMPLE, makeZip } from './postalCodes.testData';

describe('GeoNames postal code files', () => {
  it('reads the tab-separated rows and skips lines that are not rows', () => {
    const rows = parseGeoNames(`${INDIA_SAMPLE}\n\nnot a row\n`);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({ countryCode: 'IN', code: '679329', place: 'Nilambur', region: 'Kerala', district: 'Malappuram', subDistrict: 'Nilambur', lat: 11.2764, lng: 76.2258 });
  });

  it('reads a zip with its readme and keeps the licence notice', () => {
    const zip = makeZip([
      { name: 'IN.txt', text: INDIA_SAMPLE },
      { name: 'readme.txt', text: 'Postal codes\nThis work is licensed under a Creative Commons Attribution 3.0 License.\n', store: true },
    ]);
    expect(unzip(zip).map((f) => f.name)).toEqual(['IN.txt', 'readme.txt']);
    const file = readGeoNamesUpload(zip, 'IN.zip');
    expect(file.countries).toEqual(['IN']);
    expect(file.rows).toHaveLength(4);
    expect(file.licenceNotice).toMatch(/Creative Commons Attribution 3\.0/);
  });

  it('refuses a file that is not GeoNames data', () => {
    expect(() => readGeoNamesUpload(Buffer.from('a,b,c\n1,2,3'), 'list.txt')).toThrow(/GeoNames/);
    expect(() => readGeoNamesUpload(Buffer.from('PK\u0003\u0004 broken'), 'IN.zip')).toThrow();
  });

  it('compares codes without spaces or dashes', () => {
    expect(codeKeyOf(' sw1a 1aa ')).toBe('SW1A1AA');
    expect(codeKeyOf('12345-6789')).toBe('123456789');
  });
});
