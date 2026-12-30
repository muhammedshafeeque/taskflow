import type { SetupResult } from '../core/setupRegistry';

/** One kind of control alert, the permission that lets someone review it, and who holds that permission now. */
export interface ReviewerArea {
  permission: string;
  /** e.g. `Money alerts`. */
  what: string;
  /** Display names of the people who can review this kind of alert. */
  names: string[];
}

/** Where a second reviewer is added: Users, with the permission to grant named (AUT-281). */
export function grantLink(permissions: readonly string[]): string {
  return `/users?grant=${encodeURIComponent(permissions.join(','))}`;
}

const who = (names: string[]) => (names.length ? `only ${names[0]} has it` : 'nobody has it');

/**
 * Setup result for "Control guard reviewers" (AUT-281): each kind of alert needs two reviewers, because nobody
 * sees an alert about themselves. Names the permission that is short and who holds it, and links to where it is granted.
 */
export function reviewerSetupResult(areas: readonly ReviewerArea[]): SetupResult {
  const short = areas.filter((a) => a.names.length < 2);
  if (!short.length) return { status: 'ok' };
  const lines = short.map((a) => `${a.what} need the ${a.permission} permission, and ${who(a.names)}.`);
  return {
    status: 'warning',
    message: `${lines.join(' ')} Nobody sees an alert about themselves, so an alert about the only reviewer reaches no one. Give it to a second person.`,
    link: grantLink(short.map((a) => a.permission)),
  };
}
