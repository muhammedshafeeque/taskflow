/**
 * AUT-366: a tax ID whose format looks wrong for the country is refused with reason tax_id_format. Ask once, and
 * send again with taxIdConfirmed when the person says it is right.
 */
type Res = { success: boolean; message?: string; data?: unknown };

export async function withTaxIdSaveAnyway<R extends Res>(send: (confirmed: boolean) => Promise<R>): Promise<R> {
  const first = await send(false);
  if (first.success || (first.data as { reason?: string } | undefined)?.reason !== 'tax_id_format') return first;
  const text = (first.message ?? 'This tax ID looks wrong.').replace(/\s*Check it, or choose Save anyway if it is right\.$/, '');
  if (!window.confirm(`${text}\n\nSave it anyway?`)) return first;
  return send(true);
}
