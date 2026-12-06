import { act, fireEvent, render, screen } from '@testing-library/react';
import TruncatedText from './TruncatedText';

const TITLE = 'Comments entered in the issue comment box are not displayed after saving';

/** jsdom has no layout: pretend the text needs `full` px but only `shown` px fit. */
function setWidths(full: number, shown: number) {
  jest.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(full);
  jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(shown);
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('TruncatedText (AUT-71)', () => {
  it('shows the full title in a tooltip when the title is cut off', () => {
    setWidths(600, 200);
    render(<TruncatedText text={TITLE} />);
    fireEvent.mouseEnter(screen.getByText(TITLE));
    act(() => jest.advanceTimersByTime(300));
    expect(screen.getByRole('tooltip')).toHaveTextContent(TITLE);

    fireEvent.mouseLeave(screen.getAllByText(TITLE)[0]);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('shows nothing extra when the whole title already fits', () => {
    setWidths(200, 200);
    render(<TruncatedText text={TITLE} />);
    fireEvent.mouseEnter(screen.getByText(TITLE));
    act(() => jest.advanceTimersByTime(300));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('closes when you click or scroll, so it never covers a drag or stays behind', () => {
    setWidths(600, 200);
    render(<TruncatedText text={TITLE} />);
    const text = screen.getByText(TITLE);
    fireEvent.mouseEnter(text);
    act(() => jest.advanceTimersByTime(300));
    fireEvent.pointerDown(text);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.mouseEnter(text);
    act(() => jest.advanceTimersByTime(300));
    fireEvent.scroll(window);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('does not flash when the pointer only passes over', () => {
    setWidths(600, 200);
    render(<TruncatedText text={TITLE} />);
    const text = screen.getByText(TITLE);
    fireEvent.mouseEnter(text);
    act(() => jest.advanceTimersByTime(100));
    fireEvent.mouseLeave(text);
    act(() => jest.advanceTimersByTime(500));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});
