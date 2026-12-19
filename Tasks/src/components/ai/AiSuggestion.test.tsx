import { fireEvent, render, screen } from '@testing-library/react';
import { aiApi, type AiNote } from '../../lib/api';
import { AiSuggestion } from './AiSuggestion';

jest.mock('react-markdown', () => ({ __esModule: true, default: ({ children }: { children: string }) => <div>{children}</div> }));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));
jest.mock('../../lib/api', () => ({ aiApi: { outcome: jest.fn().mockResolvedValue({ success: true }) } }));
const ai: AiNote = { id: 'a1', provider: 'claude', model: 'm1', used: ['The ticket'], masked: { contact: 2, pay: 0 }, regionNote: 'In the EU' };
const onAccept = jest.fn();
const onDismiss = jest.fn();
const show = () => render(<AiSuggestion text="Hello" ai={ai} token="t" acceptLabel="Use it" onAccept={onAccept} onDismiss={onDismiss} />);
beforeEach(() => jest.clearAllMocks());

describe('AI suggestion (AUT-111)', () => {
  it('does nothing by itself, and says why it was suggested', () => {
    show();
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.getByText('The ticket')).toBeTruthy();
    expect(screen.getByText('Not shown to the AI: 2 contact details.')).toBeTruthy();
    fireEvent.click(screen.getByText('Use it'));
    expect(onAccept).toHaveBeenCalledWith('Hello');
    expect(aiApi.outcome).toHaveBeenCalledWith('a1', 'accepted', 't');
  });
  it('tells an edited text from an accepted one, and records a dismissal', () => {
    show();
    fireEvent.click(screen.getByText('Edit'));
    fireEvent.change(screen.getByLabelText('Suggested text'), { target: { value: 'Hello there' } });
    fireEvent.click(screen.getByText('Use it'));
    expect(onAccept).toHaveBeenCalledWith('Hello there');
    expect(aiApi.outcome).toHaveBeenLastCalledWith('a1', 'edited', 't');
    fireEvent.click(screen.getAllByText('Dismiss')[0]);
    expect(onDismiss).toHaveBeenCalled();
    expect(aiApi.outcome).toHaveBeenCalledTimes(1);
  });
});
