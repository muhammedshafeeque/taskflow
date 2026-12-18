import type { AutomationActionDef, AutomationEventDef, AutomationOptions, AutomationParamDef } from '../../lib/api';
import { PersonMultiSelect, PersonSelect, type PersonOption } from '../people';
import { Field, Select, TextArea, TextInput } from '../moduleKit';

type Props = {
  action: AutomationActionDef;
  event: AutomationEventDef | undefined;
  params: Record<string, unknown>;
  onChange: (params: Record<string, unknown>) => void;
  people: PersonOption[];
  options: AutomationOptions | null;
};

/** The settings of one action. Text can use the event's fields as {{field}}. */
export function StepParams({ action, event, params, onChange, people, options }: Props) {
  const set = (key: string, value: unknown) => onChange({ ...params, [key]: value });
  const fromRecord = (event?.fields ?? []).filter((f) => f.type === 'person').map((f) => ({ value: `field:${f.key}`, label: f.label, hint: 'From the record' }));
  const users = people.map((p) => ({ ...p, id: `user:${p.id}` }));
  const extra = [
    ...fromRecord,
    ...(options?.roles ?? []).map((r) => ({ value: `role:${r.value}`, label: `Everyone with the role ${r.label}`, hint: 'Role' })),
    ...(options?.onCall ?? []).map((m) => ({ value: `oncall:${m.value}`, label: `Whoever is on call for ${m.label}`, hint: 'On call' })),
  ];
  const listOf = (p: AutomationParamDef) => (typeof p.options === 'string' ? (options?.[p.options as keyof AutomationOptions] ?? []) : p.options ?? []);

  const input = (p: AutomationParamDef) => {
    const v = params[p.key];
    switch (p.type) {
      case 'longtext':
        return <TextArea rows={3} aria-label={p.label} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)} />;
      case 'number':
        return <TextInput type="number" min={0} aria-label={p.label} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value === '' ? '' : Number(e.target.value))} />;
      case 'yesno':
        return (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={v === true} onChange={(e) => set(p.key, e.target.checked)} /> Yes
          </label>
        );
      case 'person':
        return <PersonSelect aria-label={p.label} value={String(v ?? '')} onChange={(x) => set(p.key, x)} people={users} specialOptions={fromRecord} clearValue="" />;
      case 'people':
        return <PersonMultiSelect aria-label={p.label} values={Array.isArray(v) ? (v as string[]) : []} onChange={(x) => set(p.key, x)} people={users} specialOptions={extra} />;
      case 'project':
        return (
          <Select aria-label={p.label} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)}>
            <option value="">Choose…</option>
            {event?.hasProject && <option value="field:projectId">The record's own project</option>}
            {(options?.projects ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
        );
      case 'choice':
        return (
          <Select aria-label={p.label} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)}>
            <option value="">{p.required ? 'Choose…' : '—'}</option>
            {listOf(p).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
        );
      default:
        return <TextInput type={p.type === 'secret' ? 'password' : p.type === 'url' ? 'url' : 'text'} aria-label={p.label} value={String(v ?? '')} onChange={(e) => set(p.key, e.target.value)} autoComplete="off" />;
    }
  };

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {action.params.map((p) => (
        <div key={p.key} className={p.type === 'longtext' || p.type === 'people' ? 'sm:col-span-2' : ''}>
          <Field label={`${p.label}${p.required ? ' *' : ''}`}>{input(p)}</Field>
          {p.help && <p className="mt-1 text-xs text-[color:var(--text-muted)]">{p.help}</p>}
        </div>
      ))}
      {!action.params.length && <p className="text-sm text-[color:var(--text-muted)]">Nothing to set.</p>}
    </div>
  );
}
