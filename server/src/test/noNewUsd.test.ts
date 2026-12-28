import fs from 'fs';
import path from 'path';

/**
 * AUT-240: new records take the workspace base currency from `core/baseCurrency.ts`, which holds the only default
 * currency. The places below still say 'USD' when they read an older record that was saved without a currency, or
 * name USD as a currency in its own right (the currency list, exchange rates). This test fails when a file gains a
 * new 'USD', so a forgotten create path can't quietly save dollars again. Lower a count when you remove one.
 */
const ALLOWED: Record<string, number> = {
  'migrations/migrateExchangeRatesToBase.ts': 3,
  'modules/assets/assetMath.ts': 1,
  'modules/assets/depreciation/depreciation.service.ts': 4,
  'modules/assets/licences/licencesMath.ts': 1,
  'modules/assets/lifecycle/lifecycle.service.ts': 2,
  'modules/billing/billing.service.ts': 3,
  'modules/billing/billingPayments.service.ts': 1,
  'modules/billing/payments.service.ts': 1,
  'modules/billing/pdf/invoicePdf.ts': 2,
  'modules/core/baseCurrency.ts': 1,
  'modules/core/core.service.ts': 14,
  'modules/core/fx.service.ts': 2,
  'modules/core/fxMath.ts': 2,
  'modules/core/models/coreCompanySettings.model.ts': 1,
  'modules/crm/contracts/contractApproval.ts': 2,
  'modules/crm/contracts/contractBilling.service.ts': 2,
  'modules/crm/contracts/contractMoney.ts': 2,
  'modules/crm/contracts/contractObligations.service.ts': 4,
  'modules/crm/contracts/contractRenewals.service.ts': 4,
  'modules/crm/contracts/contracts.service.ts': 3,
  'modules/crm/copilot/copilot.service.ts': 4,
  'modules/crm/dashboard/dashboard.service.ts': 1,
  'modules/crm/simulator/quoteSimulator.ts': 1,
  'modules/crm/targets/salesTargets.service.ts': 8,
  'modules/hrms/bankPayments.service.ts': 4,
  'modules/hrms/closedPeriod.ts': 3,
  'modules/hrms/employeeImport.service.ts': 1,
  'modules/hrms/hiringRequests.service.ts': 1,
  'modules/hrms/loans.service.ts': 8,
  'modules/hrms/orgPlanning.service.ts': 1,
  'modules/hrms/payHistory.ts': 1,
  'modules/hrms/payroll.service.ts': 4,
  'modules/hrms/payrollMoney.ts': 1,
  'modules/hrms/payslipDelivery.service.ts': 3,
  'modules/hrms/resignation.service.ts': 1,
  'modules/hrms/settlement.service.ts': 5,
  'modules/hrms/statutoryRules.service.ts': 1,
  'modules/hrms/taxPlanning.service.ts': 1,
  'modules/ledger/ledgerFx.ts': 1,
  'modules/me/assistant/assistant.tools.ts': 1,
  'modules/procurement/poBudget.ts': 2,
  'modules/procurement/poPdf.ts': 1,
  'modules/procurement/procurement.service.ts': 2,
  'modules/procurement/purchaseRequest.service.ts': 1,
  'scripts/seed.ts': 5,
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

describe('AUT-240: no new hard-coded USD', () => {
  it('says USD only where it is allowed', () => {
    const src = path.resolve(__dirname, '..');
    const over: string[] = [];
    for (const file of sourceFiles(src)) {
      const rel = path.relative(src, file).split(path.sep).join('/');
      const n = (fs.readFileSync(file, 'utf8').match(/'USD'/g) ?? []).length;
      if (n > (ALLOWED[rel] ?? 0)) over.push(`${rel}: ${n} (allowed ${ALLOWED[rel] ?? 0})`);
    }
    expect(over).toEqual([]);
  });
});
