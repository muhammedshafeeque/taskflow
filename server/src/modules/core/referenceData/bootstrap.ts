/**
 * At start-up (AUT-256, AUT-258): a standard list that has never been loaded and whose collection is empty is loaded
 * from the shipped file, so a new server has countries, currencies and regions without running a script. A server
 * that already has rows is left alone: updating them is shown first on Core → Standard lists.
 */
import { allDataSets, loadDataSet, loadedState } from './registry';
import { migratePlaceCodesIfNeeded } from './placeCodes';
import { migratePhoneNumbersIfNeeded } from './phoneNumbers';
import { migrateIndustryCodesIfNeeded } from '../../crm/industries';
import { refreshSkillIndex } from '../../resources/skillsLibrary';
import { refreshSoftwareIndex } from '../../assets/software';
import './dataSets';

export async function ensureStandardReferenceData(): Promise<void> {
  for (const def of allDataSets()) {
    if (def.scope !== 'server' || (await loadedState(def)) || (await def.count()) > 0) continue;
    const r = await loadDataSet(def.id, { id: '', permissions: [] }, undefined, undefined, { skipPermission: true });
    console.log(`[reference-data] ${def.name}: loaded ${r.added} rows from ${def.manifest.source.name} ${def.manifest.source.version}`);
  }
  await migratePlaceCodesIfNeeded();
  await migratePhoneNumbersIfNeeded();
  await migrateIndustryCodesIfNeeded();
  await refreshSkillIndex();
  await refreshSoftwareIndex();
}
