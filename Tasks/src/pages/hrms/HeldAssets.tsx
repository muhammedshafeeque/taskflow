import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { hrmsApi, type HrmsOpenWork } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

/** Warning on the exit form: company assets the person still has when their access is about to close (AUT-100). */
export function HeldAssets({ employeeId }: { employeeId: string }) {
  const { token } = useAuth();
  const [assets, setAssets] = useState<HrmsOpenWork['assetList']>([]);
  useLoad(token ? `${token}|${employeeId}` : null, async (active) => {
    const r = await hrmsApi.openWork(employeeId, token!);
    if (active() && r.success) setAssets(r.data?.assetList ?? []);
  });
  if (!assets.length) return null;
  return (
    <div role="alert" className="mt-3 rounded-xl border border-amber-400/50 bg-amber-500/5 p-3 text-sm">
      <p className="font-medium">They still have company assets</p>
      <p className="mt-1">{assets.map((a) => `${a.name} (${a.assetTag})`).join(', ')}</p>
      <p className="mt-1 text-xs text-[color:var(--text-muted)]">Get these back before their access closes. You can mark them returned or hand them over after saving, under Hand over.</p>
    </div>
  );
}
