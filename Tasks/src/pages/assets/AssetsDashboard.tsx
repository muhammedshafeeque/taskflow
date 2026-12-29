import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart, Tooltip, XAxis, YAxis,
} from 'recharts';
import { ResponsiveContainer } from '../../components/charts/ResponsiveContainer';
import { useAuth } from '../../contexts/useAuth';
import { assetsApi } from '../../lib/api';
import MetricCard from '../../components/MetricCard';
import SectionCard from '../../components/SectionCard';
import { chartTooltipProps, getChartColor } from '../../lib/chartTheme';
import { EmptyChart, LoadingCard, ModuleHeader } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';

type Money = { currency: string; amount: number };
type CoverRow = { _id: string; name: string; assetTag: string; category: string; kind?: 'warranty' | 'amc'; expiresOn?: string; warrantyExpiry?: string; daysLeft: number };
type Dash = {
  counts: { totalAssets: number; assigned: number; inStock: number; inRepair: number; servers: number; licenses: number; warrantyExpiring: number; warrantyExpired?: number; softwareEnded?: number; softwareEnding?: number };
  baseCurrency?: string;
  ratesAsOf?: string;
  missingRates?: string[];
  totalAssetValue: number | null;
  assetValueByCurrency?: Money[];
  seatsTotal: number;
  seatsUsed: number;
  annualLicenseSpend: number | null;
  licenseSpendByCurrency?: Money[];
  byCategory: { name: string; value: number }[];
  byStatus: { name: string; value: number }[];
  licenseUtilization: { name: string; used: number; free: number }[];
  expiringWarranty: CoverRow[];
  expiredWarranty?: CoverRow[];
  frequentFlyers?: Array<{ kind: 'ci' | 'asset'; _id: string; name: string; tickets: number; open: number }>;
};

/** One figure in the base currency when every currency has a rate; otherwise each currency on its own (AUT-206). */
function moneyLine(total: number | null, parts: Money[] | undefined, base: string | undefined): string {
  if (total !== null && total !== undefined) return money(total, base);
  if (!parts || parts.length === 0) return money(0, base);
  return parts.map((p) => money(p.amount, p.currency)).join(' + ');
}

export default function AssetsDashboard() {
  const { token } = useAuth();
  const [data, setData] = useState<Dash | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;
    assetsApi.dashboard(token).then((r) => {
      setLoading(false);
      if (r.success && r.data) setData(r.data as Dash);
    });
  }, [token]);

  if (loading) return <LoadingCard label="Loading asset dashboard…" />;
  if (!data) return <div className="p-8 text-red-400">Failed to load asset dashboard.</div>;

  const catPie = data.byCategory.filter((d) => d.value > 0);
  const statusPie = data.byStatus.filter((d) => d.value > 0);

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-6">
      <ModuleHeader
        eyebrow="CMDB"
        title="Assets dashboard"
        subtitle="Hardware, servers, licenses, and warranty coverage across the workspace."
        accent="#0ea5e9"
        actions={[
          { to: '/assets/inventory', label: 'Inventory', primary: true },
          { to: '/assets/licenses', label: 'Licenses' },
          { to: '/assets/warranty', label: 'Warranty' },
        ]}
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard title="Total assets" value={data.counts.totalAssets} helperText={`${data.counts.assigned} assigned · ${data.counts.inStock} in stock`} />
        <MetricCard
          title="Asset value"
          value={moneyLine(data.totalAssetValue, data.assetValueByCurrency, data.baseCurrency)}
          helperText={data.missingRates && data.missingRates.length
            ? `No exchange rate for ${data.missingRates.join(', ')}, so shown per currency`
            : `${data.counts.servers} servers · in ${data.baseCurrency ?? 'USD'} at rates of ${data.ratesAsOf ?? 'today'}`}
        />
        <MetricCard title="License seats" value={`${data.seatsUsed}/${data.seatsTotal}`} helperText={`${moneyLine(data.annualLicenseSpend, data.licenseSpendByCurrency, data.baseCurrency)} a year`} />
        <MetricCard title="Warranty or AMC ending" value={data.counts.warrantyExpiring} helperText={`Next 60 days · ${data.counts.warrantyExpired ?? 0} already ended`} />
        <MetricCard title="Software out of support" value={data.counts.softwareEnded ?? 0} helperText={`${data.counts.softwareEnding ?? 0} more end soon · filter on Inventory`} />
      </div>

      <div className="grid gap-6 xl:grid-cols-5">
        <SectionCard className="xl:col-span-2" title="By category">
          {catPie.length === 0 ? <EmptyChart label="No assets yet." /> : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={catPie} dataKey="value" nameKey="name" cx="42%" cy="50%" innerRadius="48%" outerRadius="72%" paddingAngle={3}>
                    {catPie.map((_, i) => <Cell key={i} fill={getChartColor(i)} stroke="var(--bg-surface)" strokeWidth={2} />)}
                  </Pie>
                  <Tooltip {...chartTooltipProps} />
                  <Legend layout="vertical" verticalAlign="middle" align="right" iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>

        <SectionCard className="xl:col-span-3" title="License seat utilization" description="Used vs free seats per license.">
          {data.licenseUtilization.length === 0 ? <EmptyChart label="No licenses tracked." /> : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.licenseUtilization} margin={{ top: 8, right: 8, left: 4, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" vertical={false} />
                  <XAxis dataKey="name" tick={{ fontSize: 10 }} stroke="var(--text-muted)" interval={0} angle={-12} textAnchor="end" height={50} />
                  <YAxis tick={{ fontSize: 11 }} stroke="var(--text-muted)" allowDecimals={false} />
                  <Tooltip {...chartTooltipProps} />
                  <Legend />
                  <Bar dataKey="used" name="Used" stackId="s" fill={getChartColor(0)} radius={[0, 0, 0, 0]} />
                  <Bar dataKey="free" name="Free" stackId="s" fill={getChartColor(2)} radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-6 xl:grid-cols-5">
        <SectionCard className="xl:col-span-2" title="By status">
          {statusPie.length === 0 ? <EmptyChart label="No assets yet." /> : (
            <ul className="space-y-2.5 pt-1">
              {data.byStatus.map((s, i) => (
                <li key={s.name} className="flex items-center justify-between text-sm">
                  <span className="flex items-center gap-2 capitalize"><span className="h-2.5 w-2.5 rounded-full" style={{ background: getChartColor(i) }} />{s.name}</span>
                  <span className="tabular-nums font-medium">{s.value}</span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard className="xl:col-span-3" title="Warranty and AMC" description="Cover ending within 60 days, and cover that has already ended, for items still in use.">
          {data.expiringWarranty.length === 0 && (data.expiredWarranty ?? []).length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)] py-8 text-center">No warranty or AMC ending soon.</p>
          ) : (
            <ul className="divide-y divide-[color:var(--border-subtle)]">
              {[...data.expiringWarranty, ...(data.expiredWarranty ?? [])].map((a) => (
                <li key={`${a._id}-${a.kind ?? 'warranty'}`} className="flex items-center justify-between py-2.5 text-sm">
                  <div><p className="font-medium">{a.name}</p><p className="text-[11px] text-[color:var(--text-muted)]">{a.assetTag} · {a.category} · {a.kind === 'amc' ? 'AMC' : 'Warranty'}</p></div>
                  <span className={`text-[11px] font-medium ${a.daysLeft <= 14 ? 'text-rose-500' : 'text-amber-600 dark:text-amber-400'}`}>
                    {a.daysLeft < 0 ? `Ended ${-a.daysLeft}d ago` : a.daysLeft === 0 ? 'Ends today' : `${a.daysLeft}d left`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
      <SectionCard title="Frequent flyers" description="Items and assets with the most tickets in the last 90 days.">
        {(data.frequentFlyers ?? []).length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)] py-6 text-center">No tickets name an item or asset yet.</p>
        ) : (
          <ul className="divide-y divide-[color:var(--border-subtle)]">
            {(data.frequentFlyers ?? []).map((f) => (
              <li key={`${f.kind}-${f._id}`} className="flex items-center justify-between py-2.5 text-sm">
                <Link to={f.kind === 'ci' ? `/assets/cmdb?ci=${f._id}` : `/service/tickets?affectedAssetId=${f._id}`} className="font-medium hover:underline">{f.name}</Link>
                <span className="text-[11px] text-[color:var(--text-muted)]">{f.tickets} tickets · {f.open} open</span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}
