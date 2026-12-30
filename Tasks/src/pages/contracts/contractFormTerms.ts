/** The renewal terms on the contract form (AUT-299): kept as text while editing. */
export type RenewalTermsForm = {
  noticePeriodDays: string;
  renewalTermMonths: string;
  upliftPercent: string;
  renewalOwnerId: string;
  /** Agreement terms the AI review can fill (AUT-304); optional so older callers still type-check. */
  paymentTermsDays?: string;
  liabilityCap?: string;
  governingLaw?: string;
};

/** The renewal terms for the API: on create an empty one is left out, on edit it clears the term. */
export function renewalTermsPayload(form: RenewalTermsForm, editing: boolean) {
  const empty = editing ? null : undefined;
  const num = (v: string) => (v.trim() === '' ? empty : Number(v));
  return {
    noticePeriodDays: num(form.noticePeriodDays),
    renewalTermMonths: num(form.renewalTermMonths),
    upliftPercent: num(form.upliftPercent),
    renewalOwnerId: form.renewalOwnerId || empty,
    paymentTermsDays: num(form.paymentTermsDays ?? ''),
    liabilityCap: (form.liabilityCap ?? '').trim() || empty,
    governingLaw: (form.governingLaw ?? '').trim() || empty,
  };
}

/** Ticks or unticks one contract kind on a playbook rule; an empty list means the rule is for every kind. */
export function toggleKind(kinds: string[] | undefined, kind: string, on: boolean): string[] {
  const rest = (kinds ?? []).filter((k) => k !== kind);
  return on ? [...rest, kind] : rest;
}
