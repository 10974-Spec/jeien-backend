// Import option: both paths (confirm-first + immediate 50% deposit).
const assert = require('assert');
const { parseImportSelection, paymentPlanFor, paymentStatusFor, amountDueNow, balanceDueOnDelivery, applyPaymentToOrder } = require('./src/utils/delivery');
const { documentLines } = require('./src/utils/pdf');

let a = parseImportSelection({ paymentMethod: 'Import', importMode: 'confirm-first' });
assert.strictEqual(a.paymentMethod, 'Import - Confirm First');
a = parseImportSelection({ fulfilmentType: 'import', importMode: 'deposit' });
assert.strictEqual(a.paymentMethod, 'Import - 50% Deposit');
assert.strictEqual(parseImportSelection({ paymentMethod: 'Cash on Delivery' }).isImport, false);
assert.strictEqual(parseImportSelection({ importMode: 'bogus' }).ok, false);

// Example total 1950: deposit 975, balance 975.
const confirm = { paymentMethod: 'Import - Confirm First', totalPrice: 1950, amountPaid: 0, importStatus: 'quote_pending' };
let plan = paymentPlanFor(confirm);
assert.strictEqual(plan.isImport, true);
assert.strictEqual(plan.amountDueNow, 0, 'confirm-first: nothing due before quote');
assert.strictEqual(plan.depositAmount, 975);
assert.strictEqual(plan.balanceDueOnDelivery, 975);
assert.strictEqual(paymentStatusFor(confirm), 'IMPORT_QUOTE_PENDING');
assert.strictEqual(plan.paymentOptions.length, 4);
assert.strictEqual(plan.paymentOptions[2].plan, 'import-confirm-first');
assert.strictEqual(plan.paymentOptions[3].plan, 'import-deposit-50-50');

// After admin confirms quote, deposit becomes due.
const quoted = { ...confirm, importStatus: 'quote_confirmed', importEta: '14-30 days' };
assert.strictEqual(amountDueNow(quoted), 975);
assert.strictEqual(paymentStatusFor(quoted), 'IMPORT_DEPOSIT_PENDING');

// Immediate deposit path.
const imm = { paymentMethod: 'Import - 50% Deposit', totalPrice: 1950, amountPaid: 0 };
plan = paymentPlanFor(imm);
assert.strictEqual(plan.amountDueNow, 975);
assert.strictEqual(balanceDueOnDelivery(imm), 975);
const paid = applyPaymentToOrder({ ...imm }, { purpose: 'deposit', amount: 975 }, 975);
assert.strictEqual(paid.depositPaid, true);
assert.ok(!paid.isPaid);
assert.strictEqual(paid.importStatus, 'deposit_paid');
assert.strictEqual(paid.paymentStatus, 'IMPORT_DEPOSIT_PAID');
assert.strictEqual(balanceDueOnDelivery(paid), 975);

// Documents say Import, no-payment-yet, deposit/balance once.
const lines = documentLines({ ...confirm, _id: 'x1', orderItems: [{ name: 'Shoes', quantity: 1, price: 1750 }], itemsPrice: 1750, shippingPrice: 200 }, 'order-form').join('\n');
assert.ok(lines.includes('IMPORT'));
assert.ok(lines.includes('No payment due yet'));
assert.ok(lines.includes('50% balance due on delivery: KSh 975.00'));
assert.ok(!lines.includes('Pay upfront (100%)'));
console.log('test.import ALL PASS');
