import { billMatchExceptions, linkBillLines, lineReceivedQty, poTaxRate, remainingBillLines } from './poBillMatch';
import { assetCategoryFor, assertValidPoTransition, lineProvision } from './procurement.service';

const po = (over: Record<string, unknown> = {}) =>
  ({
    _id: 'po1',
    poNumber: 'PO-0001',
    status: 'ordered',
    currency: 'INR',
    taxRate: 18,
    subtotal: 1000,
    taxTotal: 180,
    total: 1180,
    lines: [
      { description: 'Laptop', quantity: 2, unitPrice: 400, amount: 800 },
      { description: 'Setup', quantity: 1, unitPrice: 200, amount: 200 },
    ],
    ...over,
  }) as never;
const none = { total: 0, lines: new Map<number, { qty: number; amount: number }>() };
const line = (description: string, quantity: number, unitPrice: number, taxRate = 18, purchaseOrderLine?: number) => ({
  description,
  quantity,
  unitPrice,
  taxRate,
  amount: Math.round(quantity * unitPrice * (1 + taxRate / 100) * 100) / 100,
  ...(purchaseOrderLine !== undefined ? { purchaseOrderLine } : {}),
});

describe('bills checked against their purchase order (AUT-198)', () => {
  it('ties bill lines to PO lines by index or description, and refuses an index the PO lacks', () => {
    const linked = linkBillLines(po(), [line('laptop ', 1, 400), line('Freight', 1, 50), line('x', 1, 200, 18, 1)]);
    expect(linked.map((l) => l.purchaseOrderLine)).toEqual([0, undefined, 1]);
    expect(() => linkBillLines(po(), [line('x', 1, 1, 18, 5)])).toThrow(/doesn't have/);
  });

  it('passes a bill for what was ordered and flags more quantity, a higher price or a higher total', () => {
    const ordered = { basis: 'ordered' as const, tolerancePercent: 0 };
    expect(billMatchExceptions(po(), ordered, none, linkBillLines(po(), [line('Laptop', 2, 400), line('Setup', 1, 200)]))).toEqual([]);
    expect(billMatchExceptions(po(), ordered, none, linkBillLines(po(), [line('Laptop', 3, 400)])).join()).toMatch(/Laptop: 3 billed, 2 ordered/);
    expect(billMatchExceptions(po(), ordered, none, linkBillLines(po(), [line('Laptop', 2, 450)])).join()).toMatch(/900 billed before tax, 800 ordered/);
    // A line the PO doesn't have still counts toward the total.
    expect(billMatchExceptions(po(), ordered, none, [line('Freight', 1, 1100)]).join()).toMatch(/more than the 1180 ordered/);
    // What other bills already billed counts too.
    const already = { total: 944, lines: new Map([[0, { qty: 2, amount: 800 }]]) };
    expect(billMatchExceptions(po(), ordered, already, linkBillLines(po(), [line('Laptop', 1, 400)])).join()).toMatch(/Laptop: 3 billed, 2 ordered/);
  });

  it('matches to what was received, within the tolerance', () => {
    const p = po({ status: 'partially_received', lines: [{ description: 'Laptop', quantity: 10, unitPrice: 100, amount: 1000, receivedQty: 4 }], subtotal: 1000, taxTotal: 180, total: 1180 });
    const received = { basis: 'received' as const, tolerancePercent: 0 };
    expect(billMatchExceptions(p, received, none, linkBillLines(p, [line('Laptop', 4, 100)]))).toEqual([]);
    expect(billMatchExceptions(p, received, none, linkBillLines(p, [line('Laptop', 5, 100)])).join()).toMatch(/5 billed, 4 received/);
    expect(billMatchExceptions(p, { basis: 'received', tolerancePercent: 25 }, none, linkBillLines(p, [line('Laptop', 5, 100)]))).toEqual([]);
  });

  it('copies what is still to bill with the PO tax, and works out the tax of older POs', () => {
    const already = { total: 472, lines: new Map([[0, { qty: 1, amount: 400 }]]) };
    expect(remainingBillLines(po(), { basis: 'ordered' }, already)).toEqual([
      { description: 'Laptop', quantity: 1, unitPrice: 400, taxRate: 18, purchaseOrderLine: 0 },
      { description: 'Setup', quantity: 1, unitPrice: 200, taxRate: 18, purchaseOrderLine: 1 },
    ]);
    expect(poTaxRate({ subtotal: 1000, taxTotal: 50 })).toBe(5);
    expect(poTaxRate({ taxRate: 0, subtotal: 1000, taxTotal: 50 })).toBe(0);
  });
});

describe('receiving goods line by line (AUT-199)', () => {
  it('counts lines of POs received before receipts as fully received', () => {
    expect(lineReceivedQty({ status: 'received' }, { quantity: 3 })).toBe(3);
    expect(lineReceivedQty({ status: 'ordered' }, { quantity: 3 })).toBe(0);
    expect(lineReceivedQty({ status: 'partially_received' }, { quantity: 3, receivedQty: 1 })).toBe(1);
  });

  it('makes assets only for goods: services never, software as licences, a line can choose', () => {
    expect(lineProvision('hardware', {})).toBe('asset');
    expect(lineProvision('software', {})).toBe('license');
    expect(lineProvision('subscription', {})).toBe('license');
    expect(lineProvision('services', {})).toBe('none');
    expect(lineProvision('services', { provision: 'asset' })).toBe('none');
    expect(lineProvision('other', {})).toBe('none');
    expect(lineProvision('other', { provision: 'asset' })).toBe('asset');
    expect(lineProvision('hardware', { provision: 'none' })).toBe('none');
  });

  it('picks the asset category from the line, else from its description', () => {
    expect(assetCategoryFor({ description: 'Dell Latitude laptop' })).toBe('laptop');
    expect(assetCategoryFor({ description: '27" Monitor' })).toBe('peripheral');
    expect(assetCategoryFor({ description: 'Cisco switch 24 port' })).toBe('network');
    expect(assetCategoryFor({ description: 'Office chair' })).toBe('other');
    expect(assetCategoryFor({ description: 'Office chair', assetCategory: 'peripheral' })).toBe('peripheral');
  });

  it('reaches partly received from ordered, and received from partly received', () => {
    expect(assertValidPoTransition('ordered', 'partially_received')).toBe('partially_received');
    expect(assertValidPoTransition('partially_received', 'received')).toBe('received');
    expect(() => assertValidPoTransition('approved', 'partially_received')).toThrow(/Cannot transition/);
  });
});
