// JEIEN buyer-feedback regression: 1750 items + 200 delivery = 1950.
// COD deposit 975, balance on delivery 975 (NOT 1950), delivery fee once.
const assert = require('assert');
const generateInvoice = require('./src/utils/pdf');
const { paymentPlanFor, computeDeliveryQuote } = require('./src/utils/delivery');

const order = {
  _id: 'calc-1', paymentMethod: 'Cash on Delivery',
  orderItems: [{ name: 'Item', quantity: 1, price: 1750 }],
  itemsPrice: 1750, shippingPrice: 200, totalPrice: 1950, amountPaid: 0,
  shippingZoneName: 'Nairobi CBD', deliveryMinimumFee: 200, deliveryMinimumAdjustment: 200,
  deliveryBreakdown: [
    { storeName: 'Vendor A', zoneName: 'Nairobi CBD', baseFee: 200, fee: 200, minimumAdjustment: 200 },
    { storeName: 'Vendor B', zoneName: 'Nairobi CBD', baseFee: 200, fee: 0 },
  ],
};
for (const kind of ['order-form', 'invoice']) {
  const lines = generateInvoice.documentLines(order, kind);
  const text = lines.join('\n');
  assert.match(text, /Subtotal: KSh 1750\.00/);
  assert.match(text, /Total: KSh 1950\.00/);
  assert.match(text, /50% deposit due now: KSh 975\.00/);
  assert.match(text, /50% balance due on delivery: KSh 975\.00/);
  assert.ok(!/Balance due[^:]*: KSh 1950/.test(text), `${kind}: balance must not be total`);
  assert.strictEqual((text.match(/KSh 200\.00/g) || []).length, 1, `${kind}: delivery fee once`);
}
const paid = { ...order, amountPaid: 975, depositPaid: true, paymentStatus: 'DEPOSIT_PAID' };
assert.match(generateInvoice.documentLines(paid, 'invoice').join('\n'), /50% deposit paid: KSh 975\.00/);
assert.match(generateInvoice.documentLines(paid, 'invoice').join('\n'), /50% balance due on delivery: KSh 975\.00/);

// All buyer choices (upfront, COD, both Import paths) from one server plan.
const plan = paymentPlanFor(order);
assert.deepStrictEqual(plan.paymentOptions.map(o => [o.plan, o.amountDueNow, o.balanceDueOnDelivery]),
  [['upfront-100', 1950, 0], ['cod-50-50', 975, 975], ['import-confirm-first', 0, 975], ['import-deposit-50-50', 975, 975]]);
// Odd total: exact half round2, balance is the remainder.
const odd = paymentPlanFor({ paymentMethod: 'Cash on Delivery', totalPrice: 1951, amountPaid: 0 });
assert.strictEqual(odd.depositAmount, 975.5);
assert.strictEqual(odd.balanceDueOnDelivery, 975.5);
// Multi-item/multi-vendor quote still one order-level fee total.
const quote = computeDeliveryQuote({ vendors: [
  { vendorId: 'a', baseFee: 200, quantity: 2 }, { vendorId: 'b', baseFee: 0, quantity: 1 },
] });
assert.strictEqual(quote.total, 200);
console.log('ALL CHECKOUT CALC TESTS PASS');
