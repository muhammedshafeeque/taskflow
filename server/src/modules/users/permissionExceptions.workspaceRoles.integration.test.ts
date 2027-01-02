/**
 * AUT-413: the exceptions list, review and end-date job with roles per workspace (WORKSPACE_ROLES on), where
 * grants and revokes live on the workspace membership. The same cases as permissionExceptions.integration.test.ts.
 */
process.env.WORKSPACE_ROLES = 'true';
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./permissionExceptions.integration.test');
