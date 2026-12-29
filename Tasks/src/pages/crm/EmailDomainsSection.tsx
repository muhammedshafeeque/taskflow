import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { crmApi, type CrmEmailDomains } from '../../lib/api';
import { btnPrimary, errorOf, inputCls } from './crmFormat';

const toText = (list: string[]) => list.join('\n');
const toList = (text: string) => text.split(/[\s,;]+/).map((d) => d.trim()).filter(Boolean);

/**
 * Free and throwaway email domains (AUT-273). Autrium ships both lists; a company adds its own, or allows a domain
 * so it counts as a company's own in the duplicate check and is never marked.
 */
export default function EmailDomainsSection({ onError, canManage }: { onError: (m: string) => void; canManage: boolean }) {
  const { token } = useAuth();
  const [data, setData] = useState<CrmEmailDomains | null>(null);
  const [free, setFree] = useState('');
  const [disposable, setDisposable] = useState('');
  const [allowed, setAllowed] = useState('');
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');

  const apply = (d: CrmEmailDomains) => {
    setData(d);
    setFree(toText(d.free));
    setDisposable(toText(d.disposable));
    setAllowed(toText(d.allowed));
  };
  useEffect(() => {
    if (!token) return;
    void crmApi.emailDomains(token).then((r) => {
      if (r.success && r.data) apply(r.data);
    });
  }, [token]);

  if (!data) return null;
  const save = async () => {
    if (!token) return;
    setSaving(true);
    setNote('');
    const r = await crmApi.saveEmailDomains({ free: toList(free), disposable: toList(disposable), allowed: toList(allowed) }, token);
    setSaving(false);
    if (!r.success || !r.data) return onError(errorOf(r, 'Could not save the email domains.'));
    apply(r.data);
    setNote('Saved.');
  };
  const box = (label: string, help: string, value: string, set: (v: string) => void) => (
    <label className="block space-y-1">
      <span className="text-xs font-medium">{label}</span>
      <textarea className={`${inputCls} h-24 font-mono text-xs`} value={value} disabled={!canManage} onChange={(e) => set(e.target.value)} placeholder="one domain per line" />
      <span className="block text-[11px] text-[color:var(--text-muted)]">{help}</span>
    </label>
  );
  return (
    <section className="space-y-3">
      <div>
        <h2 className="font-semibold">Free and throwaway email domains</h2>
        <p className="text-xs text-[color:var(--text-muted)]">
          The duplicate check doesn't treat people at a free mailbox provider as one company, and leads with a throwaway address are marked, never refused. Autrium knows {data.shipped.free.toLocaleString()} free providers and {data.shipped.disposable.toLocaleString()} throwaway domains; add your own or allow a domain here.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {box('More free providers', 'Treated like gmail.com in the duplicate check.', free, setFree)}
        {box('More throwaway domains', 'Leads at these domains are marked.', disposable, setDisposable)}
        {box('Allowed domains', 'Always a company’s own domain, never free or throwaway.', allowed, setAllowed)}
      </div>
      {canManage && (
        <div className="flex items-center gap-3">
          <button type="button" className={btnPrimary} onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save email domains'}
          </button>
          {note && <span className="text-xs text-[color:var(--text-muted)]">{note}</span>}
        </div>
      )}
    </section>
  );
}
