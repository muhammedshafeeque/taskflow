/**
 * AUT-448: GSTR-1 and GSTR-3B figures for one month, worked out from the invoices, credit notes and bills, and the
 * JSON files the GST portal's offline tool takes. This file only does the sums, so it can be tested on its own;
 * gstReturns.service.ts loads the documents.
 *
 * Rules as checked on 2027-01-02 against the GST portal's own pages:
 * - Rule 59(4) CGST Rules, amended by Notification 12/2024-CT: from August 2024, inter-State supplies to
 *   unregistered persons are listed invoice by invoice (B2CL) when the invoice value is more than ₹1,00,000;
 *   smaller ones and all intra-State ones go in B2CS, by place of supply and rate.
 * - GSTN release notes of 23 January 2025: from the February 2025 period, Table 12 (HSN summary) is split into
 *   B2B and B2C supplies, as `hsn_b2b` and `hsn_b2c`. Tables 12 and 13 can't be left empty when supplies are shown.
 * - Amounts are in rupees, dates are DD-MM-YYYY and the period is MMYYYY.
 */

/** Invoice value above which an inter-State supply to an unregistered person is listed on its own (B2CL). */
export const B2CL_LIMIT = 100_000;
/** GST rates the portal offers, for telling a credit note's rate from its tax. */
const STANDARD_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];
/** The offline tool's file version, as its JSON files carry it. */
export const GSTR1_VERSION = 'GST3.2.4';

export type GstProblemKind =
  | 'no_seller_gstin'
  | 'bad_buyer_gstin'
  | 'no_place_of_supply'
  | 'no_hsn'
  | 'short_hsn'
  | 'no_rate'
  | 'bill_no_vendor_gstin';

export type GstProblem = { kind: GstProblemKind; document: 'invoice' | 'credit_note' | 'bill' | 'company'; id?: string; number?: string; message: string };

export type GstLineIn = { net: number; tax: number; rate: number; hsn?: string | null; unit?: string | null; quantity?: number | null; description?: string | null; components?: Array<{ name: string; amount: number }> | null };

export type GstInvoiceIn = {
  id: string;
  number: string;
  date: Date;
  /** Invoice value in rupees, tax included. */
  value: number;
  /** Rupees for one unit of the invoice's currency. */
  rate: number;
  buyer: { name?: string; gstin?: string | null; gstinOk: boolean; stateCode?: string | null; country?: string | null };
  lines: GstLineIn[];
};

export type GstCreditNoteIn = { id: string; number: string; date: Date; amount: number; tax: number; rate: number; invoice: GstInvoiceIn | null };

export type GstBillIn = { id: string; number: string; date: Date; rate: number; vendor: { gstin?: string | null; gstinOk: boolean }; lines: Array<{ net: number; tax: number; rate: number }> };

type Tax = { txval: number; iamt: number; camt: number; samt: number; csamt: number };
const zero = (): Tax => ({ txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 });
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const add = (a: Tax, b: Tax, sign = 1) => {
  a.txval += sign * b.txval;
  a.iamt += sign * b.iamt;
  a.camt += sign * b.camt;
  a.samt += sign * b.samt;
  a.csamt += sign * b.csamt;
  return a;
};
const rounded = (t: Tax): Tax => ({ txval: r2(t.txval), iamt: r2(t.iamt), camt: r2(t.camt), samt: r2(t.samt), csamt: r2(t.csamt) });

export function gstDate(d: Date): string {
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getUTCFullYear()}`;
}

/** "2026-12" → "122026". */
export function gstPeriod(period: string): string {
  const [y, m] = period.split('-');
  return `${m}${y}`;
}

/** The rate a credit note's tax works out to, moved to the nearest rate the portal offers. */
export function nearestRate(net: number, tax: number): number {
  if (!net || tax <= 0) return 0;
  const raw = (tax / net) * 100;
  return STANDARD_RATES.reduce((best, r) => (Math.abs(r - raw) < Math.abs(best - raw) ? r : best), 0);
}

/**
 * A line's tax split into IGST, CGST, SGST and cess, in rupees. The tax rule's parts are used when they are named
 * that way; otherwise an inter-State supply is all IGST and an intra-State one half CGST and half SGST (or UTGST).
 */
export function splitTax(tax: number, net: number, inter: boolean, components?: Array<{ name: string; amount: number }> | null): Tax {
  const t = zero();
  t.txval = net;
  const named = (components ?? []).filter((c) => /igst|cgst|sgst|utgst|cess/i.test(c.name));
  if (named.length) {
    const sum = named.reduce((s, c) => s + (c.amount || 0), 0);
    // Parts in the invoice's currency are scaled to the rupee tax passed in.
    const k = sum ? tax / sum : 0;
    for (const c of named) {
      const a = (c.amount || 0) * k;
      if (/cess/i.test(c.name)) t.csamt += a;
      else if (/igst/i.test(c.name)) t.iamt += a;
      else if (/cgst/i.test(c.name)) t.camt += a;
      else t.samt += a;
    }
    return t;
  }
  if (inter) t.iamt = tax;
  else {
    t.camt = tax / 2;
    t.samt = tax / 2;
  }
  return t;
}

/** A unit of quantity as the portal's UQC list names it. Services have none. */
export function uqcOf(unit?: string | null): string {
  const u = String(unit ?? '').trim().toLowerCase();
  const map: Record<string, string> = {
    nos: 'NOS', no: 'NOS', number: 'NOS', piece: 'PCS', pieces: 'PCS', pcs: 'PCS', unit: 'UNT', units: 'UNT', each: 'NOS',
    kg: 'KGS', kgs: 'KGS', kilogram: 'KGS', g: 'GMS', gram: 'GMS', gms: 'GMS', tonne: 'TON', ton: 'TON', quintal: 'QTL',
    l: 'LTR', litre: 'LTR', liter: 'LTR', ltr: 'LTR', ml: 'MLT', m: 'MTR', metre: 'MTR', meter: 'MTR', mtr: 'MTR',
    box: 'BOX', boxes: 'BOX', bag: 'BAG', bottle: 'BTL', pack: 'PAC', packet: 'PAC', dozen: 'DOZ', set: 'SET', pair: 'PRS',
    sqm: 'SQM', sqft: 'SQF', cm: 'CMS', roll: 'ROL', carton: 'CTN', can: 'CAN', drum: 'DRM',
  };
  return map[u] ?? (u ? 'OTH' : 'NA');
}

const isService = (hsn?: string | null) => /^99/.test(String(hsn ?? ''));

type Classified = {
  inv: GstInvoiceIn;
  pos: string;
  inter: boolean;
  section: 'b2b' | 'b2cl' | 'b2cs' | 'exp';
  /** Taxable items by rate, in rupees. Rate-0 lines of domestic supplies go to nil instead. */
  byRate: Map<number, Tax>;
  nil: number;
  value: number;
};

export type GstReturnsInput = {
  period: string;
  seller: { gstin: string | null; stateCode: string | null };
  invoices: GstInvoiceIn[];
  /** Voided invoices in the period, counted as cancelled in Table 13. */
  cancelledInvoiceNumbers: string[];
  creditNotes: GstCreditNoteIn[];
  bills: GstBillIn[];
};

export function buildGstReturns(input: GstReturnsInput) {
  const problems: GstProblem[] = [];
  const seller = input.seller;
  const sellerState = seller.stateCode ?? (seller.gstin ? seller.gstin.slice(0, 2) : null);
  if (!seller.gstin) problems.push({ kind: 'no_seller_gstin', document: 'company', message: "The company has no GSTIN. Add it to the company's tax registrations." });

  const classify = (inv: GstInvoiceIn, note = true): Classified => {
    const exportSale = !!inv.buyer.country && inv.buyer.country.toUpperCase() !== 'IN';
    const registered = !exportSale && inv.buyer.gstinOk && !!inv.buyer.gstin;
    if (note && !exportSale && inv.buyer.gstin && !inv.buyer.gstinOk) {
      problems.push({ kind: 'bad_buyer_gstin', document: 'invoice', id: inv.id, number: inv.number, message: `${inv.buyer.name ?? 'The customer'}'s GSTIN ${inv.buyer.gstin} isn't a valid GSTIN, so this invoice is counted as a sale to an unregistered buyer.` });
    }
    let pos = exportSale ? '96' : registered ? inv.buyer.gstin!.slice(0, 2) : inv.buyer.stateCode ?? '';
    if (!pos) {
      if (note) problems.push({ kind: 'no_place_of_supply', document: 'invoice', id: inv.id, number: inv.number, message: `No place of supply: ${inv.buyer.name ?? 'the customer'} has no GSTIN and no state. It is counted as a sale in your own state.` });
      pos = sellerState ?? '';
    }
    const inter = exportSale || (!!sellerState && pos !== sellerState);
    const byRate = new Map<number, Tax>();
    let nil = 0;
    for (const [i, l] of inv.lines.entries()) {
      const net = l.net * inv.rate;
      const tax = l.tax * inv.rate;
      if (note) {
        const hsn = String(l.hsn ?? '').trim();
        if (!hsn) problems.push({ kind: 'no_hsn', document: 'invoice', id: inv.id, number: inv.number, message: `Line ${i + 1} (${l.description || 'no description'}) has no HSN or SAC code.` });
        else if (hsn.replace(/\D/g, '').length < 4) problems.push({ kind: 'short_hsn', document: 'invoice', id: inv.id, number: inv.number, message: `Line ${i + 1} has the HSN or SAC code ${hsn}, which is shorter than 4 digits. 6 digits are needed when the turnover was over ₹5 crore.` });
      }
      if (!exportSale && !l.rate) {
        nil += net;
        continue;
      }
      const t = byRate.get(l.rate) ?? zero();
      add(t, splitTax(tax, net, inter, l.components));
      byRate.set(l.rate, t);
    }
    const value = inv.value * inv.rate;
    const section = exportSale ? 'exp' : registered ? 'b2b' : inter && value > B2CL_LIMIT ? 'b2cl' : 'b2cs';
    return { inv, pos, inter, section, byRate, nil, value };
  };

  const classified = input.invoices.map((i) => classify(i));
  const items = (byRate: Map<number, Tax>, exp = false) =>
    [...byRate.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rt, t], idx) => {
        const v = rounded(t);
        return exp ? { txval: v.txval, rt, iamt: v.iamt, csamt: v.csamt } : { num: idx + 1, itm_det: { rt, txval: v.txval, iamt: v.iamt, camt: v.camt, samt: v.samt, csamt: v.csamt } };
      });
  const invRow = (c: Classified) => ({ inum: c.inv.number, idt: gstDate(c.inv.date), val: r2(c.value), pos: c.pos, rchrg: 'N', inv_typ: 'R', itms: items(c.byRate) });

  // B2B: by customer GSTIN.
  const b2bBy = new Map<string, ReturnType<typeof invRow>[]>();
  for (const c of classified.filter((x) => x.section === 'b2b' && x.byRate.size)) {
    const list = b2bBy.get(c.inv.buyer.gstin!) ?? [];
    list.push(invRow(c));
    b2bBy.set(c.inv.buyer.gstin!, list);
  }
  const b2b = [...b2bBy.entries()].map(([ctin, inv]) => ({ ctin, inv }));

  // B2CL: by place of supply.
  const b2clBy = new Map<string, Array<{ inum: string; idt: string; val: number; itms: ReturnType<typeof items> }>>();
  for (const c of classified.filter((x) => x.section === 'b2cl' && x.byRate.size)) {
    const list = b2clBy.get(c.pos) ?? [];
    list.push({ inum: c.inv.number, idt: gstDate(c.inv.date), val: r2(c.value), itms: items(c.byRate) });
    b2clBy.set(c.pos, list);
  }
  const b2cl = [...b2clBy.entries()].map(([pos, inv]) => ({ pos, inv }));

  // B2CS: totals by place of supply and rate, net of credit notes.
  const b2csBy = new Map<string, { pos: string; rt: number; inter: boolean; t: Tax }>();
  const b2csAdd = (pos: string, rt: number, inter: boolean, t: Tax, sign = 1) => {
    const key = `${pos}|${rt}`;
    const row = b2csBy.get(key) ?? { pos, rt, inter, t: zero() };
    add(row.t, t, sign);
    b2csBy.set(key, row);
  };
  for (const c of classified.filter((x) => x.section === 'b2cs')) for (const [rt, t] of c.byRate) b2csAdd(c.pos, rt, c.inter, t);

  // Exports, with or without tax paid.
  const expBy = new Map<'WPAY' | 'WOPAY', Array<{ inum: string; idt: string; val: number; itms: ReturnType<typeof items> }>>();
  for (const c of classified.filter((x) => x.section === 'exp')) {
    const paid = [...c.byRate.values()].some((t) => t.iamt > 0);
    const key = paid ? 'WPAY' : 'WOPAY';
    const list = expBy.get(key) ?? [];
    list.push({ inum: c.inv.number, idt: gstDate(c.inv.date), val: r2(c.value), itms: items(c.byRate, true) });
    expBy.set(key, list);
  }
  const exp = [...expBy.entries()].map(([exp_typ, inv]) => ({ exp_typ, inv }));

  // Nil rated and exempt supplies (rate 0), by kind.
  const nilBy: Record<string, number> = {};
  for (const c of classified) {
    if (!c.nil) continue;
    const reg = c.section === 'b2b';
    const key = `${c.inter ? 'INTR' : 'INTRA'}${reg ? 'B2B' : 'B2C'}`;
    nilBy[key] = (nilBy[key] ?? 0) + c.nil;
  }

  // HSN summary, split into supplies to registered and unregistered buyers.
  type HsnRow = { hsn_sc: string; desc: string; uqc: string; qty: number; rt: number; t: Tax };
  const hsnB2b = new Map<string, HsnRow>();
  const hsnB2c = new Map<string, HsnRow>();
  const hsnAdd = (c: Classified, l: GstLineIn, scale: number, sign = 1) => {
    if (!c.inv.rate) return;
    const map = c.section === 'b2b' ? hsnB2b : hsnB2c;
    const hsn = String(l.hsn ?? '').replace(/\s/g, '');
    const uqc = isService(hsn) ? 'NA' : uqcOf(l.unit);
    const key = `${hsn}|${l.rate}|${uqc}`;
    const row = map.get(key) ?? { hsn_sc: hsn, desc: String(l.description ?? '').slice(0, 30), uqc, qty: 0, rt: l.rate, t: zero() };
    if (uqc !== 'NA' && sign > 0) row.qty += Number(l.quantity) || 0;
    add(row.t, splitTax(l.tax * c.inv.rate * scale, l.net * c.inv.rate * scale, c.inter, l.components), sign);
    map.set(key, row);
  };
  for (const c of classified) for (const l of c.inv.lines) hsnAdd(c, l, 1);

  // Credit notes: registered buyers in CDNR, large B2C and exports in CDNUR, the rest off B2CS.
  const cdnrBy = new Map<string, unknown[]>();
  const cdnur: unknown[] = [];
  const cnTotals = zero();
  for (const cn of input.creditNotes) {
    if (!cn.invoice) continue;
    const c = classify(cn.invoice, false);
    const net = (cn.amount - cn.tax) * cn.rate;
    const tax = cn.tax * cn.rate;
    const lineRates = [...new Set(cn.invoice.lines.map((l) => l.rate))];
    const rt = lineRates.length === 1 ? lineRates[0] : nearestRate(net, tax);
    const t = splitTax(tax, net, c.inter);
    add(cnTotals, t);
    const v = rounded(t);
    const itms = [{ num: 1, itm_det: { rt, txval: v.txval, iamt: v.iamt, camt: v.camt, samt: v.samt, csamt: v.csamt } }];
    const base = { ntty: 'C', nt_num: cn.number, nt_dt: gstDate(cn.date), val: r2(cn.amount * cn.rate) };
    if (c.section === 'b2b') {
      const list = cdnrBy.get(cn.invoice.buyer.gstin!) ?? [];
      list.push({ ...base, pos: c.pos, rchrg: 'N', inv_typ: 'R', itms });
      cdnrBy.set(cn.invoice.buyer.gstin!, list);
    } else if (c.section === 'b2cl' || c.section === 'exp') {
      const typ = c.section === 'b2cl' ? 'B2CL' : [...c.byRate.values()].some((x) => x.iamt > 0) ? 'EXPWP' : 'EXPWOP';
      cdnur.push({ typ, ...base, ...(typ === 'B2CL' ? { pos: c.pos } : {}), itms });
    } else {
      b2csAdd(c.pos, rt, c.inter, t, -1);
    }
    // Table 12 is net of credit notes: take the note off the invoice's HSN rows in proportion to their value.
    const invNet = cn.invoice.lines.reduce((s, l) => s + l.net, 0);
    if (invNet > 0) for (const l of cn.invoice.lines) hsnAdd(c, l, (cn.amount - cn.tax) / invNet, -1);
  }
  const cdnr = [...cdnrBy.entries()].map(([ctin, nt]) => ({ ctin, nt }));

  const b2cs = [...b2csBy.values()]
    .filter((r) => Math.abs(r.t.txval) > 0.004 || Math.abs(r.t.iamt + r.t.camt + r.t.samt) > 0.004)
    .sort((a, b) => a.pos.localeCompare(b.pos) || a.rt - b.rt)
    .map((r) => {
      const v = rounded(r.t);
      return { sply_ty: r.inter ? 'INTER' : 'INTRA', pos: r.pos, typ: 'OE', rt: r.rt, txval: v.txval, iamt: v.iamt, camt: v.camt, samt: v.samt, csamt: v.csamt };
    });

  const hsnList = (m: Map<string, HsnRow>) =>
    [...m.values()]
      .filter((r) => Math.abs(r.t.txval) > 0.004)
      .sort((a, b) => a.hsn_sc.localeCompare(b.hsn_sc) || a.rt - b.rt)
      .map((r, i) => {
        const v = rounded(r.t);
        return { num: i + 1, hsn_sc: r.hsn_sc, desc: r.desc, uqc: r.uqc, qty: r2(r.qty), rt: r.rt, txval: v.txval, iamt: v.iamt, camt: v.camt, samt: v.samt, csamt: v.csamt };
      });

  // Table 13: documents issued, by number series.
  const series = (numbers: string[], cancelled: string[] = []) => {
    const by = new Map<string, { nums: string[]; cancel: number }>();
    const prefix = (n: string) => n.replace(/\d+$/, '');
    for (const n of numbers) {
      const s = by.get(prefix(n)) ?? { nums: [], cancel: 0 };
      s.nums.push(n);
      by.set(prefix(n), s);
    }
    for (const n of cancelled) {
      const s = by.get(prefix(n)) ?? { nums: [], cancel: 0 };
      s.nums.push(n);
      s.cancel += 1;
      by.set(prefix(n), s);
    }
    const order = (a: string, b: string) => {
      const na = Number(a.match(/(\d+)$/)?.[1] ?? 0);
      const nb = Number(b.match(/(\d+)$/)?.[1] ?? 0);
      return na - nb || a.localeCompare(b);
    };
    return [...by.values()].map((s, i) => {
      const sorted = [...s.nums].sort(order);
      return { num: i + 1, from: sorted[0], to: sorted[sorted.length - 1], totnum: sorted.length, cancel: s.cancel, net_issue: sorted.length - s.cancel };
    });
  };
  const docDet: Array<{ doc_num: number; doc_typ: string; docs: ReturnType<typeof series> }> = [];
  const invDocs = series(input.invoices.map((i) => i.number), input.cancelledInvoiceNumbers);
  if (invDocs.length) docDet.push({ doc_num: 1, doc_typ: 'Invoices for outward supply', docs: invDocs });
  const cnDocs = series(input.creditNotes.map((c) => c.number));
  if (cnDocs.length) docDet.push({ doc_num: 5, doc_typ: 'Credit Note', docs: cnDocs });

  const fp = gstPeriod(input.period);
  const gstr1: Record<string, unknown> = { gstin: seller.gstin ?? '', fp, version: GSTR1_VERSION, hash: 'hash' };
  if (b2b.length) gstr1.b2b = b2b;
  if (b2cl.length) gstr1.b2cl = b2cl;
  if (b2cs.length) gstr1.b2cs = b2cs;
  if (exp.length) gstr1.exp = exp;
  if (cdnr.length) gstr1.cdnr = cdnr;
  if (cdnur.length) gstr1.cdnur = cdnur;
  if (Object.keys(nilBy).length) {
    gstr1.nil = { inv: Object.entries(nilBy).map(([sply_ty, amt]) => ({ sply_ty, nil_amt: r2(amt), expt_amt: 0, ngsup_amt: 0 })) };
  }
  const hsn_b2b = hsnList(hsnB2b);
  const hsn_b2c = hsnList(hsnB2c);
  if (hsn_b2b.length || hsn_b2c.length) gstr1.hsn = { hsn_b2b, hsn_b2c };
  if (docDet.length) gstr1.doc_issue = { doc_det: docDet };

  // GSTR-3B.
  const outward = zero();
  const zeroRated = zero();
  const unreg = new Map<string, { txval: number; iamt: number }>();
  for (const c of classified) {
    for (const t of c.byRate.values()) {
      if (c.section === 'exp') add(zeroRated, t);
      else add(outward, t);
      if ((c.section === 'b2cl' || c.section === 'b2cs') && c.inter) {
        const u = unreg.get(c.pos) ?? { txval: 0, iamt: 0 };
        u.txval += t.txval;
        u.iamt += t.iamt;
        unreg.set(c.pos, u);
      }
    }
  }
  // Credit notes lower the month's outward supplies.
  for (const cn of input.creditNotes) {
    if (!cn.invoice) continue;
    const c = classify(cn.invoice, false);
    const t = splitTax(cn.tax * cn.rate, (cn.amount - cn.tax) * cn.rate, c.inter);
    if (c.section === 'exp') add(zeroRated, t, -1);
    else add(outward, t, -1);
    if ((c.section === 'b2cl' || c.section === 'b2cs') && c.inter) {
      const u = unreg.get(c.pos) ?? { txval: 0, iamt: 0 };
      u.txval -= t.txval;
      u.iamt -= t.iamt;
      unreg.set(c.pos, u);
    }
  }
  const nilTotal = classified.reduce((s, c) => s + c.nil, 0);

  // Input tax credit from bills of registered suppliers only.
  const itc = zero();
  for (const b of input.bills) {
    if (!b.vendor.gstin || !b.vendor.gstinOk) {
      problems.push({ kind: 'bill_no_vendor_gstin', document: 'bill', id: b.id, number: b.number, message: "The supplier has no valid GSTIN, so this bill's tax isn't counted as input tax credit." });
      continue;
    }
    const inter = !!sellerState && b.vendor.gstin.slice(0, 2) !== sellerState;
    for (const l of b.lines) if (l.tax) add(itc, splitTax(l.tax * b.rate, l.net * b.rate, inter));
  }
  const itcRow = (ty: string, t: Tax = zero()) => {
    const v = rounded(t);
    return { ty, iamt: v.iamt, camt: v.camt, samt: v.samt, csamt: v.csamt };
  };
  const o = rounded(outward);
  const z = rounded(zeroRated);
  const gstr3b = {
    gstin: seller.gstin ?? '',
    ret_period: fp,
    sup_details: {
      osup_det: o,
      osup_zero: { txval: z.txval, iamt: z.iamt, csamt: z.csamt },
      osup_nil_exmp: { txval: r2(nilTotal) },
      isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 },
      osup_nongst: { txval: 0 },
    },
    inter_sup: {
      unreg_details: [...unreg.entries()]
        .filter(([, u]) => Math.abs(u.txval) > 0.004)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pos, u]) => ({ pos, txval: r2(u.txval), iamt: r2(u.iamt) })),
      comp_details: [],
      uin_details: [],
    },
    itc_elg: {
      itc_avl: [itcRow('IMPG'), itcRow('IMPS'), itcRow('ISRC'), itcRow('ISD'), itcRow('OTH', itc)],
      itc_rev: [itcRow('RUL'), itcRow('OTH')],
      itc_net: (({ ty: _ty, ...rest }) => rest)(itcRow('NET', itc)),
      itc_inelg: [itcRow('RUL'), itcRow('OTH')],
    },
    inward_sup: { isup_details: [{ ty: 'GST', inter: 0, intra: 0 }, { ty: 'NONGST', inter: 0, intra: 0 }] },
  };

  const outputTax = r2(o.iamt + o.camt + o.samt + o.csamt + z.iamt + z.csamt);
  const counts = {
    b2b: classified.filter((c) => c.section === 'b2b').length,
    b2cl: classified.filter((c) => c.section === 'b2cl').length,
    b2cs: classified.filter((c) => c.section === 'b2cs').length,
    exp: classified.filter((c) => c.section === 'exp').length,
    creditNotes: input.creditNotes.length,
    bills: input.bills.length,
  };
  return {
    period: input.period,
    fp,
    gstin: seller.gstin,
    counts,
    totals: { outward: o, zeroRated: z, nil: r2(nilTotal), creditNotes: rounded(cnTotals), outputTax, itc: rounded(itc) },
    problems,
    gstr1,
    gstr3b,
  };
}
