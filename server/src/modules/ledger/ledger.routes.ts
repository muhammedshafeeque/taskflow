import { Router, type Request, type Response } from 'express';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ledger from './ledger.service';
import { gstReturns } from './gstReturns.service';
import * as payables from './payables.service';
import * as bankMatch from './bankMatch.service';
import * as postingIssues from './postingIssues.service';
import * as payablesExtra from './payablesExtra.service';
import * as reports from './ledgerReports.service';
import * as setup from './ledgerSetup.service';
import * as capture from '../accounts/capture/capture.service';
import { singleFile, uploadedFile } from '../uploads/singleFile';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS;
type R = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const actor = (req: R) => ({ orgId: String(ws(req)), userId: req.user!.id, permissions: req.user!.permissions ?? [] });
const ws = (req: R) => req.activeOrganizationId;
const ok = (res: Response, data: unknown) => res.json({ success: true, data });

/** Bookkeeping: chart, journals, reports, payables, credit notes, banking. Mounted at /accounts/books. */
export const ledgerRouter = Router();
const r = ledgerRouter;

r.get('/settings', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.READ, A.EXPENSE.LIST, A.EXPENSE.CREATE, TASK_FLOW_PERMISSIONS.TASKFLOW.SELF.EXPENSE.CLAIM]), asyncHandler(async (req: R, res) => ok(res, await ledger.getAccountsSettings(ws(req)))));
r.put('/settings', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.updateAccountsSettings(ws(req), req.body ?? {}))));

// Period lock and year-end close (AUT-159).
r.put('/settings/period-lock', requireAnyPermission([A.PERIOD.CLOSE]), asyncHandler(async (req: R, res) => ok(res, await ledger.setPeriodLock(ws(req), req.body ?? {}, req.user!.id))));
r.post('/year-end-close', requireAnyPermission([A.PERIOD.CLOSE]), asyncHandler(async (req: R, res) => ok(res, await ledger.yearEndClose(ws(req), req.body ?? {}, req.user!.id))));

// Documents not in the books, with why, and posting them again (AUT-164).
r.get('/unposted', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.READ, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await postingIssues.listUnposted(ws(req)))));
r.post('/unposted/post-all', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await postingIssues.postAll(ws(req)))));
r.post('/unposted/:id/post', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await postingIssues.postNow(ws(req), req.params.id))));

r.get('/chart', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.READ, A.JOURNAL.MANAGE, A.BILL.MANAGE, A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.listAccounts(ws(req)))));
r.post('/chart', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.saveAccount(ws(req), req.body ?? {}))));
r.patch('/chart/:id', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.saveAccount(ws(req), req.body ?? {}, req.params.id))));
r.post('/chart/starter', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.applyStarterChart(ws(req)))));

// Opening balances on a go-live date, and journals that repeat on a schedule (AUT-168).
r.get('/opening-balances', requireAnyPermission([A.CHART.MANAGE, A.JOURNAL.READ, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.getOpeningBalances(ws(req)))));
r.post('/opening-balances/import', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.importOpeningCsv(ws(req), String(req.body?.csv ?? '')))));
r.put('/opening-balances', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.saveOpeningBalances(ws(req), req.body ?? {}, req.user?.id))));
r.get('/recurring-journals', requireAnyPermission([A.JOURNAL.READ, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.listRecurring(ws(req)))));
r.post('/recurring-journals', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.saveRecurring(ws(req), req.body ?? {}, req.user?.id))));
r.patch('/recurring-journals/:id', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.saveRecurring(ws(req), req.body ?? {}, req.user?.id, req.params.id))));
r.post('/recurring-journals/:id/pending/:date/post', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.postPending(ws(req), req.params.id, req.params.date, req.user?.id))));
r.post('/recurring-journals/:id/runs/:date/void', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await setup.voidRun(ws(req), req.params.id, req.params.date, req.body?.reason, req.user?.id))));

r.get('/journals', requireAnyPermission([A.JOURNAL.READ, A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.listJournals(ws(req), req.query as Record<string, string>))));
// A manual entry is only ever a manual entry: the source fields and the closed-period override are not taken from the request.
r.post(
  '/journals',
  requireAnyPermission([A.JOURNAL.MANAGE]),
  asyncHandler(async (req: R, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    ok(res, await ledger.createJournal(ws(req), { date: b.date, memo: typeof b.memo === 'string' ? b.memo : undefined, currency: typeof b.currency === 'string' ? b.currency : undefined, lines: Array.isArray(b.lines) ? b.lines : [] }, req.user?.id));
  })
);
// Voiding needs a reason and posts a reversing entry; automatic entries are voided from their document (AUT-158).
r.post('/journals/:id/void', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.voidJournal(ws(req), req.params.id, { reason: req.body?.reason, date: req.body?.date }, req.user?.id))));

const reportRead = [A.REPORT.READ, A.JOURNAL.READ];
// Unrealised exchange differences on a day (AUT-157).
r.post('/fx/revalue', requireAnyPermission([A.JOURNAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await ledger.revalueForeignBalances(ws(req), { asOf: req.body?.asOf }, req.user?.id))));
r.get('/reports/periods', requireAnyPermission([...reportRead, A.TAX_REPORT.READ]), asyncHandler(async (req: R, res) => ok(res, await ledger.reportPeriods(ws(req)))));
r.get('/reports/trial-balance', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await ledger.trialBalance(ws(req), req.query.to as string | undefined))));
r.get('/reports/profit-loss', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await ledger.profitAndLoss(ws(req), req.query.from as string | undefined, req.query.to as string | undefined))));
r.get('/reports/balance-sheet', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await ledger.balanceSheet(ws(req), req.query.to as string | undefined))));
// Cash flow, profit and loss by project, comparisons, budgets and export (AUT-167).
r.get('/reports/cash-flow', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await reports.cashFlowStatement(ws(req), req.query.from as string | undefined, req.query.to as string | undefined))));
r.get('/reports/profit-loss/project/:projectId', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await reports.profitAndLossForProject(ws(req), req.params.projectId, req.query.from as string | undefined, req.query.to as string | undefined))));
r.get('/reports/profit-loss-by-project', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await reports.profitAndLossByProject(ws(req), req.query.from as string | undefined, req.query.to as string | undefined))));
r.get('/reports/compare/:report', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await reports.compareReport(ws(req), req.params.report, req.query as Record<string, string>))));
r.get('/reports/budget-vs-actual', requireAnyPermission(reportRead), asyncHandler(async (req: R, res) => ok(res, await reports.budgetVsActual(ws(req), req.query as Record<string, string>))));
r.get('/budgets', requireAnyPermission([...reportRead, A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await reports.listBudgets(ws(req), req.query as Record<string, string>))));
r.put('/budgets', requireAnyPermission([A.CHART.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await reports.saveBudgets(ws(req), req.body?.items, req.user?.id))));
r.get(
  '/reports/:report/export',
  requireAnyPermission(reportRead),
  asyncHandler(async (req: R, res) => {
    const file = await reports.exportReport(ws(req), req.params.report, req.query as Record<string, string>, req.user?.id);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.body);
  })
);
r.get(
  '/reports/tax',
  requireAnyPermission([A.TAX_REPORT.READ, A.REPORT.READ]),
  asyncHandler(async (req: R, res) => {
    const to = (req.query.to as string) || new Date().toISOString().slice(0, 10);
    const from = (req.query.from as string) || new Date(new Date(to).getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
    ok(res, await ledger.taxSummary(ws(req), from, `${to}T23:59:59Z`));
  })
);
// GSTR-1 and GSTR-3B for one month and one company, with the JSON files for the GST portal's offline tool (AUT-448).
r.get(
  '/reports/gst-returns',
  requireAnyPermission([A.TAX_REPORT.READ, A.REPORT.READ]),
  asyncHandler(async (req: R, res) => {
    const period = (req.query.period as string) || new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 7);
    ok(res, await gstReturns(ws(req), period, { legalEntityId: (req.query.legalEntityId as string) || undefined }));
  })
);

r.get('/bills', requireAnyPermission([A.BILL.LIST, A.BILL.MANAGE, A.BILL.APPROVE, A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payables.listBills(ws(req), req.query as Record<string, string>))));
r.post('/bills', requireAnyPermission([A.BILL.MANAGE]), asyncHandler(async (req: R, res) => {
  const bill = await payables.createBill(ws(req), req.body ?? {}, req.user!.id);
  // A bill read from a file (AUT-117): keep the file's fingerprint for duplicate checks.
  await capture.useCapture(actor(req), req.body?.captureId, 'bill', bill._id, bill as never);
  ok(res, bill);
}));
// Read a vendor bill (photo or PDF) into a draft for someone to check and save (AUT-117).
r.post('/bills/read', requireAnyPermission([A.BILL.MANAGE]), singleFile(), asyncHandler(async (req: R, res) => ok(res, await capture.readBill(actor(req), uploadedFile(req)))));
// Entering, approving and paying are separate rights; the service checks which one each change needs (AUT-161).
r.patch('/bills/:id', requireAnyPermission([A.BILL.MANAGE, A.BILL.APPROVE]), asyncHandler(async (req: R, res) => ok(res, await payables.updateBill(ws(req), req.params.id, req.body ?? {}, { userId: req.user!.id, permissions: req.user!.permissions ?? [] }))));
r.post('/bills/:id/pay', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payables.payBill(ws(req), req.params.id, req.body ?? {}, undefined, { userId: req.user!.id }))));

// Vendor credits, vendors' bank details, payment runs and payables ageing (AUT-166).
const billRead = [A.BILL.LIST, A.BILL.MANAGE, A.BILL.APPROVE, A.BILL.PAY];
r.get('/vendor-credits', requireAnyPermission(billRead), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.listVendorCredits(ws(req), req.query as Record<string, string>))));
r.post('/vendor-credits', requireAnyPermission([A.BILL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.createVendorCredit(ws(req), req.body ?? {}, req.user!.id))));
r.post('/vendor-credits/:id/apply', requireAnyPermission([A.BILL.MANAGE, A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.applyVendorCredit(ws(req), req.params.id, req.body ?? {}, req.user!.id))));
r.post('/vendor-credits/:id/void', requireAnyPermission([A.BILL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.voidVendorCredit(ws(req), req.params.id, req.body ?? {}, req.user!.id))));
r.get('/vendors/:id/bank', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.getVendorBank(ws(req), req.params.id))));
r.put('/vendors/:id/bank', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.setVendorBank(ws(req), req.params.id, req.body ?? {}, req.user!.id))));
r.get('/payment-runs', requireAnyPermission([A.BILL.PAY, A.BILL.APPROVE]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.listPaymentRuns(ws(req)))));
r.get('/payment-runs/bank-formats', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.listRunFormats(ws(req)))));
r.get('/payment-runs/due-bills', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.dueBills(ws(req), req.query as Record<string, string>))));
r.post('/payment-runs', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.createPaymentRun(ws(req), req.body ?? {}, { userId: req.user!.id }))));
r.post('/payment-runs/:id/status', requireAnyPermission([A.BILL.PAY, A.BILL.APPROVE]), asyncHandler(async (req: R, res) => {
  const to = String(req.body?.status ?? '');
  // Approving needs the bill approve right; the rest the bill pay right.
  const need = to === 'approved' || to === 'draft' ? A.BILL.APPROVE : A.BILL.PAY;
  if (!userHasPermission(req.user?.permissions ?? [], need)) {
    res.status(403).json({ success: false, message: need === A.BILL.APPROVE ? 'Approving a payment run, or sending it back, needs the bill approve right' : 'This needs the bill pay right' });
    return;
  }
  ok(res, await payablesExtra.movePaymentRun(ws(req), req.params.id, to, { userId: req.user!.id }));
}));
r.post('/payment-runs/:id/file', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.paymentRunFile(ws(req), req.params.id, req.body ?? {}, { userId: req.user!.id }))));
r.post('/payment-runs/:id/paid', requireAnyPermission([A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.markPaymentRunPaid(ws(req), req.params.id, req.body ?? {}, { userId: req.user!.id }))));
r.get('/reports/payables-ageing', requireAnyPermission([...billRead, A.REPORT.READ]), asyncHandler(async (req: R, res) => ok(res, await payablesExtra.payablesAgeing(ws(req), { asOf: req.query.asOf }))));

r.get('/credit-notes', requireAnyPermission([A.CREDIT_NOTE.MANAGE, A.INVOICE.LIST]), asyncHandler(async (req: R, res) => ok(res, await payables.listCreditNotes(ws(req), req.query.invoiceId as string | undefined))));
r.post('/credit-notes', requireAnyPermission([A.CREDIT_NOTE.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.createCreditNote(ws(req), req.body ?? {}, req.user!.id))));

const bankRead = [A.BANK.READ, A.BANK.MANAGE];
r.get('/banks', requireAnyPermission([...bankRead, A.BILL.PAY]), asyncHandler(async (req: R, res) => ok(res, await payables.listBankAccounts(ws(req)))));
r.post('/banks', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.saveBankAccount(ws(req), req.body ?? {}))));
r.patch('/banks/:id', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.saveBankAccount(ws(req), req.body ?? {}, req.params.id))));
r.post('/banks/:id/import', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.importStatement(ws(req), req.params.id, String(req.body?.csv ?? '')))));
// Suggested matches with confidence and reasons, and accepting them in bulk (AUT-117).
r.get('/banks/:id/suggestions', requireAnyPermission(bankRead), asyncHandler(async (req: R, res) => ok(res, await bankMatch.suggestions(ws(req), req.params.id))));
r.post('/bank-transactions/accept', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await bankMatch.acceptMatches(ws(req), { userId: req.user!.id, permissions: req.user!.permissions ?? [] }, req.body?.items))));
r.get('/banks/:id/reconcile', requireAnyPermission(bankRead), asyncHandler(async (req: R, res) => ok(res, await payables.reconciliation(ws(req), req.params.id))));
r.post('/bank-transactions/:id/match', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.matchTransaction(ws(req), req.params.id, req.body?.entryIds ?? req.body?.entryId ?? null, req.user!.id))));
r.post('/bank-transactions/:id/book', requireAnyPermission([A.BANK.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await payables.bookTransaction(ws(req), req.params.id, String(req.body?.accountId ?? ''), req.user!.id))));
