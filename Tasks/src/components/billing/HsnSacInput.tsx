/**
 * HSN / SAC code field (AUT-266): for companies in India, typing a code or words searches the HSN and SAC list
 * (service codes first), and a code that isn't in the list shows a warning but still saves. Elsewhere it is a plain
 * text box. The tax rate is never filled in from the code: the person picks the tax rule.
 */
import { useEffect, useId, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';

type Hit = { code: string; description: string; type: 'goods' | 'services' };
let enabledCache: Promise<boolean> | null = null;
let enabledFor = '';

/** Whether the search applies to this workspace (its company is in India). */
export function useHsnSacEnabled(): boolean {
  const { token, user } = useAuth();
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!token) return;
    const key = `${token}|${user?.activeOrganizationId ?? ''}`;
    if (!enabledCache || enabledFor !== key) {
      enabledFor = key;
      enabledCache = api.get<{ enabled: boolean }>('/billing/hsn-sac/search?q=', token).then((r) => !!(r.success && r.data?.enabled));
    }
    let live = true;
    void enabledCache.then((v) => live && setEnabled(v));
    return () => {
      live = false;
    };
  }, [token, user?.activeOrganizationId]);
  return enabled;
}

export default function HsnSacInput({ value, onChange, className, placeholder }: { value: string; onChange: (v: string) => void; className?: string; placeholder?: string }) {
  const { token } = useAuth();
  const enabled = useHsnSacEnabled();
  const listId = useId();
  const [hits, setHits] = useState<{ q: string; rows: Hit[] }>({ q: '', rows: [] });
  const [warning, setWarning] = useState('');
  const q = value.trim();
  useEffect(() => {
    if (!enabled || !token || q.length < 2) return;
    const t = setTimeout(() => {
      void api.get<{ enabled: boolean; results: Hit[] }>(`/billing/hsn-sac/search?q=${encodeURIComponent(q)}`, token).then((r) => setHits({ q, rows: r.success && r.data ? r.data.results : [] }));
    }, 250);
    return () => clearTimeout(t);
  }, [enabled, q, token]);
  const check = async () => {
    if (!enabled || !token || !q) return setWarning('');
    const r = await api.get<{ known: boolean | null; warning?: string }>(`/billing/hsn-sac/check?code=${encodeURIComponent(q)}`, token);
    setWarning(r.success && r.data?.known === false ? r.data.warning ?? '' : '');
  };
  const rows = hits.q === q ? hits.rows : [];
  return (
    <>
      <input
        className={className}
        value={value}
        list={enabled ? listId : undefined}
        placeholder={placeholder ?? (enabled ? 'Code or words, e.g. software' : undefined)}
        autoComplete="off"
        onChange={(e) => {
          // Picking "998314 · IT design…" from the list keeps just the code.
          const v = e.target.value;
          const picked = rows.find((h) => v === `${h.code} · ${h.description}`);
          onChange(picked ? picked.code : v);
          setWarning('');
        }}
        onBlur={() => void check()}
      />
      {enabled && (
        <datalist id={listId}>
          {rows.map((h) => (
            <option key={h.code} value={`${h.code} · ${h.description}`}>
              {h.type === 'services' ? 'SAC' : 'HSN'}
            </option>
          ))}
        </datalist>
      )}
      {warning && <span className="mt-1 block text-[11px] text-amber-600">{warning}</span>}
    </>
  );
}
