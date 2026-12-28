import { fireEvent, render, screen } from '@testing-library/react';
import TimeZonePicker from './TimeZonePicker';

describe('TimeZonePicker (AUT-253)', () => {
  it('finds a zone by searching and picks it', () => {
    const onChange = jest.fn();
    render(<TimeZonePicker value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Search time zones'), { target: { value: 'karachi' } });
    const select = screen.getByLabelText('Time zone') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'Asia/Karachi']);
    fireEvent.change(select, { target: { value: 'Asia/Karachi' } });
    expect(onChange).toHaveBeenCalledWith('Asia/Karachi');
  });

  it('always shows the saved zone, even one this browser does not list', () => {
    render(<TimeZonePicker value="Mars/Olympus" onChange={() => undefined} />);
    expect((screen.getByLabelText('Time zone') as HTMLSelectElement).value).toBe('Mars/Olympus');
  });

  it('offers the browser’s zone when none is set', () => {
    const onChange = jest.fn();
    render(<TimeZonePicker value="" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /this browser’s time zone/ }));
    expect(onChange).toHaveBeenCalledWith(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
