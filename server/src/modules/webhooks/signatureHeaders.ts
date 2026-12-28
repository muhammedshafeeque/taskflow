/**
 * AUT-247: the HMAC-SHA256 signature of an outgoing webhook body. X-Atrium-Signature is the header to check. Until
 * OLD_SIGNATURE_HEADER_UNTIL every webhook also sends the same value as X-TaskFlow-Signature, the product's old name,
 * so receivers set up before the rename keep working; after that date only X-Atrium-Signature is sent.
 */
import crypto from 'crypto';

export const SIGNATURE_HEADER = 'X-Atrium-Signature';
export const OLD_SIGNATURE_HEADER = 'X-TaskFlow-Signature';
export const OLD_SIGNATURE_HEADER_UNTIL = '2027-06-30';

export function signatureHeaders(secret: string, body: string, now: Date = new Date()): Record<string, string> {
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const out: Record<string, string> = { [SIGNATURE_HEADER]: sig };
  if (now.toISOString().slice(0, 10) <= OLD_SIGNATURE_HEADER_UNTIL) out[OLD_SIGNATURE_HEADER] = sig;
  return out;
}
