import { defaultIssueTypes, defaultPriorities } from '../../../shared/projectStatuses';
/** A project without its own issue types or priorities uses the built-in ones (as projects.service shows them). */
const TYPES = defaultIssueTypes();
const PRIORITIES = defaultPriorities();

export function withTypeDefaults<T extends { issueTypes?: Array<{ name: string }>; priorities?: Array<{ name: string }> }>(p: T): T {
  return {
    ...p,
    issueTypes: p.issueTypes?.length ? p.issueTypes : TYPES,
    priorities: p.priorities?.length ? p.priorities : PRIORITIES,
  };
}
