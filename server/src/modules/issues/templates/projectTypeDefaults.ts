/** A project without its own issue types or priorities uses the built-in ones (as projects.service shows them). */
const TYPES = ['Task', 'Bug', 'Story', 'Epic'].map((name, order) => ({ id: name.toLowerCase(), name, order }));
const PRIORITIES = ['Lowest', 'Low', 'Medium', 'High', 'Highest'].map((name, order) => ({ id: name.toLowerCase(), name, order }));

export function withTypeDefaults<T extends { issueTypes?: Array<{ name: string }>; priorities?: Array<{ name: string }> }>(p: T): T {
  return {
    ...p,
    issueTypes: p.issueTypes?.length ? p.issueTypes : TYPES,
    priorities: p.priorities?.length ? p.priorities : PRIORITIES,
  };
}
