import type { BillingPayment } from '../../lib/api';

export const PAYMENT_METHOD_LABELS: Record<BillingPayment['method'], string> = {
  bank_transfer: 'Bank transfer',
  card: 'Card',
  cash: 'Cash',
  cheque: 'Cheque',
  upi: 'UPI',
  gateway: 'Online payment',
  other: 'Other',
};
