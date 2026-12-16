// Mock-only guest checkout tests: no DB, no SMS, no email, no M-Pesa.
// Guests need phone + shipping address only; email optional/absent/invalid
// never blocks; no SMS/email dependency — seller contact + manual
// instructions come back in the response. Run: node test.guest-checkout.js
const assert = require('node:assert');
const fs = require('node:fs');
const Module = require('node:module');
const { Writable } = require('node:stream');

process.env.JWT_SECRET = 'mock-test-secret';
process.env.MPESA_SHORTCODE = '123456';
process.env.MPESA_PASSKEY = 'mock-passkey';
process.env.API_URL = 'https://example.test';
delete process.env.AFRICASTALKING_API_KEY;
delete process.env.AFRICASTALKING_USERNAME;
delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
delete process.env.EMAIL_FROM; delete process.env.EMAIL_PASS;

const state = {};
const reset = () => {
  state.products = new Map(); state.orders = new Map(); state.settings = new Map();
  state.payments = []; state.payouts = []; state.axiosCalls = []; state.sms = [];
  state.seq = 0; state.smsThrows = false;
};
reset();

const stubs = {
  'models/Product': { findById: async (id) => state.products.get(String(id)) || null },
  'models/Setting': {
    findOne: async ({ key }) => state.settings.has(key) ? { key, value: state.settings.get(key) } : null,
  },
  'models/Order': {
    findById: async (id) => state.orders.get(String(id)) || null,
    find: async () => [...state.orders.values()],
    create: async (data) => {
      const o = { _id: `ord${++state.seq}`, isPaid: false, status: 'pending',
        paymentStatus: 'PENDING', invoiceStatus: 'PENDING', createdAt: new Date().toISOString(), ...data };
      state.orders.set(o._id, o); return o;
    },
    save: async (o) => o,
    updateItemStatus: async () => ({}),
  },
  'models/Payment': {
    findOne: async ({ checkoutRequestID }) => state.payments.find((p) => p.checkoutRequestID === checkoutRequestID) || null,
    findByOrder: async (orderId) => state.payments.filter((p) => p.order === orderId),
    create: async (data) => { const p = { _id: `pay${++state.seq}`, ...data }; state.payments.push(p); return p; },
    save: async (p) => p,
  },
  'models/Payout': { create: async (d) => { state.payouts.push(d); return d; } },
  'config/db': { pool: { query: async () => ({ rows: [] }) } },
  'utils/sms': async (to, message) => {
    if (state.smsThrows) throw new Error('SMS provider down');
    state.sms.push({ to, message }); return { skipped: true, reason: 'sms_not_configured' };
  },
  'utils/mpesaToken': async () => 'mock-token',
  'utils/paymentReconciliation': { reconcileOrder: async (o) => o, reconcileOrders: async (o) => o },
  axios: {
    post: async (url, data) => {
      state.axiosCalls.push({ url, data });
      return { data: { CheckoutRequestID: `ws_CO_${state.axiosCalls.length}`, MerchantRequestID: 'm1', ResponseCode: '0' } };
    },
  },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  for (const [suffix, stub] of Object.entries(stubs)) {
    if (request === suffix || request.endsWith(suffix)) return stub;
  }
  return originalLoad.apply(this, arguments);
};
const orders = require('./src/controllers/orderController');
const payments = require('./src/controllers/paymentController');
const guest = require('./src/utils/guestCheckout');
const generateInvoice = require('./src/utils/pdf');
const sendSMS = require('./src/utils/sms'); // stubbed above; real util tested separately below
Module._load = originalLoad;

const call = async (handler, req) => {
  let code = 200; let body;
  const res = {
    status: (c) => { code = c; return res; },
    json: (b) => { body = b; return res; },
    send: (b) => { body = b; return res; },
  };
  await handler({ headers: {}, body: {}, params: {}, query: {}, ...req }, res);
  return { code, body };
};
const seedProduct = (over = {}) => {
  const p = { _id: 'prod1', name: 'Shoes', price: 500, stock: 5, images: ['a.jpg'],
    vendor: 'v1', vendorName: 'Amina', vendorStoreName: 'Amina Shop', vendorDeliveryFee: 100,
    vendorPhone: '0798765432', isApproved: true, isActive: true, ...over };
  state.products.set(p._id, p); return p;
};
const guestBody = (over = {}) => ({
  orderItems: [{ product: 'prod1', quantity: 2 }],
  phone: '0712345678',
  shippingAddress: { town: 'Nairobi', address: 'Kimathi Street', estate: 'CBD' },
  shippingPrice: 100, buyerAgreementAccepted: true, buyerAgreementVersion: 'buyer-v3.2',
  ...over,
});

(async () => {
  // ---- Guest creation: phone + address, NO email ----
  reset(); seedProduct();
  state.settings.set('support_phone', '+254 700 000 000'); // placeholder = unconfigured
  let r = await call(orders.addOrderItems, { body: guestBody() });
  assert.strictEqual(r.code, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.isGuest, true);
  assert.strictEqual(r.body.user, null);
  assert.strictEqual(r.body.guestPhone, '+254712345678');
  assert.strictEqual(r.body.guestEmail, null, 'no email stored, none fabricated');
  assert.strictEqual(r.body.guest.email, null);
  assert.strictEqual(r.body.totalPrice, 1200, 'server total 2x500 + KSh 200 Nairobi CBD minimum delivery fee (vendor base 100 topped up; client shippingPrice ignored)');
  assert.ok(r.body.guestToken && r.body.guestToken.length >= 32, 'tracking token returned once');
  assert.ok(!('guestTokenHash' in r.body), 'token hash never leaves the API');
  assert.strictEqual(r.body.tracking.phone, '+254712345678');
  // Manual seller contact instead of SMS/email confirmation
  assert.strictEqual(r.body.sellerContact[0].phone, '+254798765432');
  assert.strictEqual(r.body.sellerContact[0].storeName, 'Amina Shop');
  assert.ok(r.body.sellerContact[0].whatsapp.startsWith('https://wa.me/254798765432'));
  assert.strictEqual(r.body.supportContact.phone, null, 'placeholder support phone not presented as real');
  assert.match(r.body.manualInstructions, /No SMS or email confirmation/);
  assert.match(r.body.manualInstructions, /Contact the seller manually/);
  assert.match(r.body.manualInstructions, /\+254798765432/);
  assert.strictEqual(r.body.notifications.sms, 'not_configured');
  assert.strictEqual(r.body.notifications.email, 'not_configured');
  const guestOrder = state.orders.get(r.body._id);
  const guestToken = r.body.guestToken;
  assert.ok(guestOrder.guestTokenHash && guestOrder.guestTokenHash !== guestToken, 'only hash stored');
  console.log('PASS guest create: phone+address, no email, token once, manual seller contact');

  // ---- Email absent/empty/invalid never blocks; valid kept ----
  for (const email of [undefined, '', '   ', 'not-an-email', 'a@b']) {
    r = await call(orders.addOrderItems, { body: guestBody({ email }) });
    assert.strictEqual(r.code, 201, `email=${email} must not block checkout`);
    assert.strictEqual(r.body.guestEmail, null);
  }
  r = await call(orders.addOrderItems, { body: guestBody({ email: ' Buyer@Example.COM ' }) });
  assert.strictEqual(r.code, 201); assert.strictEqual(r.body.guestEmail, 'buyer@example.com');
  console.log('PASS guest email: absent/empty/invalid -> null, valid kept, never a failure');

  // ---- Phone + shipping address are the required pair ----
  r = await call(orders.addOrderItems, { body: guestBody({ phone: undefined }) });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /Phone number is required/);
  r = await call(orders.addOrderItems, { body: guestBody({ phone: '12345' }) });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /valid Kenyan phone/);
  r = await call(orders.addOrderItems, { body: guestBody({ shippingAddress: undefined }) });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /Shipping address is required/);
  r = await call(orders.addOrderItems, { body: guestBody({ shippingAddress: {} }) });
  assert.strictEqual(r.code, 400);
  r = await call(orders.addOrderItems, { body: guestBody({ shippingAddress: 'Kimathi Street, Nairobi' }) });
  assert.strictEqual(r.code, 201, 'string address accepted');
  assert.strictEqual(r.body.shippingAddress.address, 'Kimathi Street, Nairobi');
  r = await call(orders.addOrderItems, {
    body: { orderItems: [{ product: 'prod1', quantity: 1 }],
      shippingAddress: { phone: '254712345678', town: 'Mombasa' }, buyerAgreementAccepted: true },
  });
  assert.strictEqual(r.code, 201, 'phone inside shippingAddress accepted');
  assert.strictEqual(r.body.guestPhone, '+254712345678');
  console.log('PASS guest required fields: phone + address only, flexible shapes');

  // ---- SMS failure never fails the order ----
  state.smsThrows = true;
  r = await call(orders.addOrderItems, { body: guestBody() });
  assert.strictEqual(r.code, 201, 'order succeeds even if SMS throws');
  state.smsThrows = false;
  console.log('PASS notifications fail-soft: SMS throw does not fail checkout');

  // ---- Auth checkout unchanged: no phone/address/email needed ----
  r = await call(orders.addOrderItems, {
    user: { _id: 'buyer1', role: 'user' },
    body: { orderItems: [{ product: 'prod1', quantity: 1 }], buyerAgreementAccepted: true },
  });
  assert.strictEqual(r.code, 201); assert.strictEqual(r.body.isGuest, false);
  assert.strictEqual(r.body.user, 'buyer1'); assert.ok(!r.body.guestToken);
  assert.match(r.body.manualInstructions, /Contact the seller manually/);
  console.log('PASS auth checkout: buyer agreement accepted, no email needed');

  // ---- Tracking: phone+id or token; wrong proof = not found ----
  r = await call(orders.trackGuestOrder, { body: { orderId: guestOrder._id, phone: '712345678' } });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.body._id, guestOrder._id);
  assert.ok(!('guestTokenHash' in r.body));
  assert.match(r.body.manualInstructions, /Contact the seller manually/);
  r = await call(orders.trackGuestOrder, { body: { orderId: guestOrder._id, guestToken } });
  assert.strictEqual(r.code, 200, 'token-only tracking');
  r = await call(orders.trackGuestOrder, { params: { id: guestOrder._id }, query: { phone: '+254712345678' } });
  assert.strictEqual(r.code, 200, 'GET track/:id?phone=');
  r = await call(orders.trackGuestOrder, { body: { orderId: guestOrder._id, phone: '0799999999' } });
  assert.strictEqual(r.code, 404, 'wrong phone reads as not found');
  r = await call(orders.trackGuestOrder, { body: { orderId: guestOrder._id, guestToken: 'wrong' } });
  assert.strictEqual(r.code, 404);
  r = await call(orders.trackGuestOrder, { body: { orderId: guestOrder._id } });
  assert.strictEqual(r.code, 400, 'no proof at all');
  r = await call(orders.getOrderById, { params: { id: guestOrder._id }, query: { phone: '0712345678' } });
  assert.strictEqual(r.code, 200, 'guest get-by-id with phone');
  r = await call(orders.getOrderById, { params: { id: guestOrder._id } });
  assert.strictEqual(r.code, 401, 'anonymous get-by-id without proof rejected');
  r = await call(orders.getOrderById, { params: { id: guestOrder._id }, user: { _id: 'stranger', role: 'user' } });
  assert.strictEqual(r.code, 401);
  console.log('PASS tracking: phone+id / token, wrong proof hidden, manual contact included');

  // ---- Invoice works for guests, no email ----
  r = await call(orders.getOrderInvoice, {
    params: { id: guestOrder._id }, query: { phone: '0712345678', format: 'json' },
  });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(r.body.invoiceStatus, 'PENDING');
  assert.strictEqual(r.body.buyer.phone, '+254712345678');
  assert.strictEqual(r.body.buyer.email, null);
  assert.strictEqual(r.body.balanceDue, 1200);
  assert.match(r.body.manualInstructions, /Contact the seller manually/);
  r = await call(orders.getOrderInvoice, { params: { id: guestOrder._id }, query: { format: 'json' } });
  assert.strictEqual(r.code, 401, 'invoice needs owner/guest proof');
  const lines = generateInvoice.invoiceBuyerLines({ ...guestOrder, sellerContact: [{ storeName: 'Amina Shop', phone: '+254798765432' }] });
  assert.ok(lines.some((l) => l.includes('+254712345678')), 'PDF shows buyer phone');
  assert.ok(!lines.some((l) => /Email:/.test(l)), 'PDF shows no fabricated email');
  assert.ok(lines.some((l) => /Seller contact/.test(l)));
  const chunks = [];
  const sink = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
  sink.setHeader = () => {};
  generateInvoice({ ...guestOrder, orderItems: guestOrder.orderItems }, sink);
  await new Promise((resolve) => sink.on('finish', resolve));
  assert.strictEqual(Buffer.concat(chunks).subarray(0, 4).toString(), '%PDF');
  console.log('PASS invoice: guest JSON + PDF, phone/address, no email, seller contact');

  // ---- STK push to buyer phone ----
  reset(); seedProduct();
  r = await call(orders.addOrderItems, { body: guestBody() });
  const ord = state.orders.get(r.body._id); const tok = r.body.guestToken;
  r = await call(payments.initiateStkPush, { body: { orderId: ord._id } });
  assert.strictEqual(r.code, 403, 'no phone/token proof, no STK');
  assert.strictEqual(state.axiosCalls.length, 0);
  r = await call(payments.initiateStkPush, { body: { orderId: ord._id, phone: '0712345678' } });
  assert.strictEqual(r.code, 200, JSON.stringify(r.body));
  assert.strictEqual(state.axiosCalls[0].data.PartyA, '254712345678', 'STK to buyer checkout phone');
  assert.strictEqual(state.axiosCalls[0].data.Amount, 1200);
  assert.strictEqual(state.payments[0].user, null, 'guest payment has no account');
  assert.match(r.body.manualInstructions, /Contact the seller manually/);
  r = await call(payments.initiateStkPush, { body: { orderId: ord._id, phoneNumber: '0799999999' } });
  assert.strictEqual(r.code, 403, 'phone proof cannot redirect STK to another number');
  r = await call(payments.initiateStkPush, { body: { orderId: ord._id, phoneNumber: '0799999999', guestToken: tok } });
  assert.strictEqual(r.code, 200, 'token holder may pay from another number');
  assert.strictEqual(state.axiosCalls.at(-1).data.PartyA, '254799999999');
  // auth owner still works, stranger does not
  const authOrder = { _id: 'auth1', user: { _id: 'buyer1' }, totalPrice: 500, isPaid: false, status: 'pending', orderItems: [] };
  state.orders.set('auth1', authOrder);
  r = await call(payments.initiateStkPush, { user: { _id: 'buyer1', role: 'user' }, body: { orderId: 'auth1', phoneNumber: '0712345678' } });
  assert.strictEqual(r.code, 200);
  r = await call(payments.initiateStkPush, { user: { _id: 'stranger', role: 'user' }, body: { orderId: 'auth1', phoneNumber: '0712345678' } });
  assert.strictEqual(r.code, 403);
  console.log('PASS STK: guest defaults to checkout phone, redirect needs token, auth unchanged');

  // ---- Callback settles guest order, no email dependence ----
  const pay = state.payments[0];
  r = await call(payments.mpesaCallback, { body: { Body: { stkCallback: {
    MerchantRequestID: 'm1', CheckoutRequestID: pay.checkoutRequestID, ResultCode: 0, ResultDesc: 'ok',
    CallbackMetadata: { Item: [
      { Name: 'Amount', Value: 1200 },
      { Name: 'MpesaReceiptNumber', Value: 'MOCKGUEST1' },
      { Name: 'PhoneNumber', Value: 254712345678 },
    ] },
  } } } });
  assert.strictEqual(ord.isPaid, true);
  assert.strictEqual(ord.invoiceStatus, 'PAID');
  assert.strictEqual(ord.paymentResult.email_address, '', 'no fabricated email on payment');
  r = await call(payments.getPaymentStatus, { params: { orderId: ord._id }, query: { phone: '0712345678' } });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.body.paymentStatus, 'PAID');
  assert.strictEqual(r.body.latestPayment.mpesaReceiptNumber, 'MOCKGUEST1');
  r = await call(payments.getPaymentStatus, { params: { orderId: ord._id }, query: { phone: '0799999999' } });
  assert.strictEqual(r.code, 404);
  r = await call(orders.getOrderInvoice, { params: { id: ord._id }, query: { guestToken: tok, format: 'json' } });
  assert.strictEqual(r.body.invoiceStatus, 'PAID'); assert.strictEqual(r.body.balanceDue, 0);
  console.log('PASS callback/status/invoice: guest order PAID without email');

  // ---- Guest confirms receipt (complete) with token, payouts once ----
  r = await call(orders.updateOrderToCompleted, { params: { id: ord._id }, body: { guestToken: tok } });
  assert.strictEqual(r.code, 200); assert.strictEqual(state.payouts.length, 1);
  r = await call(orders.updateOrderToCompleted, { params: { id: ord._id }, body: { guestToken: tok } });
  assert.strictEqual(state.payouts.length, 1, 'idempotent');
  console.log('PASS guest complete: token proof, single payout');

  // ---- Real SMS/email utils: unconfigured = skip, never throw ----
  const realSms = (() => {
    const m = new Module('sms'); m.filename = require.resolve('./src/utils/sms');
    new Function('module', 'exports', 'require', fs.readFileSync(m.filename, 'utf8'))(m, m.exports, require);
    return m.exports;
  })();
  assert.deepStrictEqual(await realSms('+254712345678', 'hi'), { skipped: true, reason: 'sms_not_configured' });
  const { sendEmail } = require('./src/utils/email');
  assert.deepStrictEqual(await sendEmail({ email: null, subject: 'x', message: 'y' }),
    { skipped: true, reason: 'email_not_configured' });
  assert.deepStrictEqual(await sendEmail({ email: 'a@example.com', subject: 'x', message: 'y' }),
    { skipped: true, reason: 'email_not_configured' });
  console.log('PASS sms/email utils: not configured -> skipped, never throw');

  // ---- Schema + row mapping + lazy migration SQL ----
  const schema = fs.readFileSync('./src/db/schema.sql', 'utf8');
  assert.match(schema, /ALTER TABLE orders ALTER COLUMN user_id DROP NOT NULL/);
  assert.match(schema, /ALTER TABLE payments ALTER COLUMN user_id DROP NOT NULL/);
  for (const col of ['guest_name', 'guest_phone', 'guest_email', 'guest_token_hash', 'is_guest']) {
    assert.ok(schema.includes(col), `schema has ${col}`);
  }
  const sqlRun = [];
  await guest.ensureGuestSchema({ query: async (sql) => { sqlRun.push(sql); return { rows: [] }; } });
  assert.ok(sqlRun.some((s) => /DROP NOT NULL/.test(s)) && sqlRun.length >= 8);
  const { rowToOrder } = (() => {
    const m = new Module('order-model'); m.filename = require.resolve('./src/models/Order');
    const modelRequire = Module.createRequire(m.filename);
    new Function('module', 'exports', 'require', fs.readFileSync(m.filename, 'utf8'))(
      m, m.exports, (req) => (req.endsWith('config/db') ? { pool: {} } : modelRequire(req)));
    return m.exports;
  })();
  const row = rowToOrder({ id: 'g1', user_id: null, is_guest: true, guest_phone: '+254712345678',
    guest_email: null, is_paid: false, status: 'pending', total_price: '1100', shipping_address: { town: 'Nairobi' } });
  assert.strictEqual(row.isGuest, true); assert.strictEqual(row.userPhone, '+254712345678');
  assert.strictEqual(row.userEmail, null); assert.strictEqual(row.invoiceStatus, 'PENDING');
  console.log('PASS schema/row: nullable user, guest columns, lazy ALTERs, guest row mapping');

  console.log('ALL GUEST CHECKOUT MOCK TESTS PASS');
})().catch((e) => { console.error('FAIL:', e); process.exit(1); });
