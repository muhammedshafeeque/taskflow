/**
 * AUT-351: get existing workspaces ready for roles per workspace. Run it before WORKSPACE_ROLES=true.
 *   npm run migrate-workspace-management -- --dry-run
 *   npm run migrate-workspace-management
 * See migrations/migrateWorkspaceManagement.ts for the steps and the rollback note.
 */
import { connectDb, disconnectDb } from '../config/db';
import { migrateWorkspaceManagement } from '../migrations/migrateWorkspaceManagement';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await connectDb();
  try {
    const report = await migrateWorkspaceManagement({ dryRun });
    const { differences, ...counts } = report;
    console.log(dryRun ? '[dry run] would change:' : 'changed:');
    console.table(counts);
    if (!dryRun) {
      if (differences.length) {
        console.error(`${differences.length} people would have different permissions with WORKSPACE_ROLES=true. Keep the switch off and look at these:`);
        console.error(JSON.stringify(differences.slice(0, 50), null, 2));
        process.exitCode = 1;
      } else console.log('Permissions are the same for everyone in every workspace. WORKSPACE_ROLES=true can be switched on.');
    }
  } finally {
    await disconnectDb();
  }
}

void main();
