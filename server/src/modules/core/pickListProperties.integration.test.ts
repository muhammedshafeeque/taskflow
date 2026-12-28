import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { checkPickValue, pickListOptions, pickOption, savePickList } from './pickLists';
import './pickListsCatalog';
import { holdsCompanyData } from '../assets/assetPickLists';
import { poCreates } from '../procurement/procurementPickLists';
import { lineProvision } from '../procurement/procurement.service';
import { trainingTypes } from '../hrms/hrmsPickLists';
import { kindOf } from '../hrms/jobChange.service';
import { commercialKinds } from '../documents/documentPickLists';
import { issueTypeFor } from '../customer-portal/requestTypePickLists';
import { createEvent } from '../calendar/calendar.service';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const user = String(new mongoose.Types.ObjectId());
const ADMIN = ['taskflow.core.company.update'];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

/** The list as the editor sends it back, plus new options. */
const addTo = async (list: string, ...extra: Array<{ label: string; props?: Record<string, unknown> }>) => {
  const opts = (await pickListOptions(ws, list)).map((o) => ({ key: o.key, label: o.label, active: o.active, props: o.props }));
  return savePickList(ws, list, user, ADMIN, { options: [...opts, ...extra] });
};

describe('pick lists of other modules, behaviour from option properties (AUT-246)', () => {
  it('a new asset category "Rack" with network details and data behaves like a server', async () => {
    await addTo('assets.category', { label: 'Rack', props: { networkDetails: true, holdsData: true } });
    expect((await pickOption(ws, 'assets.category', 'rack'))?.props).toEqual({ networkDetails: true, holdsData: true });
    expect(await holdsCompanyData(ws, 'rack')).toBe(true);
    expect(await holdsCompanyData(ws, 'peripheral')).toBe(false);
    expect(await checkPickValue(ws, 'assets.category', 'Rack')).toBe('rack');
  });

  it('a purchase order category decides what receiving creates, and a default can be changed', async () => {
    await addTo('procurement.po_category', { label: 'Cloud credits', props: { creates: 'license' } });
    expect(lineProvision(await poCreates(ws, 'cloud_credits'), {})).toBe('license');
    expect(lineProvision(await poCreates(ws, 'services'), { provision: 'asset' })).toBe('none');
    const opts = (await pickListOptions(ws, 'procurement.po_category')).map((o) => (o.key === 'other' ? { ...o, props: { creates: 'asset' } } : o));
    await savePickList(ws, 'procurement.po_category', user, ADMIN, { options: opts });
    expect(await poCreates(ws, 'other')).toBe('asset');
    await expect(addTo('procurement.po_category', { label: 'Bad', props: { creates: 'everything' } })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a training employment type makes a move off it a conversion', async () => {
    await addTo('hrms.employment_type', { label: 'Apprentice', props: { training: true } });
    const training = await trainingTypes(ws);
    expect(training.sort()).toEqual(['apprentice', 'intern']);
    expect(kindOf({ employmentType: 'apprentice' }, { employmentType: 'full_time' }, training)).toBe('conversion');
    expect(kindOf({ employmentType: 'contract' }, { employmentType: 'full_time' }, training)).toBe('change');
  });

  it('a custom calendar kind is saved on an event, and an unknown one is refused', async () => {
    await addTo('calendar.event_kind', { label: 'Workshop' });
    const ev = await createEvent(ws, { title: 'Design workshop', start: new Date().toISOString(), kind: 'Workshop' });
    expect(ev.kind).toBe('workshop');
    await expect(createEvent(ws, { title: 'X', start: new Date().toISOString(), kind: 'party' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('commercial document kinds and the issue type of a portal request come from the list', async () => {
    await addTo('documents.kind', { label: 'Quotation letter', props: { commercial: true } });
    expect((await commercialKinds(ws)).sort()).toEqual(['proposal', 'quotation_letter', 'sow']);
    await addTo('portal.request_type', { label: 'Access request', props: { issueType: 'Support' } });
    expect(await issueTypeFor(ws, 'access_request')).toBe('Support');
    expect(await issueTypeFor(ws, 'bug')).toBe('Bug');
    expect(await checkPickValue(ws, 'crm.contract_kind', 'Retainer')).toBe('retainer');
  });
});
