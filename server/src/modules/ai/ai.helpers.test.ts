import { plain, tokens } from './ai.service';
import { extractJson } from '../../services/ai.service';

describe('ai helpers', () => {
  it('strips HTML to compact text', () => {
    expect(plain('<p>Hello&nbsp;<b>world</b></p><p>Line 2</p>')).toBe('Hello world\nLine 2');
  });

  it('tokenizes without stop words or short words', () => {
    expect([...tokens('Fix the login page crash on Safari')]).toEqual(['login', 'page', 'crash', 'safari']);
  });

  it('keeps words of every script whole (AUT-282)', () => {
    expect([...tokens('പേയ്‌മെന്റ് പരാജയപ്പെട്ടു')]).toEqual(['പേയ്മെന്റ്', 'പരാജയപ്പെട്ടു']);
    expect([...tokens('فشل الدفع عند الشراء')]).toEqual(['فشل', 'الدفع', 'عند', 'الشراء']);
    expect([...tokens('Zahlung schlägt fehl')]).toEqual(['zahlung', 'schlägt', 'fehl']);
    // The same word with and without the joiner, and accents written two ways, are one word.
    expect([...tokens('പേയ്‌മെന്റ്')]).toEqual([...tokens('പേയ്മെന്റ്')]);
    expect([...tokens('Cafe\u0301 menu')]).toEqual(['café', 'menu']);
  });

  it('extracts JSON from fenced or chatty replies', () => {
    expect(extractJson<{ a: number }>('Sure!\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(extractJson<{ b: string }>('Here: {"b": "x"} done')).toEqual({ b: 'x' });
    expect(() => extractJson('no json here')).toThrow();
  });
});
