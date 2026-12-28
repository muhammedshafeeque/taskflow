import crypto from 'crypto';
import { signatureHeaders } from './signatureHeaders';

describe('webhook signature headers (AUT-247)', () => {
  const sig = crypto.createHmac('sha256', 's3cret').update('{"a":1}').digest('hex');
  it('sends both names until the old one is retired, then only X-Atrium-Signature', () => {
    expect(signatureHeaders('s3cret', '{"a":1}', new Date('2027-01-15'))).toEqual({ 'X-Atrium-Signature': sig, 'X-TaskFlow-Signature': sig });
    expect(signatureHeaders('s3cret', '{"a":1}', new Date('2027-07-01'))).toEqual({ 'X-Atrium-Signature': sig });
  });
});
