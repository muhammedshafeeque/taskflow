/** AUT-176: browser side of passkeys. The server sends base64url strings; the browser wants bytes. */

const toBytes = (s: string) => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};
const toB64url = (buf: ArrayBuffer | null | undefined) => {
  if (!buf) return undefined;
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined' && !!navigator.credentials;
}

type Descriptor = { type: 'public-key'; id: string; transports?: string[] };
export type CreationOptions = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: Descriptor[];
};
export type RequestOptions = { challenge: string; rpId: string; timeout?: number; userVerification?: UserVerificationRequirement; allowCredentials?: Descriptor[] };

const descriptors = (list?: Descriptor[]) => (list ?? []).map((d) => ({ type: d.type, id: toBytes(d.id), transports: d.transports as AuthenticatorTransport[] | undefined }));

/** Asks the device to make a passkey; returns the answer to send to the server. */
export async function createPasskey(o: CreationOptions) {
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: toBytes(o.challenge),
      user: { ...o.user, id: toBytes(o.user.id) },
      excludeCredentials: descriptors(o.excludeCredentials),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was made');
  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    transports: typeof r.getTransports === 'function' ? r.getTransports() : [],
    response: { clientDataJSON: toB64url(r.clientDataJSON)!, attestationObject: toB64url(r.attestationObject)! },
  };
}

/** Asks the device to sign in with a passkey; returns the answer to send to the server. */
export async function getPasskey(o: RequestOptions) {
  const cred = (await navigator.credentials.get({
    publicKey: { ...o, challenge: toBytes(o.challenge), allowCredentials: descriptors(o.allowCredentials) },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was chosen');
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64url(r.clientDataJSON)!,
      authenticatorData: toB64url(r.authenticatorData)!,
      signature: toB64url(r.signature)!,
      ...(r.userHandle ? { userHandle: toB64url(r.userHandle)! } : {}),
    },
  };
}

/** A plain sentence for the person when the device step fails or is cancelled. */
export function passkeyErrorText(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return 'The passkey step was cancelled or timed out.';
  if (name === 'InvalidStateError') return 'This device already has a passkey for your account.';
  return (err as Error)?.message || 'The passkey step did not work.';
}
