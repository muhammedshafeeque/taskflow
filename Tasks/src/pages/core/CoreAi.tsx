import { useSearchParams } from 'react-router-dom';
import { AiActivityLog } from '../../components/ai/AiActivityLog';
import { AiSettingsForm } from '../../components/ai/AiSettingsForm';
import { AiUsageView } from '../../components/ai/AiUsageView';
import { SectionPage } from '../../components/moduleKit';

const TABS = [{ id: 'settings', label: 'Settings' }, { id: 'usage', label: 'Usage' }, { id: 'activity', label: 'Activity' }] as const;

/** Core → AI (AUT-111): who processes the text, what is turned on, the limits, and what AI was used for. */
export function CoreAi() {
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'settings';
  return (
    <SectionPage title="AI" subtitle="AI reads only what the person using it may open, and suggests. People decide.">
      <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]">
        {TABS.map((t) => (
          <button key={t.id} aria-pressed={tab === t.id} onClick={() => setParams(t.id === 'settings' ? {} : { tab: t.id }, { replace: true })} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.id ? 'border-[color:var(--accent)]' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'settings' ? <AiSettingsForm /> : tab === 'usage' ? <AiUsageView /> : <AiActivityLog />}
    </SectionPage>
  );
}
