import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { meetingsApi, type Meeting, type MeetingItem } from '../../lib/api';
import { MeetingReview } from './MeetingReview';

jest.mock('../../lib/api', () => ({ meetingsApi: { create: jest.fn(), project: jest.fn(), records: jest.fn() }, coreApi: { people: jest.fn() } }));
const m = meetingsApi as jest.Mocked<typeof meetingsApi>;
const item = (id: string, more: Partial<MeetingItem>): MeetingItem => ({ id, kind: 'issue', title: id, detail: '', quote: '', confidence: 'high', personText: '', personId: null, personChoices: [], dueDate: null, projectId: 'p1', issueType: null, priority: null, sprintId: null, recordType: null, recordId: null, recordTitle: null, probability: null, impact: null, spaceId: null, duplicates: [], status: 'proposed', error: null, result: null, blocked: null, ...more });
const meeting: Meeting = {
  id: 'm1', title: 'Call', date: '2026-12-16', kind: 'client', context: null, attendees: [], createdAt: '', canFollowUp: false, projects: [{ id: 'p1', key: 'SHOP', name: 'Shop' }], spaces: [],
  projectDetails: [{ id: 'p1', key: 'SHOP', name: 'Shop', lead: 'Priya', types: ['Task'], priorities: ['Low'], members: [{ id: 'dev', name: 'Dev' }], sprints: [], hasCustomer: true, can: { read: true, issue: true, risk: false, recap: true } }],
  items: [item('Check API', { personId: 'dev' }), item('Maybe dark mode', { confidence: 'low' }), item('Late provider', { kind: 'risk' }), item('Send quote', { kind: 'follow_up' }), item('Recap', { kind: 'recap', detail: 'Hi' })],
};

it('creates only what was ticked, with the changes made, and never ticks the customer recap by itself', async () => {
  m.create.mockResolvedValue({ success: true, data: meeting } as never);
  render(<MemoryRouter><MeetingReview meeting={meeting} token="t" onChange={jest.fn()} /></MemoryRouter>);
  for (const box of screen.getAllByRole('checkbox')) expect((box as HTMLInputElement).checked).toBe(false);
  expect((screen.getByText('Tick what to create') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/can't change the risk register of SHOP\. Priya leads the project/)).toBeTruthy();
  expect((screen.getByLabelText('Create: Send quote') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Tick all that are ready (1)'));
  fireEvent.click(screen.getByLabelText('Edit: Check API'));
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Check the API' } });
  fireEvent.click(screen.getByText('Create 1 item'));
  await waitFor(() => expect(m.create).toHaveBeenCalledWith('m1', [{ id: 'Check API', title: 'Check the API' }], 't'));
  fireEvent.click(await screen.findByLabelText('Create: Recap'));
  expect(screen.getByText('Create 1 item and email the customer')).toBeTruthy();
});
