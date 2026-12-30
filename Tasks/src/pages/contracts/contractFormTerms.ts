/** The renewal terms on the contract form (AUT-299): kept as text while editing. */
export type RenewalTermsForm = { noticePeriodDays: string; renewalTermMonths: string; upliftPercent: string; renewalOwnerId: string };

/** The renewal terms for the API: on create an empty one is left out, on edit it clears the term. */
export function renewalTermsPayload(form: RenewalTermsForm, editing: boolean) {
  const empty = editing ? null : undefined;
  const num = (v: string) => (v.trim() === '' ? empty : Number(v));
  return {
    noticePeriodDays: num(form.noticePeriodDays),
    renewalTermMonths: num(form.renewalTermMonths),
    upliftPercent: num(form.upliftPercent),
    renewalOwnerId: form.renewalOwnerId || empty,
  };
}
