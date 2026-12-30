/**
 * One-off clean-up of stored files that no record mentions (AUT-289), such as files of attachments deleted before
 * deletes kept the record. Reads every collection once. Without --apply it only lists what it would remove.
 *
 * Args:
 *   --apply          remove the files it lists
 *   --min-age-days   skip files changed more recently than this (default 7: a new upload may not be attached yet)
 *
 * Examples:
 *   npm run clean-orphan-files
 *   npm run clean-orphan-files -- --apply
 */
import { connectDb, disconnectDb } from '../config/db';
import { findOrphanFiles, removeOrphanFiles } from '../modules/attachments/attachmentCleanup';

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const ageArg = args.find((a) => a.startsWith('--min-age-days='));
  const minAgeDays = ageArg ? Number(ageArg.split('=')[1]) : 7;
  if (!Number.isFinite(minAgeDays) || minAgeDays < 1) throw new Error('--min-age-days must be 1 or more');

  await connectDb();
  try {
    const orphans = await findOrphanFiles({ minAgeDays });
    const bytes = orphans.reduce((s, f) => s + f.size, 0);
    for (const f of orphans) console.log(`${f.backend}\t${f.key}\t${f.size}\t${f.lastModified?.toISOString() ?? ''}`);
    console.log(`${orphans.length} file(s) no record mentions, ${(bytes / 1024 / 1024).toFixed(1)} MB.`);
    if (!apply) {
      console.log('Nothing removed. Run again with --apply to remove them.');
      return;
    }
    console.log(`Removed ${await removeOrphanFiles(orphans)} file(s).`);
  } finally {
    await disconnectDb();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
