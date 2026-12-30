import { fireEvent, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import RichTextToolbar from './RichTextToolbar';

/** A stand-in editor: every chain step returns the chain, and `run` records the commands that were chained. */
function fakeEditor() {
  const runs: string[][] = [];
  const chain = () => {
    const steps: string[] = [];
    const proxy: Record<string, unknown> = new Proxy(
      {},
      {
        get: (_t, name: string) =>
          name === 'run'
            ? () => {
                runs.push(steps);
                return true;
              }
            : (...args: unknown[]) => {
                steps.push(args.length ? `${name}:${String(args[0])}` : name);
                return proxy;
              },
      }
    );
    return proxy;
  };
  const editor = {
    getAttributes: () => ({}),
    isActive: () => false,
    can: () => ({ undo: () => true, redo: () => true }),
    chain,
  } as unknown as Editor;
  return { editor, runs };
}

describe('RichTextToolbar text color (AUT-286)', () => {
  it('keeps the hidden color input inside the toolbar, so it cannot stretch the page', () => {
    const { editor } = fakeEditor();
    render(<RichTextToolbar editor={editor} />);
    const input = screen.getByLabelText('Pick text color');
    // The input is visually hidden with position:absolute. Its nearest ancestor must be positioned (the toolbar),
    // or it is placed against the page body, outside the scrolling panel, and makes the whole page scroll.
    expect(input).toHaveClass('sr-only');
    expect(input.parentElement).toHaveClass('relative');
  });

  it('still opens the picker and sets the chosen color', () => {
    const { editor, runs } = fakeEditor();
    render(<RichTextToolbar editor={editor} />);
    const input = screen.getByLabelText('Pick text color') as HTMLInputElement;
    const click = jest.spyOn(input, 'click');
    fireEvent.click(screen.getByTitle('Text color'));
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '#ff0000' } });
    expect(runs).toContainEqual(['focus', 'setColor:#ff0000']);
  });
});
