import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { serviceApi, type AffectedSuggestions } from '../lib/api';

type CiRef = { _id: string; ciKey: string; name: string };
type AssetRef = { _id: string; assetTag: string; name: string };

const asCi = (v: unknown): CiRef | null => (v && typeof v === 'object' && 'ciKey' in (v as object) ? (v as CiRef) : null);
const asAsset = (v: unknown): AssetRef | null => (v && typeof v === 'object' && 'assetTag' in (v as object) ? (v as AssetRef) : null);

/**
 * Affected items on a ticket (AUT-208): configuration items and assets, with the requester's devices and the
 * customer's items suggested first, and a search for anything else.
 */
export default function AffectedItemsPicker({
  cis,
  assets,
  contactId,
  onChange,
}: {
  cis: unknown[];
  assets: unknown[];
  contactId?: string;
  onChange: (next: { affectedCiIds: string[]; affectedAssetIds: string[] }) => void;
}) {
  const { token } = useAuth();
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<AffectedSuggestions | null>(null);
  const ciList = cis.map(asCi).filter(Boolean) as CiRef[];
  const assetList = assets.map(asAsset).filter(Boolean) as AssetRef[];

  useEffect(() => {
    if (!token) return;
    const t = setTimeout(() => {
      serviceApi.affectedSuggestions(token, { contactId, search: search.trim() || undefined }).then((r) => r.success && r.data && setFound(r.data));
    }, 250);
    return () => clearTimeout(t);
  }, [token, contactId, search]);

  const ciIds = ciList.map((c) => c._id);
  const assetIds = assetList.map((a) => a._id);
  const set = (nextCis: string[], nextAssets: string[]) => onChange({ affectedCiIds: nextCis, affectedAssetIds: nextAssets });
  const offerCis = [...(found?.cis ?? []), ...(found?.search.cis ?? [])].filter((c, i, all) => !ciIds.includes(c._id) && all.findIndex((x) => x._id === c._id) === i);
  const offerAssets = [...(found?.assets ?? []), ...(found?.search.assets ?? [])].filter((a, i, all) => !assetIds.includes(a._id) && all.findIndex((x) => x._id === a._id) === i);

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1.5">
        {ciList.length === 0 && assetList.length === 0 && <span className="text-[12px] text-[color:var(--text-muted)]">None</span>}
        {ciList.map((c) => (
          <span key={c._id} className="inline-flex items-center gap-1 rounded-full border border-[color:var(--border-subtle)] px-2 py-0.5 text-[12px]">
            <Link to={`/assets/cmdb?ci=${c._id}`} className="hover:underline">{c.ciKey} · {c.name}</Link>
            <button type="button" aria-label={`Remove ${c.name}`} onClick={() => set(ciIds.filter((x) => x !== c._id), assetIds)}>✕</button>
          </span>
        ))}
        {assetList.map((a) => (
          <span key={a._id} className="inline-flex items-center gap-1 rounded-full border border-[color:var(--border-subtle)] px-2 py-0.5 text-[12px]">
            <Link to={`/service/tickets?affectedAssetId=${a._id}`} className="hover:underline" title="Every ticket for this asset">{a.assetTag} · {a.name}</Link>
            <button type="button" aria-label={`Remove ${a.name}`} onClick={() => set(ciIds, assetIds.filter((x) => x !== a._id))}>✕</button>
          </span>
        ))}
      </div>
      <input
        className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-1.5 text-[13px]"
        placeholder="Find an item, asset tag or hostname"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {(offerCis.length > 0 || offerAssets.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {offerCis.slice(0, 8).map((c) => (
            <button key={c._id} type="button" onClick={() => set([...ciIds, c._id], assetIds)} className="rounded-full bg-[color:var(--bg-page)] px-2 py-0.5 text-[12px] hover:text-[color:var(--accent)]">+ {c.ciKey} · {c.name}</button>
          ))}
          {offerAssets.slice(0, 8).map((a) => (
            <button key={a._id} type="button" onClick={() => set(ciIds, [...assetIds, a._id])} className="rounded-full bg-[color:var(--bg-page)] px-2 py-0.5 text-[12px] hover:text-[color:var(--accent)]">+ {a.assetTag} · {a.name}</button>
          ))}
        </div>
      )}
    </div>
  );
}
