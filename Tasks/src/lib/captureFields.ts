import type { CaptureField } from './api';

/** Finance capture (AUT-117): how sure the reading was, for the tag beside a field. */
export function confidenceText(f: Pick<CaptureField<unknown>, 'value' | 'confidence'> | undefined): string {
  if (!f || f.value === null) return 'Not read';
  return `${Math.round(f.confidence * 100)}% sure`;
}

/** A field the person should look at: amber ring until they change it. */
export const lowRing = (low: boolean | undefined) => (low ? 'ring-2 ring-amber-400/70 rounded-md' : '');

/** Receipt field → the claim form field it fills. */
export const FORM_KEY: Record<string, string> = { merchant: 'description', description: 'description', date: 'expenseDate', amount: 'amount', currency: 'currency', tax: 'notes', category: 'category', projectId: 'projectId' };
