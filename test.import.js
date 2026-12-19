// Import option: both paths pay the FULL amount on order.
// Confirm-first pays nothing until quote approval, then 100%.
// Immediate pays 100% now. No Import balance is due on delivery.
const assert = require('assert');
const { parseImportSelection, paymentPlanFor, paymentStatusFor, amountDueNow, balanceDueOnDelivery, applyPaymentToOrder, IMPORT_FULL_TERMS } = require('./src/utils/delivery');
const { documentLines } = require('./src/utils/pdf');

let a = parseImportSelection({ paymentMethod: 'Import', importMode: 'confirm-first' });
assert.strictEqual(a.paymentMethod, 'Import - Confirm First');
a = parseImportSelection({ fulfilmentType: 'import', importMode: 'full' });
assert.strictEqual(a.paymentMethod, 'Import - Pay Full Amount');
assert.strictEqual(a.importMode, 'full');
// Legacy clients/orders using deposit wording normalize to full payment.
a = parseImportSelection({ fulfilmentType: 'import', importMode: 'deposit' });
assert.strictEqual(a.importMode, 'full');
assert.strictEqual(parseImportSelection({ paymentMethod: 'Cash on Delivery' }).isImport, false);
assert.strictEqual(parseImportSelection({ importMode: 'bogus' }).ok, false);
assert.ok(IMPORT_FULL_TERMS.includes('supplier handling, shipping, customs and warehouse charges'));

// Example total 1950: full 1950 on order, 0 on delivery.
const confirm = { paymentMethod: 'Import - Confirm First', totalPrice: 1950, amountPaid: 0, importStatus: 'quote_pending' };
let plan = paymentPlanFor(confirm);
assert.strictEqual(plan.isImport, true);
assert.strictEqual(plan.amountDueNow, 0, 'confirm-first: nothing due before quote');
assert.strictEqual(plan.fullAmount, 1950);
assert.strictEqual(plan.depositAmount, 0);
assert.strictEqual(plan.depositPercent, 100);
assert.strictEqual(plan.balanceDueOnDelivery, 0);
assert.strictEqual(paymentStatusFor(confirm), 'IMPORT_QUOTE_PENDING');
assert.strictEqual(plan.paymentOptions.length, 4);
assert.strictEqual(plan.paymentOptions[2].plan, 'import-confirm-first-full');
assert.strictEqual(plan.paymentOptions[2].fullAmountAfterQuote, 1950);
assert.strictEqual(plan.paymentOptions[2].balanceDueOnDelivery, 0);
assert.ok(plan.paymentOptions[2].label.includes('supplier handling, shipping, customs and warehouse'));
assert.strictEqual(plan.paymentOptions[3].plan, 'import-full-100');
assert.strictEqual(plan.paymentOptions[3].amountDueNow, 1950);
assert.strictEqual(plan.paymentOptions[3].balanceDueOnDelivery, 0);

// After admin confirms quote, the full amount becomes due on order.
const quoted = { ...confirm, importStatus: 'quote_confirmed', importEta: '14-30 days' };
assert.strictEqual(amountDueNow(quoted), 1950);
assert.strictEqual(balanceDueOnDelivery(quoted), 0);
assert.strictEqual(paymentStatusFor(quoted), 'IMPORT_PAYMENT_PENDING');

// Immediate full-payment path.
const imm = { paymentMethod: 'Import - Pay Full Amount', fulfilmentType: 'import', importMode: 'full', totalPrice: 1950, amountPaid: 0, importStatus: 'payment_pending' };
plan = paymentPlanFor(imm);
assert.strictEqual(plan.amountDueNow, 1950);
assert.strictEqual(balanceDueOnDelivery(imm), 0);
const paid = applyPaymentToOrder({ ...imm }, { purpose: 'full', amount: 1950 }, 1950);
assert.strictEqual(paid.isPaid, true);
assert.strictEqual(paid.amountPaid, 1950);
assert.strictEqual(paid.balanceDue, 0);
assert.strictEqual(paid.importStatus, 'ordered');
assert.strictEqual(paid.paymentStatus, 'PAID');
assert.strictEqual(balanceDueOnDelivery(paid), 0);

// Legacy 50% payment counts toward full amount; remainder due on order.
const legacy = applyPaymentToOrder({ ...imm, paymentMethod: 'Import - 50% Deposit', importMode: 'deposit' }, { purpose: 'deposit', amount: 975 }, 975);
assert.ok(!legacy.isPaid);
assert.strictEqual(legacy.amountPaid, 975);
assert.strictEqual(amountDueNow(legacy), 975);
assert.strictEqual(balanceDueOnDelivery(legacy), 0);
assert.strictEqual(legacy.paymentStatus, 'IMPORT_PAYMENT_PENDING');

// COD remains 50/50.
const cod = { paymentMethod: 'Cash on Delivery', totalPrice: 1950, amountPaid: 0 };
assert.strictEqual(amountDueNow(cod), 975);
assert.strictEqual(balanceDueOnDelivery(cod), 975);

// Documents say Import full amount + included charges, no delivery balance.
const lines = documentLines({ ...confirm, _id: 'x1', orderItems: [{ name: 'Shoes', quantity: 1, price: 1750 }], itemsPrice: 1750, shippingPrice: 200 }, 'order-form').join('\n');
assert.ok(lines.includes('IMPORT'));
assert.ok(lines.includes('No payment due yet'));
assert.ok(lines.includes('After quote approval, full amount due on order: KSh 1950.00'));
assert.ok(lines.includes('supplier handling, shipping, customs and warehouse charges'));
assert.ok(!lines.includes('Balance due on delivery'));
assert.strictEqual(lines.split('supplier handling, shipping, customs and warehouse charges').length - 1, 1);
assert.ok(!lines.includes('50% deposit'));
assert.ok(!lines.includes('50% balance'));
console.log('test.import ALL PASS');
