import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { CrmCampaign } from '../crm/models/crmCampaign.model';
import { HrmsOffer } from '../hrms/models/hrmsOffer.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsHeadcountPlan } from '../hrms/models/hrmsOrgPlanning.model';
import { HrmsPayrollAdjustment } from '../hrms/models/hrmsPayrollAdjustment.model';
import { HrmsHiringRequest } from '../hrms/models/hrmsHiringRequest.model';
import { Asset } from '../assets/models/asset.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';
import { PurchaseRequest } from '../procurement/models/purchaseRequest.model';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { DocumentRecord } from '../documents/models/documentRecord.model';
import { BankAccount, CreditNote, JournalEntry, VendorBill, VendorCredit } from '../ledger/ledger.models';
import { ChangeRequest } from '../requirements/requirement.models';
import { Project } from '../projects/project.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { currencyFor } from './baseCurrency';

jest.setTimeout(120_000);

const orgOid = new mongoose.Types.ObjectId();
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await CoreCompanySettings.create({ taskflowOrganizationId: orgOid, companyName: 'Acme', baseCurrencyCode: 'INR' });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

type Probe = { validate: (paths: string[]) => Promise<void>; get: (path: string) => unknown };
type AnyModel = new (doc: Record<string, unknown>) => Probe;
const MODELS: Array<[string, AnyModel]> = [
  ['deal', CrmDeal as unknown as AnyModel],
  ['lead', CrmLead as unknown as AnyModel],
  ['quote', CrmQuote as unknown as AnyModel],
  ['contract', CrmContract as unknown as AnyModel],
  ['campaign', CrmCampaign as unknown as AnyModel],
  ['offer', HrmsOffer as unknown as AnyModel],
  ['employee', HrmsEmployee as unknown as AnyModel],
  ['headcount plan', HrmsHeadcountPlan as unknown as AnyModel],
  ['payroll adjustment', HrmsPayrollAdjustment as unknown as AnyModel],
  ['hiring request', HrmsHiringRequest as unknown as AnyModel],
  ['asset', Asset as unknown as AnyModel],
  ['licence', AssetLicense as unknown as AnyModel],
  ['purchase order', PurchaseOrder as unknown as AnyModel],
  ['purchase request', PurchaseRequest as unknown as AnyModel],
  ['expense', AccountExpense as unknown as AnyModel],
  ['document', DocumentRecord as unknown as AnyModel],
  ['journal entry', JournalEntry as unknown as AnyModel],
  ['vendor bill', VendorBill as unknown as AnyModel],
  ['credit note', CreditNote as unknown as AnyModel],
  ['bank account', BankAccount as unknown as AnyModel],
  ['vendor credit', VendorCredit as unknown as AnyModel],
];

describe('new records start in the workspace base currency (AUT-240)', () => {
  it.each(MODELS)('a new %s without a currency is in INR', async (_label, Model) => {
    const doc = new Model({ taskflowOrganizationId: orgOid });
    await doc.validate(['currency']);
    expect(doc.get('currency')).toBe('INR');
  });

  it.each(MODELS)('a new %s keeps the currency it was given', async (_label, Model) => {
    const doc = new Model({ taskflowOrganizationId: orgOid, currency: 'EUR' });
    await doc.validate(['currency']);
    expect(doc.get('currency')).toBe('EUR');
  });

  it('a change request takes the base currency of its project’s workspace', async () => {
    const { insertedId: projectId } = await Project.collection.insertOne({ name: 'Shop', key: 'SHOP', taskflowOrganizationId: orgOid });
    const cr = new ChangeRequest({ project: projectId, key: 'CR-1', title: 'More', createdBy: new mongoose.Types.ObjectId() });
    await cr.validate(['currency']);
    expect(cr.get('currency')).toBe('INR');
  });

  it('an older record saved without a currency still reads as USD', async () => {
    const { insertedId } = await CrmDeal.collection.insertOne({ taskflowOrganizationId: orgOid, title: 'Old' });
    const deal = await CrmDeal.findById(insertedId);
    await deal!.validate(['currency']);
    expect(deal!.get('currency')).toBe('USD');
  });

  it('a related record wins over the base currency', async () => {
    const account = await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Northwind', billingCurrency: 'AED' });
    expect(await currencyFor(orgOid, undefined, account.billingCurrency)).toBe('AED');
    expect(await currencyFor(orgOid, 'gbp', account.billingCurrency)).toBe('GBP');
    expect(await currencyFor(orgOid, undefined, undefined)).toBe('INR');
  });
});
