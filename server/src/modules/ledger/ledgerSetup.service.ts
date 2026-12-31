/**
 * AUT-168: opening balances for a company moving from other software, and journals that repeat on a schedule
 * (rent, depreciation, prepaid expenses, accruals that reverse the next month).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { logAudit } from '../auditLogs/logAudit';
import { JournalEntry, LedgerAccount } from './ledger.models';
import { OpeningBalance, RecurringJournal } from './ledgerSetup.models';
import { closedThrough, createJournal, getAccountsSettings, validateLines, voidSourceEntries } from './ledger.service';
import { dayString, isClosed, parseDay, startOfDay } from './ledgerPeriods';
import { roundMoney } from '../../shared/money';
import { baseCurrencyOf } from '../core/baseCurrency';
import { checkOpeningItems, syncOpeningItems } from './openingItems';

type Ws = string | null | undefined;
// In the currency's own decimal places (AUT-359): the base currency for opening balances, the journal's for a repeating one.
const round2 = (n: number, currency?: string | null) => roundMoney(n, currency);
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const validId = (id: unknown) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
type LineIn = { accountId?: unknown; code?: unknown; debit?: unknown; credit?: unknown; description?: unknown; projectId?: unknown };
type Line = { accountId: string; debit: number; credit: number; description?: string; projectId?: string };

/** Lines by account id or code, with the accounts checked to be this workspace's. */
async function cleanLines(orgOid: mongoose.Types.ObjectId, input: unknown, max = 500, currency?: string | null): Promise<Line[]> {
  if (!Array.isArray(input)) throw new ApiError(400, 'Send the lines');
  if (input.length > max) throw new ApiError(400, `At most ${max} lines`);
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid }).select('code').lean();
  const byId = new Set(accounts.map((a) => String(a._id)));
  const byCode = new Map(accounts.map((a) => [String(a.code).toLowerCase(), String(a._id)]));
  const lines: Line[] = [];
  for (const [i, raw] of (input as LineIn[]).entries()) {
    const accountId = validId(raw.accountId) && byId.has(String(raw.accountId)) ? String(raw.accountId) : byCode.get(String(raw.code ?? '').trim().toLowerCase());
    if (!accountId) throw new ApiError(400, `Line ${i + 1}: unknown account ${String(raw.code ?? raw.accountId ?? '')}`.trim());
    const debit = round2(Number(raw.debit) || 0, currency);
    const credit = round2(Number(raw.credit) || 0, currency);
    if (debit < 0 || credit < 0) throw new ApiError(400, `Line ${i + 1}: amounts can't be negative`);
    if (!debit && !credit) continue;
    lines.push({
      accountId,
      debit,
      credit,
      ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim().slice(0, 200) } : {}),
      ...(validId(raw.projectId) ? { projectId: String(raw.projectId) } : {}),
    });
  }
  validateLines(lines, currency);
  return lines;
}

// ── Opening balances ──────────────────────────────────────────────────────

export async function getOpeningBalances(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const doc = await OpeningBalance.findOne({ taskflowOrganizationId: orgOid }).lean();
  const entry = doc?.journalEntryId ? await JournalEntry.findById(doc.journalEntryId).populate('lines.accountId', 'code name type').lean() : null;
  return {
    date: doc?.date ? dayString(doc.date) : null,
    entry: entry && entry.status === 'posted' ? { id: String(entry._id), number: entry.number, lines: entry.lines } : null,
    customers: doc?.customers ?? [],
    vendors: doc?.vendors ?? [],
  };
}

/** Reads "code, debit, credit" (or "code, balance", where a negative balance is a credit) into lines to check before saving. */
export async function importOpeningCsv(ws: Ws, csv: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const base = await baseCurrencyOf(orgOid);
  const rows = String(csv ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(splitCsv);
  if (!rows.length) throw new ApiError(400, 'The file is empty');
  if (rows.length > 1001) throw new ApiError(400, 'At most 1000 accounts');
  const head = rows[0].map((h) => h.toLowerCase());
  const hasHeader = head.some((h) => /code|account|debit|credit|balance/.test(h));
  const col = (names: string[], fallback: number) => {
    const i = hasHeader ? head.findIndex((h) => names.some((n) => h.includes(n))) : -1;
    return i >= 0 ? i : hasHeader ? -1 : fallback;
  };
  const codeCol = col(['code', 'account'], 0);
  const debitCol = col(['debit'], 1);
  const creditCol = col(['credit'], 2);
  const balanceCol = hasHeader ? head.findIndex((h) => h.includes('balance')) : -1;
  if (codeCol < 0 || ((debitCol < 0 || creditCol < 0) && balanceCol < 0)) throw new ApiError(400, 'The file needs an account code column, and debit and credit columns or a balance column');
  const accounts = await LedgerAccount.find({ taskflowOrganizationId: orgOid }).select('code name type').lean();
  const byCode = new Map(accounts.map((a) => [String(a.code).toLowerCase(), a]));
  const amount = (s: string | undefined) => {
    const t = String(s ?? '').replace(/[\s,]/g, '');
    const neg = /^\(.*\)$/.test(t);
    const n = Number(t.replace(/[()]/g, ''));
    return Number.isFinite(n) ? (neg ? -n : n) : NaN;
  };
  const lines: Array<{ accountId: string; code: string; name: string; debit: number; credit: number }> = [];
  const errors: string[] = [];
  for (const [i, r] of rows.slice(hasHeader ? 1 : 0).entries()) {
    const n = i + (hasHeader ? 2 : 1);
    const code = String(r[codeCol] ?? '').trim();
    const a = byCode.get(code.toLowerCase());
    if (!a) {
      errors.push(`Row ${n}: no account with code ${code || '(empty)'}`);
      continue;
    }
    let debit: number;
    let credit: number;
    if (debitCol >= 0 && creditCol >= 0) {
      debit = r[debitCol] ? amount(r[debitCol]) : 0;
      credit = r[creditCol] ? amount(r[creditCol]) : 0;
    } else {
      const b = amount(r[balanceCol]);
      debit = b > 0 ? b : 0;
      credit = b < 0 ? -b : 0;
    }
    if (Number.isNaN(debit) || Number.isNaN(credit) || debit < 0 || credit < 0) {
      errors.push(`Row ${n}: the amount for ${code} is not a number of 0 or more`);
      continue;
    }
    if (!debit && !credit) continue;
    lines.push({ accountId: String(a._id), code: a.code, name: a.name, debit: round2(debit, base), credit: round2(credit, base) });
  }
  const totalDebit = round2(lines.reduce((s, l) => s + l.debit, 0), base);
  const totalCredit = round2(lines.reduce((s, l) => s + l.credit, 0), base);
  return { lines, errors, totalDebit, totalCredit, balanced: totalDebit === totalCredit };
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

async function cleanParties(orgOid: mongoose.Types.ObjectId, input: unknown, label: string, currency?: string | null) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ApiError(400, `Send the ${label} as a list`);
  const rows = (input as Array<{ crmAccountId?: unknown; amount?: unknown; reference?: unknown; dueDate?: unknown }>)
    .map((p) => {
      const due = p.dueDate === undefined || p.dueDate === null || p.dueDate === '' ? undefined : parseDay(p.dueDate, 'start');
      if (due === null) throw new ApiError(400, `A due date among the ${label} isn't a date`);
      return { crmAccountId: String(p.crmAccountId ?? ''), amount: round2(Number(p.amount) || 0, currency), reference: typeof p.reference === 'string' ? p.reference.trim().slice(0, 80) || undefined : undefined, ...(due ? { dueDate: due } : {}) };
    })
    .filter((p) => p.amount);
  if (rows.some((p) => !mongoose.Types.ObjectId.isValid(p.crmAccountId))) throw new ApiError(400, `Pick an account for each of the ${label}`);
  if (rows.some((p) => p.amount < 0)) throw new ApiError(400, `Opening ${label} balances are amounts of 0 or more`);
  const ids = [...new Set(rows.map((p) => p.crmAccountId))];
  const found = await CrmAccount.countDocuments({ taskflowOrganizationId: orgOid, _id: { $in: ids } });
  if (found !== ids.length) throw new ApiError(400, `Unknown account among the ${label}`);
  return rows.map((p) => ({ ...p, crmAccountId: oid(p.crmAccountId) }));
}

/**
 * Posts the opening balances as one entry on the go-live date, replacing any earlier opening entry. Debits must equal
 * credits, nothing else may be in the books before the go-live date, and when customers or vendors are listed their
 * total must equal the receivable or payable line. The entry can only be changed here, never voided in Journals.
 */
export async function saveOpeningBalances(ws: Ws, input: { date?: unknown; lines?: unknown; customers?: unknown; vendors?: unknown }, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const date = parseDay(input.date, 'start');
  if (!date) throw new ApiError(400, 'Give the go-live date the balances are as of');
  const base = await baseCurrencyOf(orgOid);
  const lines = await cleanLines(orgOid, input.lines, 1000, base);
  const lock = await closedThrough(orgOid);
  if (isClosed(date, lock)) throw new ApiError(400, `The books are closed through ${dayString(lock!)}. Reopen that period first, or use a later go-live date`);
  const earlier = await JournalEntry.findOne({ taskflowOrganizationId: orgOid, status: 'posted', sourceType: { $ne: 'opening_balance' }, date: { $lt: date } }).select('number date').lean();
  if (earlier) throw new ApiError(400, `${earlier.number} is dated ${dayString(earlier.date)}, before the go-live date. Opening balances come first, so pick a go-live date on or before it`);

  const customers = await cleanParties(orgOid, input.customers, 'customers', base);
  const vendors = await cleanParties(orgOid, input.vendors, 'vendors', base);
  const map = (await getAccountsSettings(String(orgOid))).accountMap;
  const net = (accountId: string | undefined, side: 'debit' | 'credit') =>
    round2(lines.filter((l) => l.accountId === accountId).reduce((s, l) => s + (side === 'debit' ? l.debit - l.credit : l.credit - l.debit), 0), base);
  const check = (rows: Array<{ amount: number }>, key: 'receivable' | 'payable', label: string) => {
    if (!rows.length) return;
    if (!map[key]) throw new ApiError(400, `Choose the ${key} account in Books settings before listing opening ${label}`);
    const sum = round2(rows.reduce((s, r) => s + r.amount, 0), base);
    const line = net(map[key], key === 'receivable' ? 'debit' : 'credit');
    if (sum !== line) throw new ApiError(400, `The ${label} add up to ${sum}, but the ${key} account's opening balance is ${line}. They must be the same`);
  };
  check(customers, 'receivable', 'customers');
  check(vendors, 'payable', 'vendors');
  // Opening items already paid or credited must stay as they are (AUT-317).
  await checkOpeningItems(orgOid, customers, vendors, base);

  const doc = await OpeningBalance.findOne({ taskflowOrganizationId: orgOid }).lean();
  if (doc?.journalEntryId) await voidSourceEntries(String(orgOid), 'opening_balance', 'opening', 'Opening balances replaced', userId);
  const entry = await createJournal(String(orgOid), { date: date.toISOString(), memo: `Opening balances as of ${dayString(date)}`, lines, sourceType: 'opening_balance', sourceId: 'opening' }, userId);
  if (!entry) throw new ApiError(409, 'The opening balances were saved at the same moment by someone else. Reload and check them');
  await OpeningBalance.updateOne(
    { taskflowOrganizationId: orgOid },
    { $set: { date, journalEntryId: entry._id, customers, vendors, ...(userId && validId(userId) ? { updatedBy: oid(userId) } : {}) } },
    { upsert: true }
  );
  await syncOpeningItems(orgOid, date, customers, vendors, base, userId);
  logAudit({ userId: userId ?? '', action: 'accounts.opening_balances.save', resourceType: 'journal_entry', resourceId: String(entry._id), meta: { number: entry.number, date: dayString(date), lines: lines.length, replaced: Boolean(doc?.journalEntryId) } });
  return getOpeningBalances(String(orgOid));
}

// ── Repeating journals ────────────────────────────────────────────────────

/** The day `dayOfMonth` in the month `months` after `from`, or that month's last day. */
export function addMonths(from: Date, months: number, dayOfMonth: number): Date {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(dayOfMonth, last)));
}
const step = (frequency: string) => (frequency === 'quarterly' ? 3 : 1);
/** First day of the month after `d`: where an accrual is reversed. */
const firstOfNextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

type RecurringInput = { name?: unknown; memo?: unknown; currency?: unknown; lines?: unknown; frequency?: unknown; startDate?: unknown; endDate?: unknown; mode?: unknown; reverseNextMonth?: unknown; active?: unknown };

export async function listRecurring(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return RecurringJournal.find({ taskflowOrganizationId: orgOid }).sort({ active: -1, name: 1 }).populate('lines.accountId', 'code name').lean();
}

export async function saveRecurring(ws: Ws, input: RecurringInput, userId?: string, id?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const existing = id ? await RecurringJournal.findOne({ _id: validId(id) ? id : null, taskflowOrganizationId: orgOid }).lean() : null;
  if (id && !existing) throw new ApiError(404, 'Repeating journal not found');
  const $set: Record<string, unknown> = {};
  const text = (k: 'name' | 'memo', max: number) => {
    if (input[k] === undefined) return;
    const v = String(input[k] ?? '').trim().slice(0, max);
    if (!v) throw new ApiError(400, k === 'name' ? 'Give it a name' : 'Give it a memo for the entries');
    $set[k] = v;
  };
  text('name', 120);
  text('memo', 300);
  const journalCurrency = input.currency !== undefined ? (input.currency ? String(input.currency).toUpperCase().slice(0, 3) : undefined) : (existing?.currency ?? undefined);
  if (input.lines !== undefined) $set.lines = (await cleanLines(orgOid, input.lines, 50, journalCurrency ?? (await baseCurrencyOf(orgOid)))).map((l) => ({ ...l, accountId: oid(l.accountId), ...(l.projectId ? { projectId: oid(l.projectId) } : {}) }));
  if (input.currency !== undefined) $set.currency = input.currency ? String(input.currency).toUpperCase().slice(0, 3) : undefined;
  if (input.frequency !== undefined) {
    if (!['monthly', 'quarterly'].includes(String(input.frequency))) throw new ApiError(400, 'It repeats monthly or quarterly');
    $set.frequency = input.frequency;
  }
  if (input.mode !== undefined) {
    if (!['posted', 'draft'].includes(String(input.mode))) throw new ApiError(400, 'Entries are posted, or wait as drafts for someone to post them');
    $set.mode = input.mode;
  }
  if (typeof input.reverseNextMonth === 'boolean') $set.reverseNextMonth = input.reverseNextMonth;
  if (typeof input.active === 'boolean') $set.active = input.active;
  if (input.startDate !== undefined) {
    const d = parseDay(input.startDate, 'start');
    if (!d) throw new ApiError(400, 'Give the date of the first entry');
    $set.startDate = d;
    $set.dayOfMonth = d.getUTCDate();
  }
  if (input.endDate !== undefined) {
    $set.endDate = input.endDate ? parseDay(input.endDate, 'end') : null;
    if (input.endDate && !$set.endDate) throw new ApiError(400, 'The end date is not a date');
  }
  const merged = { ...(existing ?? {}), ...$set } as { name?: string; memo?: string; lines?: unknown[]; frequency?: string; startDate?: Date; endDate?: Date | null; nextRunDate?: Date | null };
  if (!merged.name || !merged.memo || !merged.lines?.length || !merged.frequency || !merged.startDate) throw new ApiError(400, 'A repeating journal needs a name, a memo, lines, how often and a first date');
  if (merged.endDate && merged.endDate < merged.startDate) throw new ApiError(400, 'The end date is before the first entry');
  // A new schedule starts from its first date; a changed start date starts again from it.
  if (!existing || $set.startDate) $set.nextRunDate = merged.startDate;
  if (existing && $set.active === true && !existing.active) $set.nextRunDate = existing.nextRunDate ?? merged.startDate;
  const doc = existing
    ? await RecurringJournal.findOneAndUpdate({ _id: existing._id }, { $set }, { new: true }).lean()
    : (await new RecurringJournal({ ...$set, taskflowOrganizationId: orgOid, ...(userId && validId(userId) ? { createdBy: oid(userId) } : {}) }).save()).toObject();
  logAudit({ userId: userId ?? '', action: existing ? 'accounts.recurring_journal.update' : 'accounts.recurring_journal.create', resourceType: 'recurring_journal', resourceId: String(doc!._id), meta: { name: doc!.name } });
  return doc;
}

type RecurringDoc = { _id: unknown; taskflowOrganizationId: unknown; name: string; memo: string; currency?: string | null; lines: Array<{ accountId: unknown; debit?: number; credit?: number; description?: string | null; projectId?: unknown }>; reverseNextMonth?: boolean; createdBy?: unknown };

/** Posts one dated entry of a repeating journal, and its reversal on the first of the next month when it is an accrual. */
async function postRun(r: RecurringDoc, date: Date) {
  const orgId = String(r.taskflowOrganizationId);
  const sourceId = `${String(r._id)}:${dayString(date)}`;
  const by = r.createdBy ? String(r.createdBy) : undefined;
  const lines = r.lines.map((l) => ({ accountId: String(l.accountId), debit: l.debit ?? 0, credit: l.credit ?? 0, description: l.description ?? undefined, projectId: l.projectId ? String(l.projectId) : undefined }));
  try {
    const entry = await createJournal(orgId, { date: date.toISOString(), memo: `${r.memo} (${r.name}, ${dayString(date)})`, currency: r.currency ?? undefined, lines, sourceType: 'recurring_journal', sourceId }, by);
    // Already posted for this date (a second run at the same moment): nothing more to do.
    if (!entry) return null;
    let reversalNumber: string | undefined;
    if (r.reverseNextMonth) {
      const back = await createJournal(
        orgId,
        {
          date: firstOfNextMonth(date).toISOString(),
          memo: `Reversal of ${entry.number}: ${r.memo}`,
          currency: r.currency ?? undefined,
          lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
          sourceType: 'accrual_reversal',
          sourceId,
        },
        by
      );
      reversalNumber = back?.number;
    }
    await RecurringJournal.updateOne(
      { _id: r._id },
      { $pull: { pending: { date } }, $push: { runs: { $each: [{ date, status: 'posted', entryId: entry._id, number: entry.number, reversalNumber }], $slice: -60 } } }
    );
    return entry;
  } catch (err) {
    const error = err instanceof Error ? err.message.slice(0, 300) : 'Could not post';
    await RecurringJournal.updateOne({ _id: r._id }, { $push: { runs: { $each: [{ date, status: 'failed', error }], $slice: -60 } } });
    throw err;
  }
}

/**
 * The job: every repeating journal that is due posts its entries up to now (at most 12 at a time, for one that fell
 * behind), or leaves them waiting as drafts. Each date is claimed by moving the next run date first, so two servers
 * never post the same one, and the entry's source id makes a second post of the same date a no-op.
 */
export async function runRecurringJournals(now = new Date()): Promise<number> {
  let done = 0;
  const due = await RecurringJournal.find({ active: true, nextRunDate: { $ne: null, $lte: now } }).limit(500).lean();
  for (const r of due) {
    let date = r.nextRunDate as Date;
    for (let i = 0; i < 12 && date && date <= now; i++) {
      if (r.endDate && date > r.endDate) {
        await RecurringJournal.updateOne({ _id: r._id }, { $set: { active: false, nextRunDate: null } });
        break;
      }
      const next = addMonths(date, step(r.frequency), r.dayOfMonth);
      const finished = Boolean(r.endDate && next > r.endDate);
      const claimed = await RecurringJournal.findOneAndUpdate(
        { _id: r._id, active: true, nextRunDate: date },
        { $set: { nextRunDate: finished ? null : next, ...(finished ? { active: false } : {}) } }
      ).lean();
      if (!claimed) break;
      if (r.mode === 'draft') {
        await RecurringJournal.updateOne({ _id: r._id }, { $push: { pending: { date } } });
        done += 1;
      } else {
        try {
          if (await postRun(r as unknown as RecurringDoc, date)) done += 1;
        } catch {
          // Recorded on the journal's runs; the next date still goes ahead.
        }
      }
      if (finished) break;
      date = next;
    }
  }
  return done;
}

/** Posts a due entry that waited as a draft. */
export async function postPending(ws: Ws, id: string, day: string, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = await RecurringJournal.findOne({ _id: validId(id) ? id : null, taskflowOrganizationId: orgOid }).lean();
  if (!r) throw new ApiError(404, 'Repeating journal not found');
  const date = parseDay(day, 'start');
  const pending = date && (r.pending ?? []).find((p) => startOfDay(p.date).getTime() === date.getTime());
  if (!pending) throw new ApiError(404, 'No entry is waiting for that date');
  const entry = await postRun(r as unknown as RecurringDoc, pending.date);
  if (!entry) await RecurringJournal.updateOne({ _id: r._id }, { $pull: { pending: { date: pending.date } } });
  logAudit({ userId: userId ?? '', action: 'accounts.recurring_journal.post', resourceType: 'recurring_journal', resourceId: String(r._id), meta: { date: dayString(pending.date), number: entry?.number } });
  return RecurringJournal.findById(r._id).lean();
}

/** Voids a posted entry of a repeating journal, and its reversal, with a reason. */
export async function voidRun(ws: Ws, id: string, day: string, reason: unknown, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = await RecurringJournal.findOne({ _id: validId(id) ? id : null, taskflowOrganizationId: orgOid }).lean();
  if (!r) throw new ApiError(404, 'Repeating journal not found');
  const why = String(reason ?? '').trim().slice(0, 300);
  if (why.length < 3) throw new ApiError(400, 'Give a reason for voiding this entry');
  const date = parseDay(day, 'start');
  if (!date) throw new ApiError(400, 'Which date?');
  const sourceId = `${String(r._id)}:${dayString(date)}`;
  const n = (await voidSourceEntries(String(orgOid), 'recurring_journal', sourceId, why, userId)) + (await voidSourceEntries(String(orgOid), 'accrual_reversal', sourceId, why, userId));
  if (!n) throw new ApiError(404, 'Nothing is posted for that date');
  await RecurringJournal.updateOne({ _id: r._id, runs: { $elemMatch: { date, status: 'posted' } } }, { $set: { 'runs.$.status': 'voided' } });
  return RecurringJournal.findById(r._id).lean();
}
