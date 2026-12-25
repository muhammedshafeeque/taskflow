/** "Signed out on N other devices" after a password or two-factor change (AUT-171). Empty when nothing was ended. */
export function signedOutDevicesText(count: number | undefined | null): string {
  const n = Number(count ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `Signed out on ${n} other ${n === 1 ? 'device' : 'devices'}.`;
}
