/**
 * Fields of write routes whose services check the body themselves (AUT-369), so api_endpoints can show them. Only
 * describes: the services stay the check. Keep a field here when a service starts reading it.
 */
import { z } from 'zod';

const str = z.string().optional();
const id = z.string().optional();
const num = z.number().optional();
const bool = z.boolean().optional();
const day = z.string().optional(); // YYYY-MM-DD
const ids = z.array(z.string()).optional();
const needed = z.string();

const pageFields = {
  parentId: id.nullable(),
  title: str,
  emoji: str,
  content: str,
  status: z.enum(['draft', 'published']).optional(),
  narrow: bool,
  labels: ids,
  issueIds: ids,
  projectIds: ids,
  message: str,
};
export const docsBodies = {
  createPage: z.object({ spaceId: needed, ...pageFields, title: needed }).passthrough(),
  updatePage: z.object({ ...pageFields, locked: bool, baseVersion: num }).passthrough(),
  movePage: z.object({ spaceId: id, parentId: id.nullable(), index: num }).passthrough(),
};

const accountFields = {
  type: str,
  size: str,
  domain: str,
  industry: str,
  website: str,
  phone: str,
  ownerId: id,
  notes: str,
  tags: ids,
  billingAddress: str,
  billingPostalCode: str,
  billingCity: str,
  billingState: str,
  billingCountry: str,
  taxId: str,
  taxIdConfirmed: bool,
  billingEmail: str,
  billingCc: ids,
  customerOrgId: id,
  billingTaxRuleId: id,
  billingCurrency: str,
};
const contactFields = {
  accountId: id,
  title: str,
  department: str,
  email: str,
  phone: str,
  linkedIn: str,
  isPrimary: bool,
  marketingConsent: bool,
  customerOrgId: id,
};
const leadFields = {
  source: str,
  status: str,
  assigneeId: id,
  accountId: id,
  customerOrgId: id,
  campaignId: id,
  contactName: str,
  contactEmail: str,
  contactPhone: str,
  jobTitle: str,
  companyName: str,
  website: str,
  industry: str,
  country: str,
  region: str,
  territoryId: id,
  techStack: ids,
  competitor: str,
  notes: str,
  disqualifyReason: str,
  currency: str,
  estimatedBudget: num,
  ndaRequired: bool,
  rfpReceived: bool,
  nextFollowUpAt: day,
  companySize: str,
  timeline: str,
  decisionRole: str,
};
const dealLine = z.object({ description: str, quantity: num, unitPrice: num, productId: id }).passthrough();
const dealFields = {
  value: num,
  currency: str,
  pipelineId: id,
  stageId: id,
  accountId: id,
  contactId: id,
  ownerId: id,
  territoryId: id,
  expectedCloseDate: day,
  probability: num,
  lineItems: z.array(dealLine).optional(),
  customerOrgId: id,
  winReason: str,
  lossReason: str,
  competitorNotes: str,
};

export const crmBodies = {
  createAccount: z.object({ name: needed, ...accountFields }).passthrough(),
  updateAccount: z.object({ name: str, ...accountFields }).passthrough(),
  createContact: z.object({ name: needed, ...contactFields }).passthrough(),
  updateContact: z.object({ name: str, ...contactFields }).passthrough(),
  createLead: z.object({ title: needed, ...leadFields, ignoreDuplicates: bool }).passthrough(),
  updateLead: z.object({ title: str, ...leadFields }).passthrough(),
  createDeal: z.object({ title: needed, ...dealFields }).passthrough(),
  updateDeal: z.object({ title: str, ...dealFields }).passthrough(),
  addQuoteLines: z.object({ lines: z.array(z.object({ description: needed, section: str, category: str, quantity: num, unit: str, unitPrice: num, billingType: str, taxRate: num, discountPercent: num, skill: str, hours: num }).passthrough()).optional(), at: num }).passthrough(),
  changeQuoteLine: z.object({ description: str, section: str, category: str, quantity: num, unit: str, unitPrice: num, billingType: str, taxRate: num, discountPercent: num, skill: str, hours: num }).passthrough(),
  duplicateQuote: z.object({ issueDate: needed, validUntil: day, hourlyRate: num, title: str }).passthrough(),
};

const invoiceLine = z
  .object({
    description: needed,
    quantity: num,
    unit: str,
    unitPrice: num,
    discountPercent: num,
    taxRate: num,
    taxRuleId: id,
    hsnSac: str,
    category: str,
    billingType: str,
    periodStart: day,
    periodEnd: day,
  })
  .passthrough();
const invoiceFields = {
  accountId: id,
  customerOrgId: id,
  contractId: id,
  projectId: id,
  currency: str,
  issueDate: day,
  dueDate: day,
  paymentTerms: str,
  taxCode: str,
  status: str,
  notes: str,
  lines: z.array(invoiceLine).optional(),
  amountPaid: num,
  poNumber: str,
  servicePeriodStart: day,
  servicePeriodEnd: day,
};

export const billingBodies = {
  createInvoice: z.object({ ...invoiceFields, number: str, workLogIds: ids }).passthrough(),
  updateInvoice: z.object({ ...invoiceFields, voidReason: str }).passthrough(),
};

const employeeFields = {
  email: str,
  phone: str,
  whatsappPhone: str,
  department: str,
  designation: str,
  level: str,
  managerId: id,
  mentorId: id,
  employmentType: str,
  status: str,
  location: str,
  employeeCode: str,
  joinedDate: day,
  probationEndDate: day,
  exitDate: day,
  noticePeriodDays: num,
  annualCtc: num,
  hourlyCostRate: num,
  currency: str,
  payChangeReason: str,
  leaveBalanceDays: num,
  notes: str,
  userId: id,
};

export const hrmsBodies = {
  createEmployee: z.object({ name: needed, ...employeeFields }).passthrough(),
  updateEmployee: z.object({ name: str, ...employeeFields, payEffectiveDate: day }).passthrough(),
};
