import { downloadDocsPdf } from './docPdf';

/** What would be downloaded, captured instead of saving a file. */
const mockSaved: Array<{ name: string; pdf: string; pages: number }> = [];
jest.mock('jspdf', () => {
  const actual = jest.requireActual('jspdf');
  class CapturingPdf extends actual.jsPDF {
    constructor(...args: unknown[]) {
      super(...args);
      (this as unknown as { save: (n: string) => unknown }).save = (name: string) => {
        mockSaved.push({ name, pdf: this.output(), pages: this.getNumberOfPages() });
        return this;
      };
    }
  }
  return { ...actual, jsPDF: CapturingPdf };
});
const capture = () => {
  mockSaved.length = 0;
  return mockSaved;
};

const RICH = `
  <h1>Release plan</h1>
  <p>Ship <strong>v2</strong> with <em>care</em>, see <a href="https://example.com/spec">the spec</a> and <code>npm run build</code>.</p>
  <ul><li><p>First item</p><ul><li><p>Nested item</p></li></ul></li><li><p>Second item</p></li></ul>
  <ol start="3"><li><p>Third step</p></li></ol>
  <ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked><span></span></label><div><p>Done task</p></div></li></ul>
  <blockquote><p>Quoted words</p></blockquote>
  <pre><code>const x = 1;\nconsole.log(x);</code></pre>
  <table><tbody><tr><th><p>Name</p></th><th><p>Owner</p></th></tr><tr><td><p>API</p></td><td><p>Ana</p></td></tr></tbody></table>
  <hr>
  <img src="https://example.com/missing.png" alt="diagram">
  <p>Smart “quotes” – dashes… and emoji 🚀 removed</p>`;

describe('doc pages to PDF', () => {
  afterEach(() => jest.restoreAllMocks());

  it('writes every kind of block as real text', async () => {
    const saved = capture();
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('offline')) as never;
    await downloadDocsPdf([{ title: 'Release plan', content: RICH, meta: 'Engineering · Updated today' }], { fileName: 'Release: plan?' });
    expect(saved).toHaveLength(1);
    const { name, pdf } = saved[0];
    expect(name).toBe('Release- plan-.pdf');
    for (const text of ['Release plan', 'First item', 'Nested item', 'Second item', '3.', 'Third step', 'Done task', 'Quoted words', 'const x = 1;', 'console.log\\(x\\);', 'Name', 'Owner', 'API', 'Ana', '[image: diagram]', 'Engineering', 'https://example.com/spec']) {
      expect(pdf).toContain(text);
    }
    expect(pdf).toContain('"quotes" - dashes... and emoji  removed');
  });

  it('breaks long pages and starts each doc page on a new PDF page, after a contents list', async () => {
    const saved = capture();
    const long = Array.from({ length: 120 }, (_, i) => `<p>Paragraph ${i} with enough words to fill a line or two of the page body text.</p>`).join('');
    await downloadDocsPdf(
      [
        { title: 'Parent', content: long, depth: 0 },
        { title: 'Child', content: '<p>Child body</p>', depth: 1 },
      ],
      { fileName: 'Space', title: 'My space' }
    );
    const { pdf, pages } = saved[0];
    expect(pages).toBeGreaterThanOrEqual(5); // contents + several pages of Parent + Child
    expect(pdf).toContain('Paragraph 119');
    expect(pdf).toContain('2 pages');
    expect(pdf).toContain(`${pages} / ${pages}`);
  });
});
