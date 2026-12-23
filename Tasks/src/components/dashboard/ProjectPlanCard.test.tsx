import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectPlanCard } from './ProjectPlanCard';
import { projectsApi, type ProjectPlan } from '../../lib/api';

jest.mock('../../lib/api', () => ({ projectsApi: { getPlan: jest.fn(), updatePlan: jest.fn(), setPhases: jest.fn() } }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ user: { permissions: [] } }) }));

const plan = (over: Partial<ProjectPlan> = {}): ProjectPlan => ({
  startDate: '2026-12-01',
  targetEndDate: '2026-12-20',
  phase: 'Execution',
  budgetHours: 100,
  budgetAmount: null,
  budgetCurrency: null,
  loggedHours: 120,
  hoursBurnPct: 120,
  remainingHours: 10,
  openIssues: 3,
  unestimatedOpen: 1,
  hoursPerDay: 4,
  forecastFinish: '2026-12-28',
  forecastSlipDays: 8,
  daysLate: 3,
  late: true,
  overBudget: true,
  planHealth: 'off_track',
  phases: ['Planning', 'Execution'],
  costVisible: false,
  history: [{ at: '2026-12-02T10:00:00Z', by: { id: 'u', name: 'Asha' }, changes: [{ field: 'budgetHours', from: 80, to: 100 }], reason: 'Scope grew' }],
  ...over,
});

describe('schedule and budget card (AUT-126)', () => {
  it('shows planned against actual, lateness and the change history', async () => {
    (projectsApi.getPlan as jest.Mock).mockResolvedValue({ success: true, data: plan() });
    render(<ProjectPlanCard projectId="p" token="t" canEdit={false} />);
    expect(await screen.findByText('Off plan')).toBeTruthy();
    expect(screen.getByText('120%')).toBeTruthy();
    expect(screen.getByText(/3 days late/)).toBeTruthy();
    expect(screen.getByText(/8 days after target/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show changes (1)' }));
    expect(screen.getByText(/Hour budget 80 h → 100 h/)).toBeTruthy();
    expect(screen.getByText(/Scope grew/)).toBeTruthy();
  });

  it('asks for a reason before it changes a budget that is set', async () => {
    (projectsApi.getPlan as jest.Mock).mockResolvedValue({ success: true, data: plan() });
    (projectsApi.updatePlan as jest.Mock).mockResolvedValue({ success: true, data: { changed: true, plan: plan({ budgetHours: 150, hoursBurnPct: 80 }) } });
    const onSaved = jest.fn();
    render(<ProjectPlanCard projectId="p" token="t" canEdit onSaved={onSaved} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Hour budget'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/reason/i);
    expect(projectsApi.updatePlan).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'New module' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(projectsApi.updatePlan).toHaveBeenCalledWith('p', expect.objectContaining({ budgetHours: 150, phase: 'Execution', reason: 'New module' }), 't');
  });

  it('offers to set a plan when there is none', async () => {
    (projectsApi.getPlan as jest.Mock).mockResolvedValue({
      success: true,
      data: plan({ startDate: null, targetEndDate: null, phase: null, budgetHours: null, hoursBurnPct: null, late: false, overBudget: false, planHealth: null, daysLate: null, forecastSlipDays: null, history: [] }),
    });
    render(<ProjectPlanCard projectId="p" token="t" canEdit />);
    expect(await screen.findByText(/No dates or budget yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Set plan' }));
    expect(screen.getByLabelText('Phase')).toBeTruthy();
  });
});
