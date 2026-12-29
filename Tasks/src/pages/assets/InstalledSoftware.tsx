/**
 * Installed software on an asset and its end of support (AUT-272): pick a product and version from the list, or type
 * software the list doesn't have (with its own end date if known). The label says supported, ending soon or ended.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { assetsApi, serviceApi, type Asset, type AssetSoftware, type SoftwareCatalogProduct } from '../../lib/api';
import { GhostButton, Select, StatusPill, TextInput } from '../../components/moduleKit';

const TONE = { supported: 'green', ending: 'amber', ended: 'red', unknown: 'slate' } as const;

let catalogCache: SoftwareCatalogProduct[] | null = null;
function useCatalog(): SoftwareCatalogProduct[] {
  const { token } = useAuth();
  const [list, setList] = useState<SoftwareCatalogProduct[]>(catalogCache ?? []);
  useEffect(() => {
    if (!token || catalogCache) return;
    void assetsApi.softwareCatalog(token).then((r) => {
      if (r.success && r.data) {
        catalogCache = r.data;
        setList(r.data);
      }
    });
  }, [token]);
  return list;
}

export function SupportPill({ s }: { s: AssetSoftware }) {
  if (!s.support) return null;
  return <span title={s.support.label}><StatusPill label={s.support.state === 'ending' ? 'ends soon' : s.support.state === 'unknown' ? 'no date' : s.support.state} tone={TONE[s.support.state]} /></span>;
}

/** The worst state on the asset, for the list. */
export function SoftwareSummary({ asset }: { asset: Asset }) {
  const navigate = useNavigate();
  const { token } = useAuth();
  const list = asset.installedSoftware ?? [];
  const worst = list.find((s) => s.support?.state === 'ended') ?? list.find((s) => s.support?.state === 'ending');
  if (!worst) return null;
  const planUpgrade = async () => {
    if (!token) return;
    const what = [worst.name, worst.version].filter(Boolean).join(' ');
    const r = await serviceApi.createTicket(
      {
        subject: `Plan the upgrade of ${what} on ${asset.name}`,
        description: `${asset.assetTag} runs ${what}. ${worst.support?.label ?? ''}.`,
        queue: 'general',
        priority: worst.support?.state === 'ended' ? 'high' : 'medium',
        customerVisible: false,
        affectedAssetIds: [asset._id],
      },
      token
    );
    const id = (r.data as { _id?: string } | undefined)?._id;
    if (!r.success || !id) return alert(r.message ?? 'Could not create the ticket');
    navigate(`/service/tickets?ticket=${id}`);
  };
  return (
    <p className="mt-0.5 flex items-center gap-2 text-[11px]">
      <SupportPill s={worst} />
      <span className="text-[color:var(--text-muted)]">{[worst.name, worst.version].filter(Boolean).join(' ')}</span>
      <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => void planUpgrade()}>
        Create a ticket
      </button>
    </p>
  );
}

export function InstalledSoftwareEditor({ value, onChange }: { value: AssetSoftware[]; onChange: (v: AssetSoftware[]) => void }) {
  const catalog = useCatalog();
  const set = (i: number, patch: Partial<AssetSoftware>) => onChange(value.map((s, j) => (j === i ? { ...s, ...patch, support: undefined } : s)));
  return (
    <div className="space-y-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Installed software</p>
      {value.map((s, i) => {
        const product = catalog.find((p) => p.id === s.product);
        return (
          <div key={i} className="grid grid-cols-[1.4fr_1fr_1fr_auto_auto] items-center gap-2">
            <Select
              aria-label="Product"
              value={s.product ?? ''}
              onChange={(e) => {
                const p = catalog.find((x) => x.id === e.target.value);
                set(i, p ? { product: p.id, name: p.name, version: '', eolOn: undefined } : { product: undefined, name: s.product ? '' : s.name });
              }}
            >
              <option value="">Other (type the name)</option>
              {catalog.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
            {product ? (
              <Select aria-label="Version" value={s.version ?? ''} onChange={(e) => set(i, { version: e.target.value })}>
                <option value="">Version…</option>
                {product.cycles.map((c) => (
                  <option key={c.cycle} value={c.cycle}>
                    {c.label}
                    {c.lts ? ' (LTS)' : ''}
                    {typeof c.eol === 'string' ? ` · support ends ${c.eol}` : c.eol === true ? ' · support ended' : ''}
                  </option>
                ))}
              </Select>
            ) : (
              <TextInput aria-label="Name" placeholder="Name" value={s.name} onChange={(e) => set(i, { name: e.target.value })} />
            )}
            {product ? (
              <span className="text-[11px] text-[color:var(--text-muted)]">{s.support?.label ?? ''}</span>
            ) : (
              <div className="flex gap-1">
                <TextInput aria-label="Version" placeholder="Version" value={s.version ?? ''} onChange={(e) => set(i, { version: e.target.value })} />
                <TextInput aria-label="End of support" type="date" title="End of support, if known" value={(s.eolOn ?? '').slice(0, 10)} onChange={(e) => set(i, { eolOn: e.target.value || undefined })} />
              </div>
            )}
            <SupportPill s={s} />
            <button type="button" aria-label="Remove" className="px-2 text-sm text-rose-500" onClick={() => onChange(value.filter((_, j) => j !== i))}>
              ✕
            </button>
          </div>
        );
      })}
      <GhostButton onClick={() => onChange([...value, { name: '' }])}>+ Add software</GhostButton>
    </div>
  );
}
