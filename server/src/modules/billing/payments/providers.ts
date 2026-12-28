import crypto from 'crypto';
import { ApiError } from '../../../utils/ApiError';
import type { PaymentProviderId } from './paymentAccount.model';

/**
 * AUT-249: each payment provider behind one shape, so billing never needs to know which one a workspace uses and
 * another can be added here alone.
 */
export type ProviderCreds = { keyId?: string; secret: string; webhookSecret?: string };
export type LinkRequest = {
  invoiceId: string;
  workspaceId: string;
  number: string;
  amountMinor: number;
  currency: string;
  customerEmail?: string;
  returnUrl: string;
};
/** A verified, paid event, or null for an event that needs no action. */
export type PaidEvent = { invoiceId: string; workspaceId: string; paymentRef: string; amountMinor: number; currency: string } | null;

export interface PaymentProvider {
  id: PaymentProviderId;
  createLink(creds: ProviderCreds, req: LinkRequest): Promise<{ id: string; url: string }>;
  /** Checks the signature with this account's webhook secret; throws 400 when it doesn't match. */
  readWebhook(creds: ProviderCreds, rawBody: Buffer | undefined, headers: (name: string) => string | undefined): PaidEvent;
  /** A harmless call that shows whether the keys work. */
  test(creds: ProviderCreds): Promise<void>;
}

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF']);
export const toMinorUnits = (amount: number, currency: string) => (ZERO_DECIMAL.has(currency.toUpperCase()) ? Math.round(amount) : Math.round(amount * 100));
export const fromMinorUnits = (amount: number, currency: string) => (ZERO_DECIMAL.has(currency.toUpperCase()) ? amount : amount / 100);

function timingSafeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && crypto.timingSafeEqual(ab, bb);
}

const razorpayAuth = (c: ProviderCreds) => `Basic ${Buffer.from(`${c.keyId ?? ''}:${c.secret}`).toString('base64')}`;

export const razorpay: PaymentProvider = {
  id: 'razorpay',
  async createLink(c, r) {
    const res = await fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: razorpayAuth(c) },
      body: JSON.stringify({
        amount: r.amountMinor,
        currency: r.currency,
        description: `Invoice ${r.number}`,
        reference_id: `${r.number}-${Date.now().toString(36)}`.slice(0, 40),
        ...(r.customerEmail ? { customer: { email: r.customerEmail }, notify: { email: true } } : {}),
        notes: { invoiceId: r.invoiceId, workspaceId: r.workspaceId },
        callback_url: r.returnUrl,
        callback_method: 'get',
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; short_url?: string; error?: { description?: string } };
    if (!res.ok || !data.id || !data.short_url) throw new ApiError(502, `Razorpay: ${data.error?.description ?? `request failed (${res.status})`}`);
    return { id: data.id, url: data.short_url };
  },
  readWebhook(c, rawBody, header) {
    if (!c.webhookSecret) throw new ApiError(503, 'This payment account has no webhook secret');
    const signature = header('x-razorpay-signature');
    if (!rawBody || !signature) throw new ApiError(400, 'Missing signature');
    const expected = crypto.createHmac('sha256', c.webhookSecret).update(rawBody).digest('hex');
    if (!timingSafeEqualHex(expected, signature)) throw new ApiError(400, 'Invalid signature');
    const event = JSON.parse(rawBody.toString('utf8')) as {
      event?: string;
      payload?: { payment_link?: { entity?: { notes?: Record<string, string> } }; payment?: { entity?: { id?: string; amount?: number; currency?: string } } };
    };
    if (event.event !== 'payment_link.paid') return null;
    const notes = event.payload?.payment_link?.entity?.notes ?? {};
    const payment = event.payload?.payment?.entity;
    if (!notes.invoiceId || !notes.workspaceId || !payment?.id || !payment.amount) return null;
    // No guessing: a payment without its currency is refused later, not assumed to be rupees.
    return { invoiceId: notes.invoiceId, workspaceId: notes.workspaceId, paymentRef: `razorpay:${payment.id}`, amountMinor: payment.amount, currency: (payment.currency ?? '').toUpperCase() };
  },
  async test(c) {
    const res = await fetch('https://api.razorpay.com/v1/payment_links?count=1', { headers: { Authorization: razorpayAuth(c) }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ApiError(400, res.status === 401 ? 'Razorpay did not accept the key id and secret' : `Razorpay answered ${res.status}`);
  },
};

export const stripe: PaymentProvider = {
  id: 'stripe',
  async createLink(c, r) {
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: `${r.returnUrl}?paid=1`,
      cancel_url: r.returnUrl,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': r.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(r.amountMinor),
      'line_items[0][price_data][product_data][name]': `Invoice ${r.number}`,
      'metadata[invoiceId]': r.invoiceId,
      'metadata[workspaceId]': r.workspaceId,
      'payment_intent_data[metadata][invoiceId]': r.invoiceId,
    });
    if (r.customerEmail) form.set('customer_email', r.customerEmail);
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${c.secret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
    if (!res.ok || !data.id || !data.url) throw new ApiError(502, `Stripe: ${data.error?.message ?? `request failed (${res.status})`}`);
    return { id: data.id, url: data.url };
  },
  readWebhook(c, rawBody, header) {
    if (!c.webhookSecret) throw new ApiError(503, 'This payment account has no webhook secret');
    const sigHeader = header('stripe-signature');
    if (!rawBody || !sigHeader) throw new ApiError(400, 'Missing signature');
    const parts = Object.fromEntries(sigHeader.split(',').map((kv) => { const [k, ...v] = kv.split('='); return [k.trim(), v.join('=')]; })) as Record<string, string>;
    const signatures = sigHeader.split(',').filter((kv) => kv.trim().startsWith('v1=')).map((kv) => kv.trim().slice(3));
    const t = Number(parts.t);
    if (!t || Math.abs(Date.now() / 1000 - t) > 300) throw new ApiError(400, 'Stale or missing timestamp');
    const expected = crypto.createHmac('sha256', c.webhookSecret).update(`${t}.${rawBody.toString('utf8')}`).digest('hex');
    if (!signatures.some((sig) => timingSafeEqualHex(expected, sig))) throw new ApiError(400, 'Invalid signature');
    const event = JSON.parse(rawBody.toString('utf8')) as {
      type?: string;
      data?: { object?: { id?: string; payment_status?: string; amount_total?: number; currency?: string; metadata?: Record<string, string> } };
    };
    if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') return null;
    const s = event.data?.object;
    if (!s?.id || s.payment_status !== 'paid' || !s.amount_total) return null;
    const { invoiceId, workspaceId } = s.metadata ?? {};
    if (!invoiceId || !workspaceId) return null;
    return { invoiceId, workspaceId, paymentRef: `stripe:${s.id}`, amountMinor: s.amount_total, currency: (s.currency ?? '').toUpperCase() };
  },
  async test(c) {
    const res = await fetch('https://api.stripe.com/v1/balance', { headers: { Authorization: `Bearer ${c.secret}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ApiError(400, res.status === 401 ? 'Stripe did not accept the secret key' : `Stripe answered ${res.status}`);
  },
};

export const PROVIDERS: Record<PaymentProviderId, PaymentProvider> = { razorpay, stripe };
