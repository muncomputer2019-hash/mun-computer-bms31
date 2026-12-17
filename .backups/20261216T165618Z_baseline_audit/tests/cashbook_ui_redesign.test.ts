import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Cashbook Redesign: Single-Register Switcher, Zero-Difference Enforcement, & Permission Contracts', async (t) => {
  const cashbookSrcPath = path.resolve(process.cwd(), 'frontend/pages/erp/CashbookDailyCounting.tsx');
  const ledgerSrcPath = path.resolve(process.cwd(), 'frontend/pages/erp/FinancialLedgerPage.tsx');

  assert.ok(fs.existsSync(cashbookSrcPath), 'CashbookDailyCounting.tsx must exist');
  assert.ok(fs.existsSync(ledgerSrcPath), 'FinancialLedgerPage.tsx must exist');

  const cashbookContent = fs.readFileSync(cashbookSrcPath, 'utf8');
  const ledgerContent = fs.readFileSync(ledgerSrcPath, 'utf8');

  await t.test('1. Single-Register Segmented Switchers exist and separate registers', () => {
    assert.match(cashbookContent, /activeCounter/);
    assert.match(cashbookContent, /activeEntryType/);
    assert.match(cashbookContent, /Counter-2 \(Shop Cash/);
    assert.match(cashbookContent, /Counter-1 \(PNB CSP Kiosk\)/);
    assert.match(cashbookContent, /Opening Cash \(দিন শুরু\)/);
    assert.match(cashbookContent, /Closing Cash \(দিন শেষ\)/);
    assert.match(cashbookContent, /SECTIONS_META_MAP/);
  });

  await t.test('2. Zero-Difference Enforcement is present and blocks Counter-2 Closing with variance', () => {
    // Difference reason input must be removed from Counter-2 Closing
    assert.ok(
      !cashbookContent.includes('Mandatory Difference Reason *'),
      'Mandatory Difference Reason box must be removed from active entry'
    );
    // Explicit zero-difference enforcement check and warning banner
    assert.match(cashbookContent, /Cash difference must be ₹0\.00/);
    assert.match(cashbookContent, /hasZeroDiffViolation/);
    assert.match(cashbookContent, /isZeroDiffEnforced/);
  });

  await t.test('3. UI Permissions are strictly Admin-only for Approve & Edit', () => {
    assert.match(cashbookContent, /const isAdmin = currentUser\.role === 'ADMIN'/);
    assert.match(cashbookContent, /canApproveVariance = isAdmin/);
    assert.match(cashbookContent, /canEditLocked = isAdmin/);
    assert.ok(
      !cashbookContent.includes("currentUser.role === 'MANAGER' ||"),
      'Manager must not be permitted in UI canEditLocked'
    );
  });

  await t.test('4. FinancialLedgerPage Net Ledger Balance is styled as dark card', () => {
    assert.match(
      ledgerContent,
      /bg-neutral-950 text-white dark:bg-black border border-neutral-900.*Net Ledger Balance/s
    );
    assert.match(ledgerContent, /onNavigate=\{onNavigate\}/);
  });

  await t.test('5. Denomination notes and coins contracts are preserved', () => {
    assert.match(cashbookContent, /\{ key: 'n500', label: '₹500', value: 500 \}/);
    assert.match(cashbookContent, /\{ key: 'n200', label: '₹200', value: 200 \}/);
    assert.match(cashbookContent, /\{ key: 'n100', label: '₹100', value: 100 \}/);
    assert.match(cashbookContent, /\{ key: 'n50', label: '₹50', value: 50 \}/);
    assert.match(cashbookContent, /\{ key: 'n20', label: '₹20', value: 20 \}/);
    assert.match(cashbookContent, /\{ key: 'n10', label: '₹10', value: 10 \}/);
    assert.match(cashbookContent, /Coins \(₹10 \/ ₹5 \/ ₹2 \/ ₹1\)/);
  });

  await t.test('6. Other sections navigation links are present', () => {
    assert.match(cashbookContent, /Related Ledger Modules &amp; Accounts:/);
    assert.match(cashbookContent, /onNavigate\('transactions'\)/);
    assert.match(cashbookContent, /onNavigate\('expenses'\)/);
    assert.match(cashbookContent, /onNavigate\('banking-csp'\)/);
    assert.match(cashbookContent, /onNavigate\('income'\)/);
  });

  await t.test('7. Kiosk Daily Check and Dual Persistence are intact', () => {
    assert.match(cashbookContent, /Kiosk Daily Check/);
    assert.match(cashbookContent, /erpApi\.saveDailyCashCount/);
    assert.match(cashbookContent, /saveDailyCashToFirestore/);
  });
});
