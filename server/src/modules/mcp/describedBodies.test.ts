/** AUT-369: the main write routes whose services check the body themselves still show their fields in api_endpoints. */
import { apiCatalog, describeInputs } from './apiCatalog';

const body = (method: string, path: string) => {
  const e = apiCatalog().find((x) => x.method === method && x.path === path);
  expect(e).toBeDefined();
  return describeInputs(e!)?.body;
};

it.each([
  ['POST', '/docs/pages', { spaceId: 'string (required)', title: 'string (required)', status: 'one of draft, published' }],
  ['PATCH', '/docs/pages/:id', { content: 'string', baseVersion: 'number' }],
  ['POST', '/docs/pages/:id/move', { parentId: 'string', index: 'number' }],
  ['POST', '/crm/accounts', { name: 'string (required)', taxId: 'string', billingCountry: 'string' }],
  ['PATCH', '/crm/accounts/:id', { name: 'string' }],
  ['POST', '/crm/contacts', { name: 'string (required)', email: 'string' }],
  ['PATCH', '/crm/contacts/:id', { isPrimary: 'boolean' }],
  ['POST', '/crm/leads', { title: 'string (required)', contactEmail: 'string', ignoreDuplicates: 'boolean' }],
  ['PATCH', '/crm/leads/:id', { status: 'string' }],
  ['POST', '/crm/deals', { title: 'string (required)', value: 'number', lineItems: expect.stringMatching(/^list of \{/) }],
  ['PATCH', '/crm/deals/:id', { lossReason: 'string' }],
  ['POST', '/billing/invoices', { lines: expect.stringMatching(/^list of \{ description: string \(required\)/), dueDate: 'string' }],
  ['PATCH', '/billing/invoices/:id', { voidReason: 'string' }],
  ['POST', '/hrms/employees', { name: 'string (required)', joinedDate: 'string' }],
  ['PATCH', '/hrms/employees/:id', { payEffectiveDate: 'string' }],
])('%s %s shows its fields', (method, path, fields) => {
  expect(body(method, path)).toEqual(expect.objectContaining(fields));
});
