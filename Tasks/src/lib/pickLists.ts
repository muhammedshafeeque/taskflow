/**
 * AUT-245: the workspace's pick lists (lead sources, activity types, line categories…), loaded once after sign-in
 * from `/core/pick-lists`. The server checks every saved value; this only feeds the dropdowns. Until the first load
 * finishes, or for a list the server didn't send, each caller's own defaults are used, so nothing shows empty.
 */
export type PickValue = string | boolean;
export type PickOption = { key: string; label: string; order?: number; active: boolean; system?: boolean; custom?: boolean; props?: Record<string, PickValue> };
/** AUT-246: what an option means to the app, set per option (an asset category "has network details"). */
export type PickProperty =
  | { key: string; label: string; type: 'flag'; help?: string }
  | { key: string; label: string; type: 'choice'; choices: Array<{ value: string; label: string }>; help?: string }
  | { key: string; label: string; type: 'text'; help?: string };
export type PickList = { key: string; module: string; label: string; description?: string; properties?: PickProperty[]; canChange: boolean; options: PickOption[] };
export type PickChoice = { id: string; label: string; active: boolean; props?: Record<string, PickValue> };
type Fallback = ReadonlyArray<string | { id: string; label: string }>;

let lists: Record<string, PickOption[]> = {};
const listeners = new Set<() => void>();

export function setPickLists(next: PickList[] | null | undefined) {
  lists = Object.fromEntries((next ?? []).map((l) => [l.key, l.options]));
  listeners.forEach((f) => f());
}
/** Replace one list after it was saved in settings, so open forms show the change at once. */
export function setPickList(key: string, options: PickOption[]) {
  lists = { ...lists, [key]: options };
  listeners.forEach((f) => f());
}
export function onPickListsChange(f: () => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}

const fromFallback = (fallback: Fallback): PickChoice[] =>
  fallback.map((f) => (typeof f === 'string' ? { id: f, label: f, active: true } : { id: f.id, label: f.label, active: true }));

/** Every option of a list, switched-off ones included: for showing a stored value's name. */
export function pickChoices(key: string, fallback: Fallback): PickChoice[] {
  const stored = lists[key];
  if (!stored?.length) return fromFallback(fallback);
  return [...stored].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((o) => ({ id: o.key, label: o.label, active: o.active, ...(o.props ? { props: o.props } : {}) }));
}

/**
 * The options to offer: the active ones, plus any value the record already has (an option switched off stays
 * where it was used). A value the list doesn't know at all is kept too, under its own text.
 */
export function activeChoices(key: string, fallback: Fallback, keep?: string | readonly string[] | null): PickChoice[] {
  const all = pickChoices(key, fallback);
  const kept = new Set((Array.isArray(keep) ? keep : keep ? [keep] : []).filter(Boolean) as string[]);
  const out = all.filter((o) => o.active || kept.has(o.id));
  for (const k of kept) if (!all.some((o) => o.id === k)) out.push({ id: k, label: k, active: false });
  return out;
}

/** An option's name, or the value itself when the list doesn't know it. */
export function pickLabel(key: string, fallback: Fallback, value?: string | null): string {
  if (!value) return '—';
  return pickChoices(key, fallback).find((o) => o.id === value)?.label ?? value;
}

/**
 * A property of one option, such as whether an asset category has network details. Until the workspace's lists
 * load, `fallback` answers for the defaults (the keys whose property is on).
 */
export function pickProp(key: string, value: string | null | undefined, prop: string, fallback: readonly string[] = []): PickValue | undefined {
  if (!value) return undefined;
  const stored = lists[key];
  if (!stored?.length) return fallback.includes(value) ? true : undefined;
  return stored.find((o) => o.key === value)?.props?.[prop];
}
