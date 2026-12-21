import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { requirementPlanApi, type PlanItem, type RequirementPlanView } from '../../lib/api';
import { RequirementPlan } from './RequirementPlan';

jest.mock('../../lib/api', () => ({ requirementPlanApi: { get: jest.fn(), create: jest.fn(), sendQuestions: jest.fn(), start: jest.fn() } }));
jest.mock('../ai/aiStatus', () => ({ useAiFeature: () => true }));
const api = requirementPlanApi as jest.Mocked<typeof requirementPlanApi>;
const item = (id: string, more: Partial<PlanItem>): PlanItem => ({
  id, kind: 'story', action: 'new', title: id, description: '', issueType: 'Story', priority: null, epicItemId: null, epicIssueId: null, droppedTests: [], why: '', before: null, estimate: null, estimateMinutes: null, duplicates: [], note: null, issueId: null, issueKey: null, status: 'proposed', error: null,
  criteria: [{ given: 'a', when: 'b', then: 'c', test: { title: 't', steps: '', expected: '' }, testCaseId: null, state: 'new' }], ...more,
});
const view = (items: PlanItem[], more: Partial<RequirementPlanView> = {}): RequirementPlanView => ({
  blocked: null, signedVersion: 1, plannedVersion: null, types: ['Story'], priorities: ['High'], epics: [],
  plan: { version: 1, baseVersion: null, status: 'ready', error: null, createdAt: '', items, questions: [{ id: 'q', text: 'And if it fails?', sent: false }] }, ...more,
});
const show = async (v: RequirementPlanView) => {
  api.get.mockResolvedValue({ success: true, data: v });
  const onAsked = jest.fn();
  await act(async () => { render(<MemoryRouter><RequirementPlan projectId="p" requirementId="r" token="t" onAsked={onAsked} /></MemoryRouter>); });
  return onAsked;
};

it('creates the chosen story with its epic and the changes made, and nothing else', async () => {
  const items = [item('Shop', { kind: 'epic', criteria: [] }), item('Pay', { epicItemId: 'Shop', estimate: { minutes: 480, low: 240, high: 480, examples: [{ id: 'x', key: 'OLD-1', title: 'Old', projectId: 'o', minutes: 480 }] }, estimateMinutes: 480 }), item('Mail', {})];
  await show(view(items));
  api.create.mockResolvedValue({ success: true, data: view(items.map((i) => ({ ...i, status: i.id === 'Mail' ? 'proposed' : 'created' }))) });
  expect(screen.getByText(/Similar finished work took 4 h to 8 h/)).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Choose Pay'));
  expect(screen.getByLabelText('Choose Shop')).toBeChecked();
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]);
  fireEvent.change(screen.getByLabelText('Estimate (hours)'), { target: { value: '10' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create 2 chosen' }));
  await waitFor(() => expect(api.create).toHaveBeenCalledWith('p', 'r', [{ id: 'Shop' }, { id: 'Pay', estimateMinutes: 600 }], 't'));
  expect(await screen.findAllByText('Created')).toHaveLength(2);
});

it('sends the edited question to the customer', async () => {
  const onAsked = await show(view([]));
  api.sendQuestions.mockResolvedValue({ success: true, data: view([]) });
  fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'What if it fails?' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: /Send the chosen questions/ }));
  await waitFor(() => expect(onAsked).toHaveBeenCalled());
  expect(api.sendQuestions).toHaveBeenCalledWith('p', 'r', [{ id: 'q', text: 'What if it fails?' }], 't');
});

it('offers only the changes for a newer version, and says why someone cannot plan', async () => {
  await show(view([], { plan: null, plannedVersion: 1, signedVersion: 2, blocked: 'You need the right to create issues' }));
  expect(screen.getByRole('button', { name: 'Plan the changes in version 2' })).toBeDisabled();
  expect(screen.getByText('You need the right to create issues.')).toBeInTheDocument();
});
