import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { portalKbApi } from '../../lib/api';
import RequestAnswer from './RequestAnswer';

jest.mock('../../lib/api', () => ({ portalKbApi: { answer: jest.fn(), solved: jest.fn().mockResolvedValue({ success: true }) } }));
const ask = portalKbApi.answer as jest.Mock;
const onAnswer = jest.fn();
const onSolved = jest.fn();
const form = (title: string, description = '') => (
  <MemoryRouter><RequestAnswer title={title} description={description} projectId="p" token="t" onAnswer={onAnswer} onOpenArticle={jest.fn()} onSolved={onSolved} /></MemoryRouter>
);
const pause = (ms = 1500) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

beforeEach(() => { jest.useFakeTimers(); jest.clearAllMocks(); });
afterEach(() => jest.useRealTimers());

it('asks after a pause, keeps an answer that arrives while typing, and can be marked as solved', async () => {
  let arrive: (v: unknown) => void = () => undefined;
  ask.mockReturnValue(new Promise((r) => { arrive = r; }));
  const { rerender } = render(form('Short'));
  await pause();
  expect(ask).not.toHaveBeenCalled();
  rerender(form('Checkout shows error 500'));
  await pause();
  rerender(form('Checkout shows error 500', 'since'));
  await act(async () => arrive({ success: true, data: { id: 'a1', answer: 'Clear the cache', sources: [{ type: 'article', id: 'k', title: 'Checkout 500' }], regionNote: '' } }));
  expect(screen.getByText('Clear the cache')).toBeInTheDocument();
  expect(onAnswer).toHaveBeenCalledWith('a1');
  await pause();
  expect(ask).toHaveBeenCalledTimes(1); // a few more letters are no reason to ask again
  rerender(form('Checkout shows error 500', 'since this morning, on every order that we try to pay'));
  await pause();
  expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ answerId: 'a1' }), 't');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'That solved it' })); });
  expect(onSolved).toHaveBeenCalled();
});
