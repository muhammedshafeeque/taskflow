import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { authApi, portalApi } from '../../lib/api';
import TwoFactorCard from './TwoFactorCard';
import PasskeysCard from './PasskeysCard';
import { getPasskey } from '../../lib/passkey';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'me', twoFactorEnabled: true }, refreshUser: jest.fn() }) }));
jest.mock('../../lib/api', () => ({
  authApi: { twoFactorStatus: jest.fn(), regenerateRecoveryCodes: jest.fn(), renamePasskey: jest.fn(), removePasskey: jest.fn(), passkeyOptions: jest.fn(), addPasskey: jest.fn() },
  portalApi: { twoFactorStatus: jest.fn(), regenerateRecoveryCodes: jest.fn() },
}));
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

beforeEach(() => jest.clearAllMocks());

describe('recovery codes and passkeys (AUT-176)', () => {
  it('warns when few recovery codes are left and makes new ones with the password', async () => {
    (authApi.twoFactorStatus as jest.Mock).mockImplementation(() => ok({ enabled: true, recoveryCodesLeft: 2, recoveryCodesLow: true, passkeys: [] }));
    (authApi.regenerateRecoveryCodes as jest.Mock).mockImplementation(() => ok({ recoveryCodes: ['aaaa111111', 'bbbb222222'] }));
    render(<TwoFactorCard />);
    expect(await screen.findByText(/2 recovery codes left\. Make new ones/)).toBeTruthy();
    fireEvent.click(screen.getByText('Make new recovery codes'));
    fireEvent.change(screen.getByLabelText('Code or password'), { target: { value: 'My-Password-1' } });
    fireEvent.click(screen.getByText('Make new codes'));
    expect(await screen.findByText('aaaa111111')).toBeTruthy();
    expect(authApi.regenerateRecoveryCodes).toHaveBeenCalledWith({ password: 'My-Password-1' }, 't');
    expect(screen.getByText('Your old recovery codes no longer work.')).toBeTruthy();
  });

  it("uses the portal's endpoints and hides Turn off when the organisation requires it", async () => {
    (portalApi.twoFactorStatus as jest.Mock).mockImplementation(() => ok({ enabled: true, recoveryCodesLeft: 10, recoveryCodesLow: false, requiredBy: 'organisation' }));
    render(<TwoFactorCard portal />);
    expect(await screen.findByText('10 recovery codes left.')).toBeTruthy();
    expect(screen.getByText(/Your organisation requires it, so it can't be turned off/)).toBeTruthy();
    expect(screen.queryByText('Turn off')).toBeNull();
    expect(authApi.twoFactorStatus).not.toHaveBeenCalled();
  });

  it('lists passkeys and renames one', async () => {
    (authApi.twoFactorStatus as jest.Mock).mockImplementation(() => ok({ enabled: false, recoveryCodesLeft: 0, recoveryCodesLow: false, passkeys: [{ id: 'p1', name: 'Laptop', lastUsedAt: null, transports: [] }] }));
    (authApi.renamePasskey as jest.Mock).mockImplementation(() => ok({ id: 'p1', name: 'Phone' }));
    jest.spyOn(window, 'prompt').mockReturnValue('Phone');
    render(<PasskeysCard />);
    expect(await screen.findByText('Laptop')).toBeTruthy();
    expect(screen.getByText('Not used yet')).toBeTruthy();
    fireEvent.click(screen.getByText('Rename'));
    await waitFor(() => expect(authApi.renamePasskey).toHaveBeenCalledWith('p1', 'Phone', 't'));
  });

  it('turns the browser answer into base64url for the server', async () => {
    const buf = (bytes: number[]) => new Uint8Array(bytes).buffer;
    const get = jest.fn().mockResolvedValue({
      id: 'cred-1',
      rawId: buf([255, 254]),
      type: 'public-key',
      response: { clientDataJSON: buf([123, 125]), authenticatorData: buf([1, 2, 3]), signature: buf([251, 255]), userHandle: buf([97]) },
    });
    Object.defineProperty(navigator, 'credentials', { value: { get }, configurable: true });
    const answer = await getPasskey({ challenge: 'AQID', rpId: 'localhost', allowCredentials: [{ type: 'public-key', id: '_-8' }] });
    const sent = get.mock.calls[0][0].publicKey;
    expect(Array.from(sent.challenge as Uint8Array)).toEqual([1, 2, 3]);
    expect(Array.from(sent.allowCredentials[0].id as Uint8Array)).toEqual([255, 239]);
    expect(answer).toEqual({ id: 'cred-1', rawId: '__4', type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AQID', signature: '-_8', userHandle: 'YQ' } });
  });
});
