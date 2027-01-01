import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, authApi } from '../../lib/api';
import PasswordStrength from './PasswordStrength';
import { forgetPasswordRules, missingRules, strengthOf } from './passwordRules';
import PasswordRulesSettings from '../../pages/core/PasswordRulesSettings';

jest.mock('../../lib/api', () => ({ authApi: { publicConfig: jest.fn() }, api: { get: jest.fn(), patch: jest.fn() } }));
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

beforeEach(() => {
  jest.clearAllMocks();
  forgetPasswordRules();
});

describe('password rules on screen (AUT-175)', () => {
  it('scores passwords and lists what the rules still need', () => {
    expect(strengthOf('')).toBe(0);
    expect(strengthOf('aaaaaaaaaaaaaaaa')).toBe(1);
    expect(strengthOf('correct horse battery')).toBe(3);
    expect(strengthOf('Correct-Horse-Battery-9')).toBe(4);
    expect(missingRules('abc', { minLength: 12, require: ['upper', 'digit'], checkBreached: true, history: 5 })).toEqual(['at least 12 characters', 'a capital letter', 'a number']);
  });

  it('shows the workspace rules under a new password', async () => {
    (authApi.publicConfig as jest.Mock).mockImplementation(() => ok({ passwordRules: { minLength: 14, require: ['symbol'], checkBreached: true, history: 3 } }));
    const { rerender } = render(<PasswordStrength password="" />);
    expect(await screen.findByText(/Use at least 14 characters, with a symbol\./)).toBeTruthy();
    expect(screen.getByText(/can't reuse your last 3 passwords/)).toBeTruthy();
    rerender(<PasswordStrength password="Long-enough-password" />);
    expect(screen.getByText(/Meets the rules/)).toBeTruthy();
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('4');
  });

  it('saves the rules in Core → Security', async () => {
    const rules = { minLength: 12, require: [], checkBreached: true, history: 5, maxAgeDays: 0 };
    (api.get as jest.Mock).mockImplementation(() => ok({ passwordRules: rules }));
    (api.patch as jest.Mock).mockImplementation(() => ok({ passwordRules: { ...rules, minLength: 16, require: ['symbol'], maxAgeDays: 90 } }));
    render(<PasswordRulesSettings token="t" canManage />);
    const length = (await screen.findByLabelText('Minimum length')) as HTMLInputElement;
    await waitFor(() => expect(length.value).toBe('12'));
    fireEvent.change(length, { target: { value: '16' } });
    fireEvent.change(screen.getByLabelText('Expire after days'), { target: { value: '90' } });
    fireEvent.click(screen.getByLabelText('A symbol'));
    fireEvent.click(screen.getByText('Save password rules'));
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(api.patch).toHaveBeenCalledWith('/core/preferences', { passwordRules: { ...rules, minLength: 16, require: ['symbol'], maxAgeDays: 90 } }, 't');
  });
});
