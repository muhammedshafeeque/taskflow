import crypto from 'crypto';
import { fromMinorUnits, razorpay, stripe, toMinorUnits } from './payments/providers';

const creds = { keyId: 'rzp_test_x', secret: 's', webhookSecret: 'rzp_secret' };
const header = (h: Record<string, string>) => (name: string) => h[name];

describe('payment providers (AUT-249)', () => {
  it('converts to and from minor units', () => {
    expect(toMinorUnits(12.34, 'INR')).toBe(1234);
    expect(toMinorUnits(500, 'JPY')).toBe(500);
    expect(fromMinorUnits(1234, 'usd')).toBe(12.34);
  });

  it('checks a Razorpay webhook with the account’s own secret and reads the payment without guessing its currency', () => {
    const paid = { event: 'payment_link.paid', payload: { payment_link: { entity: { notes: { invoiceId: 'i1', workspaceId: 'w1' } } }, payment: { entity: { id: 'pay_1', amount: 50000 } } } };
    const body = Buffer.from(JSON.stringify(paid));
    expect(() => razorpay.readWebhook(creds, body, header({ 'x-razorpay-signature': 'deadbeef' }))).toThrow('Invalid signature');
    const otherAccount = crypto.createHmac('sha256', 'another_secret').update(body).digest('hex');
    expect(() => razorpay.readWebhook(creds, body, header({ 'x-razorpay-signature': otherAccount }))).toThrow('Invalid signature');
    const sig = crypto.createHmac('sha256', 'rzp_secret').update(body).digest('hex');
    expect(razorpay.readWebhook(creds, body, header({ 'x-razorpay-signature': sig }))).toEqual({ invoiceId: 'i1', workspaceId: 'w1', paymentRef: 'razorpay:pay_1', amountMinor: 50000, currency: '' });
    const other = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
    expect(razorpay.readWebhook(creds, other, header({ 'x-razorpay-signature': crypto.createHmac('sha256', 'rzp_secret').update(other).digest('hex') }))).toBeNull();
  });

  it('verifies Stripe signatures and timestamps', () => {
    const c = { secret: 'sk_test_x', webhookSecret: 'whsec_test' };
    const event = { type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid', amount_total: 1999, currency: 'eur', metadata: { invoiceId: 'i2', workspaceId: 'w2' } } } };
    const body = Buffer.from(JSON.stringify(event));
    const t = Math.floor(Date.now() / 1000);
    const sign = (secret: string, at: number) => crypto.createHmac('sha256', secret).update(`${at}.${body.toString()}`).digest('hex');
    expect(stripe.readWebhook(c, body, header({ 'stripe-signature': `t=${t},v1=${sign('whsec_test', t)}` }))).toEqual({ invoiceId: 'i2', workspaceId: 'w2', paymentRef: 'stripe:cs_1', amountMinor: 1999, currency: 'EUR' });
    expect(() => stripe.readWebhook(c, body, header({ 'stripe-signature': `t=${t},v1=${sign('whsec_other', t)}` }))).toThrow('Invalid signature');
    expect(() => stripe.readWebhook(c, body, header({ 'stripe-signature': `t=${t - 3600},v1=${sign('whsec_test', t - 3600)}` }))).toThrow('Stale');
  });
});
