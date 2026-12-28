import { useState } from 'react';
import PickListsSection from '../../components/settings/PickListsSection';

/** Every module's lists, grouped as each module's settings show them (AUT-245, AUT-246). */
const GROUPS: Array<{ title: string; prefixes: string[] }> = [
  { title: 'Assets', prefixes: ['assets.'] },
  { title: 'Procurement', prefixes: ['procurement.'] },
  { title: 'People', prefixes: ['hrms.'] },
  { title: 'Calendar', prefixes: ['calendar.'] },
  { title: 'Documents', prefixes: ['documents.'] },
  { title: 'Contracts', prefixes: ['crm.contract_kind'] },
  { title: 'Customer portal', prefixes: ['portal.'] },
  { title: 'CRM and billing', prefixes: ['crm.lead', 'crm.company', 'crm.activity', 'crm.campaign', 'billing.'] },
];

/**
 * Core > Lists: the choices people pick from in each module, with what each option means to the app. Only lists of
 * modules that are turned on show, and only their admins can change them.
 */
export default function CoreLists() {
  const [error, setError] = useState('');
  return (
    <div className="p-6 max-w-4xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold">Lists</h1>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          The options people pick from across the app. A rename keeps every record, an option in use can only be switched off or merged, and options the app relies on stay on.
        </p>
      </div>
      {error && <p className="text-[12px] text-[color:var(--color-danger)]">{error}</p>}
      {GROUPS.map((g) => (
        <PickListsSection key={g.title} title={g.title} prefixes={g.prefixes} onError={setError} />
      ))}
    </div>
  );
}
