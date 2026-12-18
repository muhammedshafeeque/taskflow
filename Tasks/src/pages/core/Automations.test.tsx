import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { CoreAutomations } from './CoreAutomations';
import { AutomationEditor } from './AutomationEditor';
import { automationsApi, coreApi, type AutomationCatalog } from '../../lib/api';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { role: 'user', permissions: ['taskflow.automation.manage'] } }) }));
jest.mock('../../lib/api', () => ({
  automationsApi: { catalog: jest.fn(), options: jest.fn(), list: jest.fn(), get: jest.fn(), save: jest.fn(), setEnabled: jest.fn(), remove: jest.fn(), pastEvents: jest.fn(), test: jest.fn(), runs: jest.fn(), runAgain: jest.fn(), identities: jest.fn(), saveIdentity: jest.fn(), removeIdentity: jest.fn(), limits: jest.fn(), saveLimits: jest.fn() },
  coreApi: { people: jest.fn() },
}));

const m = automationsApi as jest.Mocked<typeof automationsApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const catalog: AutomationCatalog = {
  events: [{ key: 'invoice.overdue', label: 'An invoice is overdue', module: 'billing', scheduled: true, hasProject: true, hint: 'Looked for every few minutes.', fields: [{ key: 'daysOverdue', label: 'Days overdue', type: 'number' }, { key: 'accountOwner', label: "Customer's account owner", type: 'person' }], actions: ['follow_up', 'pause_work'] }],
  actions: [
    { key: 'follow_up', label: 'Create a customer task or follow-up', group: 'Customers', params: [{ key: 'subject', label: 'Subject', type: 'text', required: true, default: '{{title}}' }, { key: 'assignee', label: 'For', type: 'person', required: true }] },
    { key: 'pause_work', label: 'Pause new work for the customer', group: 'Customers', params: [{ key: 'reason', label: 'Reason', type: 'text', required: true }] },
    { key: 'escalate_ticket', label: 'Escalate the ticket', group: 'Support', params: [] },
  ],
  recipes: [{ key: 'invoice_late', name: 'Invoice 15 days overdue', description: 'Chase it.', event: 'invoice.overdue', match: 'all', conditions: [{ field: 'daysOverdue', op: 'gte', value: 15 }], oncePerRecord: true, actions: [{ type: 'pause_work', params: { reason: 'Late' } }] }],
};
const show = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/core/automations" element={<CoreAutomations />} />
        <Route path="/core/automations/new" element={<AutomationEditor />} />
        <Route path="/core/automations/:id" element={<AutomationEditor />} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  jest.clearAllMocks();
  m.catalog.mockImplementation(() => ok(catalog));
  m.options.mockImplementation(() => ok({ projects: [], roles: [], trainings: [], checklists: [], onCall: [], supportLevels: [], designations: [] }));
  m.identities.mockImplementation(() => ok([{ _id: 'bot', name: 'Office robot', role: { _id: 'r', name: 'Worker' }, enabled: true, usedBy: 0, projects: [] }]));
  m.list.mockImplementation(() => ok([{ _id: 'a1', name: 'Chase', enabled: false, event: 'An invoice is overdue', actions: ['Pause new work for the customer'], runsAs: 'Office robot', heldThisHour: 3, offReason: 'It failed 10 times in a row' }]));
  m.pastEvents.mockImplementation(() => ok([{ id: 'e1', title: 'Invoice INV-1', at: '2026-12-01T00:00:00Z' }]));
  m.runs.mockImplementation(() => ok({ runs: [], more: false }));
  (coreApi.people as jest.Mock).mockImplementation(() => ok([{ _id: 'u1', name: 'Omkar' }]));
});

describe('Automations (AUT-105)', () => {
  it('lists automations with why they stopped, and the examples', async () => {
    show('/core/automations');
    expect(await screen.findByText('Turned off by itself: It failed 10 times in a row')).toBeTruthy();
    expect(screen.getByText('3 held back this hour by the limit')).toBeTruthy();
    expect(screen.getByText('Invoice 15 days overdue').closest('a')!.getAttribute('href')).toBe('/core/automations/new?recipe=invoice_late');
  });

  it('opens an example in the builder, offers only steps that fit, tries it and saves it', async () => {
    m.test.mockImplementation(() => ok({ title: 'Invoice INV-1', matched: true, checks: [{ text: 'Days overdue is at least 15', ok: true, actual: '16' }], values: [], steps: [{ id: 's', label: 'Pause', text: 'Pause new work for the customer: "Late"', problems: [] }], problems: [] }));
    m.save.mockImplementation((d) => ok({ ...d, _id: 'new1' }));
    show('/core/automations/new?recipe=invoice_late');
    expect(await screen.findByDisplayValue('Invoice 15 days overdue')).toBeTruthy();
    expect(screen.getByText('Looked for every few minutes.')).toBeTruthy();
    const add = screen.getByLabelText('Add a step');
    expect(add.textContent).toContain('Create a customer task or follow-up');
    expect(add.textContent).not.toContain('Escalate the ticket');
    fireEvent.change(add, { target: { value: 'follow_up' } });
    expect(screen.getAllByLabelText('Subject')[0]).toHaveProperty('value', '{{title}}');
    fireEvent.change(screen.getByLabelText('Run as'), { target: { value: 'bot' } });
    fireEvent.click(await screen.findByText('Try it', { selector: 'button' }));
    expect(await screen.findByText('Pause new work for the customer: "Late"')).toBeTruthy();
    expect(m.test).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1', identityId: 'bot', event: 'invoice.overdue' }), 't');
    fireEvent.click(screen.getByText('Save and turn on'));
    await waitFor(() => expect(m.save).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, includePresent: false, oncePerRecord: true, conditions: [{ field: 'daysOverdue', op: 'gte', value: 15 }] }), 't'));
  });

  it('shows the error the server gives, such as rights the account lacks', async () => {
    m.get.mockImplementation(() => ok({ _id: 'a1', name: 'Chase', enabled: false, event: 'invoice.overdue', match: 'all', conditions: [], actions: [], identityId: 'bot', oncePerRecord: false }));
    m.save.mockImplementation(() => Promise.resolve({ success: false, message: 'Office robot may not do all of this' }) as never);
    show('/core/automations/a1');
    fireEvent.click(await screen.findByText('Save and turn on'));
    expect((await screen.findByRole('alert')).textContent).toBe('Office robot may not do all of this');
  });
});
