/** AUT-448: GSTR-1 sections, HSN split, credit notes, Table 13 and GSTR-3B from one month's documents. */
import { B2CL_LIMIT, buildGstReturns, gstDate, gstPeriod, nearestRate, splitTax, uqcOf, type GstInvoiceIn } from './gstReturns';

const seller = { gstin: '32AAACA1234A1Z5', stateCode: '32' };
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const line = (net: number, rate: number, hsn = '998314', extra: Partial<GstInvoiceIn['lines'][number]> = {}) => ({ net, tax: (net * rate) / 100, rate, hsn, description: 'Support', quantity: 1, ...extra });
const inv = (o: Partial<GstInvoiceIn> & { number: string }): GstInvoiceIn => ({
  id: o.number,
  date: d('2026-12-05'),
  value: 0,
  rate: 1,
  buyer: { name: 'Buyer', gstin: null, gstinOk: false, stateCode: '32', country: 'IN' },
  lines: [],
  ...o,
});

describe('GST returns (AUT-448)', () => {
  it('formats dates, periods, units and rates the way the portal wants them', () => {
    expect(gstDate(d('2026-12-05'))).toBe('05-12-2026');
    expect(gstPeriod('2026-12')).toBe('122026');
    expect(uqcOf('kg')).toBe('KGS');
    expect(uqcOf('hour')).toBe('OTH');
    expect(uqcOf('')).toBe('NA');
    expect(nearestRate(1000, 179.9)).toBe(18);
    expect(splitTax(180, 1000, false)).toMatchObject({ camt: 90, samt: 90, iamt: 0 });
    expect(splitTax(180, 1000, true)).toMatchObject({ iamt: 180, camt: 0 });
    expect(splitTax(36, 200, false, [{ name: 'CGST', amount: 9 }, { name: 'SGST', amount: 9 }])).toMatchObject({ camt: 18, samt: 18 });
  });

  it('puts each invoice in B2B, B2CL, B2CS or exports, and splits the tax by place of supply', () => {
    const out = buildGstReturns({
      period: '2026-12',
      seller,
      cancelledInvoiceNumbers: ['INV-0004'],
      creditNotes: [],
      bills: [],
      invoices: [
        // Registered buyer in Karnataka: B2B, inter-State, IGST.
        inv({ number: 'INV-0001', value: 11800, buyer: { name: 'Acme', gstin: '29AABCU9603R1ZM', gstinOk: true, stateCode: '29', country: 'IN' }, lines: [line(10000, 18)] }),
        // Unregistered in Tamil Nadu above ₹1 lakh: B2CL.
        inv({ number: 'INV-0002', value: 236000, buyer: { name: 'Ravi', gstin: null, gstinOk: false, stateCode: '33', country: 'IN' }, lines: [line(200000, 18)] }),
        // Unregistered in Kerala (own state): B2CS, CGST and SGST.
        inv({ number: 'INV-0003', value: 1180, lines: [line(1000, 18)] }),
        // Export of services, no tax: WOPAY.
        inv({ number: 'INV-0005', value: 5000, buyer: { name: 'US Co', gstin: null, gstinOk: false, stateCode: null, country: 'US' }, lines: [line(5000, 0)] }),
      ],
    });
    const j = out.gstr1 as Record<string, any>;
    expect(j).toMatchObject({ gstin: seller.gstin, fp: '122026' });
    expect(j.b2b).toEqual([
      { ctin: '29AABCU9603R1ZM', inv: [{ inum: 'INV-0001', idt: '05-12-2026', val: 11800, pos: '29', rchrg: 'N', inv_typ: 'R', itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, iamt: 1800, camt: 0, samt: 0, csamt: 0 } }] }] },
    ]);
    expect(j.b2cl[0]).toMatchObject({ pos: '33', inv: [{ inum: 'INV-0002', val: 236000 }] });
    expect(j.b2cs).toEqual([{ sply_ty: 'INTRA', pos: '32', typ: 'OE', rt: 18, txval: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 }]);
    expect(j.exp).toEqual([{ exp_typ: 'WOPAY', inv: [{ inum: 'INV-0005', idt: '05-12-2026', val: 5000, itms: [{ txval: 5000, rt: 0, iamt: 0, csamt: 0 }] }] }]);
    // Table 12: B2B and B2C apart; Table 13 counts the voided invoice as cancelled.
    expect(j.hsn.hsn_b2b).toEqual([{ num: 1, hsn_sc: '998314', desc: 'Support', uqc: 'NA', qty: 0, rt: 18, txval: 10000, iamt: 1800, camt: 0, samt: 0, csamt: 0 }]);
    expect(j.hsn.hsn_b2c.map((r: { rt: number; txval: number }) => [r.rt, r.txval])).toEqual([[0, 5000], [18, 201000]]);
    expect(j.doc_issue.doc_det[0]).toMatchObject({ doc_num: 1, docs: [{ from: 'INV-0001', to: 'INV-0005', totnum: 5, cancel: 1, net_issue: 4 }] });
    // GSTR-3B: taxable outward, zero-rated exports, and inter-State supplies to unregistered buyers by state.
    const b = out.gstr3b;
    expect(b.sup_details.osup_det).toEqual({ txval: 211000, iamt: 37800, camt: 90, samt: 90, csamt: 0 });
    expect(b.sup_details.osup_zero).toEqual({ txval: 5000, iamt: 0, csamt: 0 });
    expect(b.inter_sup.unreg_details).toEqual([{ pos: '33', txval: 200000, iamt: 36000 }]);
    expect(out.counts).toMatchObject({ b2b: 1, b2cl: 1, b2cs: 1, exp: 1 });
    expect(out.totals.outputTax).toBe(37980);
  });

  it('uses the ₹1 lakh line for B2CL: exactly ₹1 lakh stays in B2CS', () => {
    const out = buildGstReturns({
      period: '2026-12',
      seller,
      cancelledInvoiceNumbers: [],
      creditNotes: [],
      bills: [],
      invoices: [inv({ number: 'A1', value: B2CL_LIMIT, buyer: { gstin: null, gstinOk: false, stateCode: '27', country: 'IN' }, lines: [line(84745.76, 18)] })],
    });
    expect((out.gstr1 as Record<string, unknown>).b2cl).toBeUndefined();
    expect((out.gstr1 as Record<string, any>).b2cs[0]).toMatchObject({ sply_ty: 'INTER', pos: '27' });
  });

  it('lists what would stop the return, and converts other currencies', () => {
    const out = buildGstReturns({
      period: '2026-12',
      seller: { gstin: null, stateCode: '32' },
      cancelledInvoiceNumbers: [],
      creditNotes: [],
      bills: [{ id: 'b1', number: 'BILL-1', date: d('2026-12-02'), rate: 1, vendor: { gstin: null, gstinOk: false }, lines: [{ net: 100, tax: 18, rate: 18 }] }],
      invoices: [
        inv({ number: 'X1', value: 100, rate: 83, buyer: { name: 'Bad', gstin: '29ABC', gstinOk: false, stateCode: null, country: 'IN' }, lines: [line(100, 18, '')] }),
        inv({ number: 'X2', value: 118, buyer: { gstin: null, gstinOk: false, stateCode: '29', country: 'IN' }, lines: [line(100, 18, '99')] }),
      ],
    });
    expect(out.problems.map((p) => p.kind).sort()).toEqual(['bad_buyer_gstin', 'bill_no_vendor_gstin', 'no_hsn', 'no_place_of_supply', 'no_seller_gstin', 'short_hsn']);
    // $100 at ₹83 is ₹8,300, counted in the seller's own state because it has no place of supply.
    expect((out.gstr1 as Record<string, any>).b2cs.find((r: { txval: number }) => r.txval === 8300)).toMatchObject({ pos: '32', sply_ty: 'INTRA' });
    expect(out.gstr3b.itc_elg.itc_net).toEqual({ iamt: 0, camt: 0, samt: 0, csamt: 0 });
  });

  it('reports credit notes: registered in CDNR, large B2C in CDNUR, small ones off B2CS, and net of HSN', () => {
    const reg = inv({ number: 'INV-1', value: 11800, buyer: { gstin: '32AAACB1234B1Z1', gstinOk: true, stateCode: '32', country: 'IN' }, lines: [line(10000, 18)] });
    const small = inv({ number: 'INV-2', value: 1180, lines: [line(1000, 18)] });
    const large = inv({ number: 'INV-3', value: 236000, buyer: { gstin: null, gstinOk: false, stateCode: '33', country: 'IN' }, lines: [line(200000, 18)] });
    const out = buildGstReturns({
      period: '2026-12',
      seller,
      cancelledInvoiceNumbers: [],
      invoices: [reg, small, large],
      bills: [{ id: 'b', number: 'B-1', date: d('2026-12-03'), rate: 1, vendor: { gstin: '29AABCU9603R1ZM', gstinOk: true }, lines: [{ net: 1000, tax: 180, rate: 18 }] }],
      creditNotes: [
        { id: 'c1', number: 'CN-1', date: d('2026-12-20'), amount: 1180, tax: 180, rate: 1, invoice: reg },
        { id: 'c2', number: 'CN-2', date: d('2026-12-21'), amount: 590, tax: 90, rate: 1, invoice: small },
        { id: 'c3', number: 'CN-3', date: d('2026-12-22'), amount: 11800, tax: 1800, rate: 1, invoice: large },
      ],
    });
    const j = out.gstr1 as Record<string, any>;
    expect(j.cdnr).toEqual([
      { ctin: '32AAACB1234B1Z1', nt: [{ ntty: 'C', nt_num: 'CN-1', nt_dt: '20-12-2026', val: 1180, pos: '32', rchrg: 'N', inv_typ: 'R', itms: [{ num: 1, itm_det: { rt: 18, txval: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 } }] }] },
    ]);
    expect(j.cdnur).toEqual([{ typ: 'B2CL', ntty: 'C', nt_num: 'CN-3', nt_dt: '22-12-2026', val: 11800, pos: '33', itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, iamt: 1800, camt: 0, samt: 0, csamt: 0 } }] }]);
    expect(j.b2cs).toEqual([{ sply_ty: 'INTRA', pos: '32', typ: 'OE', rt: 18, txval: 500, iamt: 0, camt: 45, samt: 45, csamt: 0 }]);
    expect(j.hsn.hsn_b2b[0]).toMatchObject({ txval: 9000, camt: 810, samt: 810 });
    expect(j.doc_issue.doc_det[1]).toMatchObject({ doc_num: 5, docs: [{ from: 'CN-1', to: 'CN-3', totnum: 3, cancel: 0 }] });
    expect(out.gstr3b.sup_details.osup_det).toMatchObject({ txval: 211000 - 11500, iamt: 36000 - 1800, camt: 900 + 90 - 90 - 45 });
    // Input tax from a Karnataka supplier to a Kerala company is IGST.
    expect(out.gstr3b.itc_elg.itc_avl.find((r) => r.ty === 'OTH')).toEqual({ ty: 'OTH', iamt: 180, camt: 0, samt: 0, csamt: 0 });
  });
});
