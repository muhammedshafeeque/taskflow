/** Names as people say them ("Dev will check the API") matched to people who work here. */
export type Person = { id: string; name: string };

const words = (s: string) =>
  s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** 4 = the full name, 3 = the first name, 2 = other parts of the name, 1 = the start of the first name, 0 = no match. */
function fit(said: string[], person: string[]): number {
  if (!said.length || !person.length) return 0;
  if (said.join(' ') === person.join(' ')) return 4;
  if (said.length === 1 && said[0] === person[0]) return 3;
  if (said.every((w) => person.includes(w))) return 2;
  if (said.length === 1 && said[0].length >= 3 && person[0].startsWith(said[0])) return 1;
  // "Dev K" for "Dev Kumar".
  if (said.length > 1 && said[0] === person[0] && said.slice(1).every((w) => person.slice(1).some((p) => p.startsWith(w)))) return 2;
  return 0;
}

/**
 * The one person a name means, or the people it could mean. `closer` narrows a shared name: people on the
 * project first, then people who were in the meeting.
 */
export function matchPerson(name: string, people: Person[], closer: Array<ReadonlySet<string>> = []): { person: Person | null; sure: boolean; choices: Person[] } {
  const said = words(name);
  const scored = people.map((p) => ({ p, score: fit(said, words(p.name)) })).filter((x) => x.score > 0);
  const best = Math.max(0, ...scored.map((x) => x.score));
  let left = scored.filter((x) => x.score === best).map((x) => x.p);
  const alone = left.length === 1;
  for (const group of closer) {
    if (left.length <= 1) break;
    const inside = left.filter((p) => group.has(p.id));
    if (inside.length) left = inside;
  }
  if (left.length === 1) return { person: left[0], sure: alone && best >= 2, choices: alone ? [] : scored.map((x) => x.p).slice(0, 8) };
  return { person: null, sure: false, choices: left.slice(0, 8) };
}
