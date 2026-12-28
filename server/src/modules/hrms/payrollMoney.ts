/**
 * A payroll run's net pay across every currency it pays in (AUT-220). `totals` holds the main currency only, so
 * anything that weighs the whole run (approval amounts, the cash forecast) reads `totalsByCurrency` and converts
 * through the one conversion service (AUT-194). Amounts in different currencies are never added unconverted.
 */
import { currencyDigits } from '../../shared/money';
import type mongoose from 'mongoose';
import { fxFor } from '../core/fx.service';

type RunTotals = {
  totals?: { currency?: string | null; net?: number | null } | null;
  totalsByCurrency?: Array<{ currency?: string | null; net?: number | null }> | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Net pay per currency, most-paid-in first (the run's order). Falls back to the main totals for older runs. */
export function netByCurrency(run: RunTotals): Array<{ currency: string; net: number }> {
  const rows = run.totalsByCurrency?.length ? run.totalsByCurrency : run.totals ? [run.totals] : [];
  return rows.filter((r) => r.currency || r.net).map((r) => ({ currency: String(r.currency || 'USD').toUpperCase(), net: round2(r.net ?? 0) }));
}

/** "INR 120,000 + USD 9,000". */
export function netPayText(rows: Array<{ currency: string; net: number }>): string {
  return rows.map((r) => `${r.currency} ${r.net.toLocaleString('en-US', { maximumFractionDigits: currencyDigits(r.currency) })}`).join(' + ');
}

/**
 * The run's whole net pay in the workspace's base currency, with rates in force on `on`. `missing` names the
 * currencies with no rate; those are left out of `net`, so callers decide whether a partial figure will do.
 */
export async function netPayInBase(orgId: string | mongoose.Types.ObjectId, run: RunTotals, on: Date = new Date()) {
  const byCurrency = netByCurrency(run);
  const fx = await fxFor(orgId);
  let net = 0;
  const missing: string[] = [];
  for (const r of byCurrency) {
    const converted = r.currency === fx.base ? r.net : fx.convert(r.net, r.currency, fx.base, on);
    if (converted == null) missing.push(r.currency);
    else net += converted;
  }
  return { base: fx.base, net: round2(net), byCurrency, missing };
}
