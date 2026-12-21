import { anonymise, locate } from './anonymise';

const CV = `ANNA MARIA KURIAN
Senior Frontend Engineer
anna.kurian@example.com | +91 98470 12345 | linkedin.com/in/annak | https://annak.dev
![photo](https://cdn.example.com/anna.jpg)

Summary
Anna is a frontend engineer. She has led two teams and her work shipped to 3M users.

Date of birth: 12 March 1994
Age: 32
Gender: Female
Marital status: Married, 2 children
Nationality: Indian
Religion: Christian
Address: 12 Rose Villa, MG Road, Kochi 682016
Father's name: Thomas Kurian

Experience
Acme Retail (2018 - 2021): 5 yrs React, TypeScript and Redux; built a single-page checkout used by 3 million shoppers.
Born in 1994, Ms. Kurian is a married mother of two.
Mrs Kurian holds an MS in Computer Science.

Skills
React, TypeScript, Node.js, GraphQL, AWS`;

describe('candidate details are taken out before the AI sees anything (AUT-115)', () => {
  const out = anonymise(CV, { name: 'Anna Maria Kurian', email: 'anna.kurian@example.com', phone: '+91 98470 12345' }, { header: true });

  it.each([
    ['name', /anna|maria|kurian|thomas/i],
    ['email', /@/],
    ['phone', /98470|12345/],
    ['links and photos', /linkedin|annak\.dev|\.jpg|https?:/i],
    ['date of birth and age', /1994|12 march|age:|\b32\b/i],
    ['gender', /\bfemale\b|\bshe\b|\bher\b/i],
    ['titles', /\bMrs?\b|\bMs\b/],
    ['marital status and family', /married|children|mother of/i],
    ['nationality and religion', /indian|christian/i],
    ['address', /rose villa|mg road|682016|kochi/i],
  ])('removes the %s', (_what, re) => {
    expect(out.text).not.toMatch(re);
  });

  it('keeps what the candidate can do, word for word', () => {
    expect(out.text).toContain('5 yrs React, TypeScript and Redux; built a single-page checkout used by 3 million shoppers.');
    expect(out.text).toContain('(2018 - 2021)');
    expect(out.text).toContain('React, TypeScript, Node.js, GraphQL, AWS');
    expect(out.text).toContain('MS in Computer Science');
    expect(out.text).toContain('They have led two teams and their work shipped to 3M users.');
  });

  it('counts what was removed, by kind', () => {
    for (const kind of ['name', 'age', 'gender', 'marital', 'origin', 'address'] as const) expect(out.removed[kind]).toBeGreaterThan(0);
    // The header with the email, phone, links and photo went whole.
    const header = anonymise('Ann Lee\nann@x.test\n\nSkills\nReact', { name: 'Ann Lee' }, { header: true });
    expect(header).toEqual({ text: 'Skills\nReact', removed: { name: 1 } });
    expect(anonymise('Skills\nReach me at ann@x.test or +44 7700 900123', {}).removed).toEqual({ contact: 2 });
  });

  it('notes are not treated as a CV header', () => {
    const notes = anonymise('Strong on React. He explained hooks well.\nWeak on testing.', { name: 'Ben Ode' });
    expect(notes.text).toBe('Strong on React. They explained hooks well.\nWeak on testing.');
  });
});

describe('locate', () => {
  const text = 'Experience\nAcme (2018 - 2021): 5 yrs React,\nTypeScript and Redux.\nSkills\nGraphQL';
  it('finds a quote across lines and says which lines', () => {
    expect(locate(text, '5 yrs React, TypeScript')).toEqual({ from: 2, to: 3 });
    expect(locate(text, 'graphql')).toEqual({ from: 5, to: 5 });
  });
  it('does not find words that are not there', () => {
    expect(locate(text, '10 yrs of Angular')).toBeNull();
    expect(locate(text, 'ab')).toBeNull();
  });
});
