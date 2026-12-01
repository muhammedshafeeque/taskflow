import { applyEdits, headingsOf, isHtmlContent, outlineOf } from './contentEdits';
import { toHtml } from './mcp.tools';

const HTML = '<h1>Spec</h1><p>Intro &amp; scope.</p><h2>Goals</h2><p>Fast login.</p><h3>Stretch</h3><p>SSO.</p><h2>Risks</h2><p>None yet.</p>';
const MD = '# Spec\n\nIntro.\n\n## Goals\n\nFast login.\n\n```\n## not a heading\n```\n\n## Risks\n\nNone yet.';
const html = (plan: Parameters<typeof applyEdits>[1]) => applyEdits(HTML, plan, toHtml, { alwaysHtml: true }).content;
const md = (plan: Parameters<typeof applyEdits>[1]) => applyEdits(MD, plan, toHtml).content;

describe('partial content edits for MCP', () => {
  it('tells HTML from Markdown and lists headings with their sections', () => {
    expect(isHtmlContent(HTML)).toBe(true);
    expect(isHtmlContent(MD)).toBe(false);
    expect(outlineOf(HTML)).toEqual([
      { level: 1, heading: 'Spec' },
      { level: 2, heading: 'Goals' },
      { level: 3, heading: 'Stretch' },
      { level: 2, heading: 'Risks' },
    ]);
    // Code fences are not headings.
    expect(outlineOf(MD).map((h) => h.heading)).toEqual(['Spec', 'Goals', 'Risks']);
    const goals = headingsOf(HTML)[1];
    expect(HTML.slice(goals.end, goals.sectionEnd)).toBe('<p>Fast login.</p><h3>Stretch</h3><p>SSO.</p>');
  });

  it('finds and replaces exact text once, every time, or refuses', () => {
    expect(html({ edits: [{ find: 'Fast login.', replace: 'Login under 1s.' }] })).toContain('<p>Login under 1s.</p>');
    // Plain text with & matches the stored entity, and plain replacements are escaped.
    expect(html({ edits: [{ find: 'Intro & scope.', replace: 'A < B' }] })).toContain('<p>A &lt; B</p>');
    expect(() => html({ edits: [{ find: 'missing', replace: 'x' }] })).toThrow(/could not find/);
    expect(() => html({ edits: [{ find: '<p>', replace: '<p class="x">' }] })).toThrow(/occurs 4 times/);
    expect(html({ edits: [{ find: '<p>', replace: '<p class="x">', all: true }] }).match(/class="x"/g)).toHaveLength(4);
  });

  it('edits a section by heading, including its sub-sections', () => {
    expect(html({ sections: [{ heading: 'goals', action: 'replace', content: '- one\n- two' }] })).toBe(
      '<h1>Spec</h1><p>Intro &amp; scope.</p><h2>Goals</h2><ul><li><p>one</p></li><li><p>two</p></li></ul><h2>Risks</h2><p>None yet.</p>'
    );
    expect(html({ sections: [{ heading: 'Goals', action: 'append', content: 'More.' }] })).toContain('<p>SSO.</p><p>More.</p><h2>Risks</h2>');
    expect(html({ sections: [{ heading: 'Goals', action: 'prepend', content: 'First.' }] })).toContain('<h2>Goals</h2><p>First.</p><p>Fast login.</p>');
    expect(html({ sections: [{ heading: 'Risks', action: 'insert_before', content: '## Plan\n\nShip it.' }] })).toContain('<h2>Plan</h2><p>Ship it.</p><h2>Risks</h2>');
    expect(html({ sections: [{ heading: 'Goals', action: 'delete' }] })).toBe('<h1>Spec</h1><p>Intro &amp; scope.</p><h2>Risks</h2><p>None yet.</p>');
    expect(html({ sections: [{ heading: 'Risks', action: 'rename', content: 'Risks & issues' }] })).toContain('<h2>Risks &amp; issues</h2><p>None yet.</p>');
    expect(() => html({ sections: [{ heading: 'Nope', action: 'delete' }] })).toThrow(/Headings: Spec \| Goals \| Stretch \| Risks/);
  });

  it('works on Markdown descriptions too', () => {
    expect(md({ sections: [{ heading: 'Goals', action: 'replace', content: 'Login under 1s.' }] })).toBe(
      '# Spec\n\nIntro.\n\n## Goals\n\nLogin under 1s.\n\n## Risks\n\nNone yet.'
    );
    expect(md({ append: '## Notes\n\nDone.' })).toMatch(/None yet\.\n\n## Notes\n\nDone\.$/);
    expect(md({ prepend: 'Status: draft' })).toMatch(/^Status: draft\n\n# Spec/);
    expect(applyEdits('', { append: 'Hello' }, toHtml).content).toBe('Hello');
    expect(applyEdits('', { append: 'Hello' }, toHtml, { alwaysHtml: true }).content).toBe('<p>Hello</p>');
  });

  it('is all or nothing and needs something to do', () => {
    expect(() => html({ edits: [{ find: 'Fast login.', replace: 'x' }, { find: 'missing', replace: 'y' }] })).toThrow(/Edit 2/);
    expect(() => html({})).toThrow(/Nothing to change/);
  });
});
