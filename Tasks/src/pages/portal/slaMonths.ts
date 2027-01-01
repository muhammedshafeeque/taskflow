import type { PortalAgreementDetail } from '../../lib/api';

/** SLA reports worth showing, newest first: months with tickets due or a credit (AUT-303). */
export function slaMonthsShown(reports: PortalAgreementDetail['slaReports']) {
  return [...(reports ?? [])].reverse().filter((r) => r.tickets > 0 || r.creditAmount > 0);
}
