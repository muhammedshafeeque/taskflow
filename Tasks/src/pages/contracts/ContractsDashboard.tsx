import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ResponsiveContainer } from '../../components/charts/ResponsiveContainer';
import { useAuth } from '../../contexts/useAuth';
import { contractsApi } from '../../lib/api';
import MetricCard from '../../components/MetricCard';
import SectionCard from '../../components/SectionCard';
import { chartTooltipProps, getChartColor } from '../../lib/chartTheme';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { RenewalSettingsCard } from './ContractRenewalPanel';
import { ContractedValueCard } from './ContractedValueCard';

type ContractsDash = {
  counts: {
    total: number;
    active: number;
    msas: number;
    retainers: number;
    hourly: number;
    renewalsIn30: number;
    renewalsIn90: number;
    slaPolicies: number;
    slaEnabled: number;
    autoRenew: number;
  };
  /** Main currency: every `value` is in it; `values` hold each currency's own total (AUT-136). */
  currency?: string;
  currencies?: string[];
  activeValue: number;
  activeValues?: CurrencyValue[];
  /** Every currency converted to the base currency (AUT-327). */
  activeBase?: { currency: string; value: number; rateDates: Record<string, string>; missing: string[] };
  byStatus: Array<{ name: string; count: number; value: number; values?: CurrencyValue[] }>;
  byKind: Array<{ name: string; kind: string; count: number; value: number; values?: CurrencyValue[] }>;
  renewalBuckets: Array<{ name: string; count: number; value: number; values?: CurrencyValue[] }>;
  upcomingRenewals: Array<{
    _id: string;
    title: string;
    kind: string;
    value: number;
    currency: string;
    renewalDate?: string;
    daysUntilRenewal: number;
    autoRenew?: boolean;
  }>;
  retainerBurn: Array<{
    _id: string;
    title: string;
    kind: string;
    hoursIncluded: number;
    hoursUsed: number;
    percentUsed: number;
    hoursRemaining: number;
  }>;
  billingCycleMix: Array<{ name: string; count: number; value: number; values?: CurrencyValue[] }>;
  /** Renewal rate and value kept or lost over 12 months, and notice deadlines in the next 90 days (AUT-139). */
  renewals?: {
    currency: string;
    renewed: number;
    lost: number;
    pendingLoss: number;
    renewalRate: number | null;
    retained: { value: number; values: CurrencyValue[] };
    lostValue: { value: number; values: CurrencyValue[] };
    upcomingNoticeDeadlines: Array<{
      _id: string;
      title: string;
      noticeDeadline: string;
      renewalDate?: string | null;
      daysToNotice: number;
      noticePeriodDays?: number;
      value: number;
      currency: string;
      renewalDealId?: string | null;
    }>;
  };
};

type CurrencyValue = { currency: string; value: number };

function money(n: number, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n || 0);
  } catch {
    return `${Math.round(n || 0).toLocaleString()} ${currency}`;
  }
}

/** Each currency's total on its own, never added together. */
function moneyList(values: CurrencyValue[] | undefined, fallback: number, currency: string): string {
  if (!values?.length) return money(fallback, currency);
  return values.map((v) => money(v.value, v.currency)).join(' · ');
}

function EmptyChart({ label }: { label: string }) {
  return (
    <div className="h-64 flex items-center justify-center text-sm text-[color:var(--text-muted)]">{label}</div>
  );
}

export default function ContractsDashboard() {
  const { token, user } = useAuth();
  const canManageSettings = canAny(user, 'taskflow.contracts.msa.manage', 'taskflow.contracts.retainer.manage', 'taskflow.crm.contract.update');
  const [data, setData] = useState<ContractsDash | null>(null);

  const { loading } = useLoad(!token ? null : `${token}`, async (active) => {
    if (!token) return;
    await contractsApi.dashboard(token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setData(res.data as ContractsDash);
    });
  });

  if (loading) {
    return <ModuleLoader label="Loading contracts dashboard…" />;
  }

  if (!data) {
    return <div className="p-8 text-red-400">Failed to load contracts dashboard.</div>;
  }

  const cur = data.currency ?? 'USD';
  // With several currencies a single value axis would mislead, so the charts show counts only.
  const mixed = (data.currencies?.length ?? 1) > 1;
  const statusPie = data.byStatus.filter((d) => d.count > 0).map((d) => ({ name: d.name, value: d.count }));
  const kindBars = data.byKind.filter((d) => d.count > 0);
  const billingPie = data.billingCycleMix.filter((d) => d.count > 0).map((d) => ({ name: d.name, value: d.count }));

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-6">
      <header className="relative overflow-hidden rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-6 py-5 sm:px-8">
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(ellipse 75% 110% at 100% 0%, color-mix(in srgb, #22c55e 14%, transparent), transparent 55%), radial-gradient(ellipse 55% 90% at 0% 100%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 50%)',
          }}
        />
        <div className="relative flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[color:var(--accent)]">
              Contracts
            </p>
            <h1 className="text-2xl font-bold tracking-tight mt-1">Agreement dashboard</h1>
            <p className="text-[13px] text-[color:var(--text-muted)] mt-1 max-w-xl">
              MSAs, retainers, hourly agreements, renewals, and SLA coverage across your customer agreements.
            </p>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <Link to="/contracts/msas" className="btn-primary btn-primary-sm px-3 py-1.5 rounded-lg">
              MSAs
            </Link>
            <Link
              to="/contracts/retainers"
              className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/40 transition"
            >
              Retainers
            </Link>
            <Link
              to="/contracts/hourly"
              className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/40 transition"
            >
              Hourly
            </Link>
            <Link
              to="/contracts/renewals"
              className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/40 transition"
            >
              Renewals
            </Link>
            <Link
              to="/contracts/slas"
              className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/40 transition"
            >
              SLAs
            </Link>
          </div>
        </div>
      </header>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <MetricCard
          title="Active value"
          value={moneyList(data.activeValues, data.activeValue, cur)}
          helperText={`${data.counts.active} active${
            mixed && data.activeBase
              ? ` · all in ${data.activeBase.currency}: ${data.activeBase.value.toLocaleString(undefined, { maximumFractionDigits: 2 })}${data.activeBase.missing.length ? ` (no rate for ${data.activeBase.missing.join(', ')})` : ''}`
              : mixed
                ? ' · each currency shown on its own'
                : ''
          }`}
        />
        <Link to="/contracts/msas" className="block">
          <MetricCard title="MSAs" value={data.counts.msas} helperText={`${data.counts.total} total agreements`} />
        </Link>
        <Link to="/contracts/hourly" className="block">
          <MetricCard title="Hourly" value={data.counts.hourly ?? 0} helperText="Rate-based agreements" />
        </Link>
        <Link to="/contracts/renewals" className="block">
          <MetricCard
            title="Renewals (30d)"
            value={data.counts.renewalsIn30}
            helperText={`${data.counts.renewalsIn90} within 90 days`}
          />
        </Link>
        <Link to="/contracts/slas" className="block">
          <MetricCard
            title="SLA policies"
            value={data.counts.slaEnabled}
            helperText={`${data.counts.slaPolicies} defined · ${data.counts.autoRenew} auto-renew`}
          />
        </Link>
      </div>

      <div className="grid gap-6 xl:grid-cols-5">
        <SectionCard
          className="xl:col-span-3"
          title="Renewal pipeline"
          description={mixed ? 'Upcoming renewals by time window. Values are listed per currency in the tooltip.' : 'Upcoming renewals by time window and contract value.'}
          actions={
            <Link to="/contracts/renewals" className="text-xs text-[color:var(--accent)] hover:underline">
              Calendar →
            </Link>
          }
        >
          {data.renewalBuckets.every((b) => b.count === 0) ? (
            <EmptyChart label="No renewal dates set on active contracts." />
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.renewalBuckets} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" vertical={false} />
                  <XAxis dataKey="name" tick={{ fontSize: 11 }} stroke="var(--text-muted)" />
                  <YAxis yAxisId="left" tick={{ fontSize: 11 }} stroke="var(--text-muted)" allowDecimals={false} />
                  <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11 }} stroke="var(--text-muted)" />
                  <Tooltip
                    {...chartTooltipProps}
                    formatter={(value, name, item) => {
                      if (String(name) === 'Value') return [money(Number(value ?? 0), cur), `Value (${cur})`];
                      const row = item?.payload as { values?: CurrencyValue[]; value?: number };
                      return mixed
                        ? [`${value} · ${moneyList(row?.values, row?.value ?? 0, cur)}`, 'Contracts']
                        : [Number(value ?? 0), 'Contracts'];
                    }}
                  />
                  <Legend />
                  <Bar yAxisId="left" dataKey="count" name="Contracts" fill={getChartColor(0)} radius={[4, 4, 0, 0]} />
                  {!mixed && <Bar yAxisId="right" dataKey="value" name="Value" fill={getChartColor(2)} radius={[4, 4, 0, 0]} />}
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>

        <SectionCard className="xl:col-span-2" title="Status mix">
          {statusPie.length === 0 ? (
            <EmptyChart label="No contracts yet." />
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={statusPie}
                    dataKey="value"
                    nameKey="name"
                    cx="42%"
                    cy="50%"
                    innerRadius="48%"
                    outerRadius="72%"
                    paddingAngle={3}
                  >
                    {statusPie.map((_, i) => (
                      <Cell key={i} fill={getChartColor(i)} stroke="var(--bg-surface)" strokeWidth={2} />
                    ))}
                  </Pie>
                  <Tooltip {...chartTooltipProps} />
                  <Legend
                    layout="vertical"
                    verticalAlign="middle"
                    align="right"
                    iconType="circle"
                    iconSize={8}
                    wrapperStyle={{ fontSize: 12 }}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <SectionCard title="By agreement type" description="MSA, retainer, AMC, hourly, and other contracts.">
          {kindBars.length === 0 ? (
            <EmptyChart label="Create contracts to see the type mix." />
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={kindBars} margin={{ top: 8, right: 8, left: 4, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" vertical={false} />
                  <XAxis dataKey="name" tick={{ fontSize: 11 }} stroke="var(--text-muted)" />
                  <YAxis tick={{ fontSize: 11 }} stroke="var(--text-muted)" allowDecimals={false} />
                  <Tooltip
                    {...chartTooltipProps}
                    formatter={(value, name, item) => {
                      const row = item?.payload as { value?: number; values?: CurrencyValue[] };
                      return [`${value} · ${moneyList(row?.values, row?.value ?? 0, cur)}`, String(name)];
                    }}
                  />
                  <Bar dataKey="count" name="Count" radius={[4, 4, 0, 0]}>
                    {kindBars.map((_, i) => (
                      <Cell key={i} fill={getChartColor(i)} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>

        <SectionCard title="Billing cycle (active)">
          {billingPie.length === 0 ? (
            <EmptyChart label="No active contracts." />
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={billingPie} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius="42%" outerRadius="68%" paddingAngle={2}>
                    {billingPie.map((_, i) => (
                      <Cell key={i} fill={getChartColor(i + 1)} stroke="var(--bg-surface)" strokeWidth={2} />
                    ))}
                  </Pie>
                  <Tooltip {...chartTooltipProps} />
                  <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <SectionCard
          title="Upcoming renewals"
          actions={
            <Link to="/contracts/renewals" className="text-xs text-[color:var(--accent)] hover:underline">
              View all
            </Link>
          }
        >
          {data.upcomingRenewals.length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)] py-8 text-center">No renewals in the next 90 days.</p>
          ) : (
            <ul className="space-y-2 max-h-72 overflow-auto pr-1">
              {data.upcomingRenewals.map((r) => (
                <li
                  key={r._id}
                  className="flex items-center justify-between gap-3 text-sm py-2 px-2 rounded-lg hover:bg-[color:var(--bg-page)]"
                >
                  <div className="min-w-0">
                    <p className="font-medium truncate">{r.title}</p>
                    <p className="text-[11px] text-[color:var(--text-muted)] uppercase">
                      {r.kind}
                      {r.autoRenew ? ' · auto-renew' : ''}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="tabular-nums">{money(r.value, r.currency)}</p>
                    <p
                      className={`text-[11px] ${
                        r.daysUntilRenewal <= 30 ? 'text-amber-600 dark:text-amber-400' : 'text-[color:var(--text-muted)]'
                      }`}
                    >
                      {r.daysUntilRenewal}d
                      {r.renewalDate ? ` · ${new Date(r.renewalDate).toLocaleDateString()}` : ''}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="Retainer burn-down"
          description="Hours used vs included on active retainers and AMC."
          actions={
            <Link to="/contracts/retainers" className="text-xs text-[color:var(--accent)] hover:underline">
              Manage →
            </Link>
          }
        >
          {data.retainerBurn.length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)] py-8 text-center">No retainer or AMC hour blocks yet.</p>
          ) : (
            <ul className="space-y-3 max-h-72 overflow-auto pr-1">
              {data.retainerBurn.map((r) => (
                <li key={r._id} className="space-y-1.5">
                  <div className="flex justify-between gap-2 text-sm">
                    <span className="truncate font-medium">
                      {r.title}{' '}
                      <span className="text-[11px] uppercase text-[color:var(--text-muted)]">{r.kind}</span>
                    </span>
                    <span className="tabular-nums shrink-0 text-[color:var(--text-muted)]">
                      {r.hoursUsed}/{r.hoursIncluded}h · {r.percentUsed}%
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-[color:var(--bg-page)] overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${Math.min(100, r.percentUsed)}%`,
                        background:
                          r.percentUsed >= 90
                            ? getChartColor(4)
                            : r.percentUsed >= 70
                              ? getChartColor(3)
                              : getChartColor(2),
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      {data.renewals && (
        <div className="grid gap-6 lg:grid-cols-2">
          <SectionCard title="Renewals" description="Kept and lost over the last 12 months.">
            <div className="grid grid-cols-2 gap-3 text-sm" aria-label="Renewal results">
              <div>
                <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Renewal rate</p>
                <p className="text-xl font-semibold tabular-nums">
                  {data.renewals.renewalRate === null ? '—' : `${data.renewals.renewalRate}%`}
                </p>
                <p className="text-[11px] text-[color:var(--text-muted)]">
                  {data.renewals.renewed} renewed · {data.renewals.lost} lost
                  {data.renewals.pendingLoss ? ` · ${data.renewals.pendingLoss} ending after a lost renewal` : ''}
                </p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Value kept</p>
                <p className="tabular-nums">{moneyList(data.renewals.retained.values, data.renewals.retained.value, data.renewals.currency)}</p>
                <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)] mt-2">Value lost</p>
                <p className="tabular-nums">{moneyList(data.renewals.lostValue.values, data.renewals.lostValue.value, data.renewals.currency)}</p>
              </div>
            </div>
          </SectionCard>

          <SectionCard title="Notice deadlines" description="The last day to cancel or renegotiate, in the next 90 days.">
            {data.renewals.upcomingNoticeDeadlines.length === 0 ? (
              <p className="text-sm text-[color:var(--text-muted)] py-8 text-center">No notice deadlines in the next 90 days.</p>
            ) : (
              <ul className="space-y-2 max-h-72 overflow-auto pr-1" aria-label="Notice deadlines">
                {data.renewals.upcomingNoticeDeadlines.map((r) => (
                  <li key={r._id} className="flex items-center justify-between gap-3 text-sm py-2 px-2 rounded-lg hover:bg-[color:var(--bg-page)]">
                    <div className="min-w-0">
                      <Link to={`/contracts/${r._id}`} className="font-medium truncate hover:underline block">
                        {r.title}
                      </Link>
                      <p className="text-[11px] text-[color:var(--text-muted)]">
                        {r.noticePeriodDays ? `${r.noticePeriodDays} days' notice` : ''}
                        {r.renewalDealId ? ' · renewal deal open' : ''}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="tabular-nums">{money(r.value, r.currency)}</p>
                      <p className={`text-[11px] ${r.daysToNotice <= 14 ? 'text-amber-600 dark:text-amber-400' : 'text-[color:var(--text-muted)]'}`}>
                        {r.daysToNotice}d · {new Date(r.noticeDeadline).toLocaleDateString()}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      )}

      {token && data && <ContractedValueCard token={token} />}
      {token && <RenewalSettingsCard token={token} canManage={canManageSettings} />}
    </div>
  );
}
