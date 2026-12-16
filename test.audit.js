// Mock-only audit tests: no DB, no SMS, no M-Pesa, no secrets.
// Covers invoice PAID, vendor phone-only, quick product, checkout/payment
// and roles. Run: node test.audit.js
const assert = require('node:assert');
const Module = require('node:module');

process.env.JWT_SECRET = 'mock-test-secret';
process.env.MPESA_SHORTCODE = '123456';
process.env.MPESA_PASSKEY = 'mock-passkey';
process.env.API_URL = 'https://example.test';

// ---------- shared mock state ----------
const state = {};
const reset = () => {
  state.users = []; state.products = new Map(); state.orders = new Map();
  state.settings = new Map(); state.payouts = []; state.payments = [];
  state.axiosCalls = []; state.reconcileCalls = 0; state.seq = 0;
  state.productFindFilter = null;
};
reset();

const UserStub = {
  findOne: async (q) => state.users.find((u) =>
    Object.entries(q).every(([k, v]) => u[k] === v)) || null,
  findById: async (id) => state.users.find((u) => String(u._id) === String(id)) || null,
  find: async () => state.users,
  create: async (data) => { const u = { _id: `u${++state.seq}`, isVerified: false, ...data }; state.users.push(u); return u; },
  save: async (u) => u,
};
const SettingStub = {
  findOne: async ({ key }) => state.settings.has(key) ? { key, value: state.settings.get(key) } : null,
  find: async () => [],
};
const ProductStub = {
  findById: async (id) => state.products.get(String(id)) || null,
  find: async (filter) => { state.productFindFilter = filter; return []; },
  create: async (data) => { const p = { _id: `p${++state.seq}`, ...data }; state.products.set(p._id, p); return p; },
  save: async (p) => p,
  countDocuments: async () => 0,
};
const OrderStub = {
  findById: async (id) => state.orders.get(String(id)) || null,
  find: async () => [...state.orders.values()],
  create: async (data) => {
    const o = { _id: `o${++state.seq}`, isPaid: false, status: 'pending', paymentStatus: 'PENDING', invoiceStatus: 'PENDING', ...data };
    state.orders.set(o._id, o); return o;
  },
  save: async (o) => o,
  updateItemStatus: async () => ({}),
};
const PaymentStub = {
  findOne: async ({ checkoutRequestID }) => state.payments.find((p) => p.checkoutRequestID === checkoutRequestID) || null,
  create: async (data) => { const p = { _id: `pay${++state.seq}`, ...data }; state.payments.push(p); return p; },
  save: async (p) => p,
  find: async () => state.payments,
};
const stubs = {
  'models/User': UserStub,
  'models/Setting': SettingStub,
  'models/Product': ProductStub,
  'models/Order': OrderStub,
  'models/Payment': PaymentStub,
  'models/Payout': { create: async (d) => { state.payouts.push(d); return d; } },
  'models/Notification': { create: async () => ({}) },
  'models/ActionLog': { create: async () => ({}), find: async () => [] },
  'models/Message': { create: async () => ({}), find: async () => [] },
  'models/Follow': { findOne: async () => null, find: async () => [] },
  'models/Dispute': { findById: async () => state.dispute || null, create: async (d) => ({ _id: 'd1', ...d }) },
  'config/db': { pool: { query: async () => ({ rows: [] }) } },
  'utils/sms': async () => {},
  'utils/mpesaToken': async () => 'mock-token',
  'utils/paymentReconciliation': {
    reconcileOrder: async (o) => o,
    reconcileOrders: async (orders) => { state.reconcileCalls++; return orders; },
    // Load the real reconciler with axios stubbed: it pulls in
    // darajaHttp, which binds axios at load time — without this the
    // mock STK push would use the real axios and hit the network.
    createReconciler: (() => {
      const orig = Module._load;
      Module._load = function (request, parent, isMain) {
        if (request === 'axios') return {
          post: async (url, data) => {
            state.axiosCalls.push({ url, data });
            return { data: { CheckoutRequestID: 'ws_CO_MOCK', MerchantRequestID: 'm1', ResponseCode: '0' } };
          },
          get: async () => ({ data: { access_token: 'mock-token' } }),
        };
        return orig.apply(this, arguments);
      };
      try { return require('./src/utils/paymentReconciliation').createReconciler; }
      finally { Module._load = orig; }
    })(),
  },
  axios: {
    post: async (url, data) => {
      state.axiosCalls.push({ url, data });
      return { data: { CheckoutRequestID: 'ws_CO_MOCK', MerchantRequestID: 'm1', ResponseCode: '0' } };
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

const auth = require('./src/controllers/authController');
const orders = require('./src/controllers/orderController');
const payments = require('./src/controllers/paymentController');
const products = require('./src/controllers/productController');
const admin = require('./src/controllers/adminController');
const vendorCtl = require('./src/controllers/vendorController');
const disputeCtl = require('./src/controllers/disputeController');
const { admin: adminMw, vendor: vendorMw, optionalProtect } = require('./src/middleware/authMiddleware');
const { phoneOnlyVendorLogin, buildQuickProduct } = require('./src/utils/vendorPhone');
const { normalizePhone } = require('./src/utils/vendorOtp');
const generateInvoice = require('./src/utils/pdf');
const jwt = require('jsonwebtoken');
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
  const p = { _id: 'prod1', name: 'Shoes', price: 500, stock: 5, images: ['a.jpg'], vendor: 'v1', vendorDeliveryFee: 100, isApproved: true, isActive: true, ...over };
  state.products.set(p._id, p); return p;
};
const seedOrder = (over = {}) => {
  const o = { _id: 'ord1', user: { _id: 'buyer1' }, totalPrice: 1100, isPaid: false, status: 'pending', orderItems: [{ _id: 'i1', vendor: 'v1', price: 500, quantity: 2 }], ...over };
  state.orders.set(o._id, o); return o;
};

(async () => {
  // ---- Roles: public registration cannot mint an admin ----
  reset();
  let r = await call(auth.registerUser, { body: { name: 'Eve', phone: '0712345678', role: 'admin' } });
  assert.strictEqual(r.code, 400); assert.strictEqual(state.users.length, 0);
  console.log('PASS roles: register role=admin rejected');

  r = await call(auth.registerUser, { body: { name: 'Buyer', phone: '0712345678' } });
  assert.strictEqual(r.code, 201); assert.strictEqual(state.users[0].phone, '+254712345678');
  r = await call(auth.registerUser, { body: { name: 'Dup', phone: '254712345678' } });
  assert.strictEqual(r.code, 400, 'same phone in another format is a duplicate');
  r = await call(auth.registerUser, { body: { name: 'Vend', phone: '+254 712 345 678', role: 'vendor', vendorAgreementAccepted:true, vendorAgreementTicks:[true,true,true,true,true,true] } });
  assert.strictEqual(r.code, 400, 'buyer phone cannot also register as vendor');
  console.log('PASS roles: one phone = one account across formats/roles');

  // ---- Login: phone formats + passwordless account is 401, not 500 ----
  r = await call(auth.loginUser, { body: { phone: '712345678' } });
  assert.strictEqual(r.code, 200);
  state.users.push({ _id: 'v9', name: 'Vend', email: 'v@example.test', password: null, role: 'vendor', phone: '+254798765432' });
  r = await call(auth.loginUser, { body: { email: 'v@example.test', password: 'whatever' } });
  assert.strictEqual(r.code, 401);
  console.log('PASS login: bare 712… works; null-password email login is 401');

  // ---- Vendor phone-only ----
  reset();
  assert.strictEqual(normalizePhone('0101234567'), '+254101234567');
  assert.strictEqual(normalizePhone('112345678'), '+254112345678');
  let v = await phoneOnlyVendorLogin({ User: UserStub, body: { phone: '0712345678', name: 'Amina', storeName: 'Amina Shop', vendorAgreementAccepted:true, vendorAgreementTicks:[true,true,true,true,true,true] } });
  assert.strictEqual(v.created, true); assert.strictEqual(v.user.vendorStatus, 'pending');
  assert.strictEqual(v.user.isVerified, false); assert.strictEqual(v.user.password, null);
  v = await phoneOnlyVendorLogin({ User: UserStub, body: { phone: '254712345678', name: 'Attacker' } });
  assert.strictEqual(v.created, false); assert.strictEqual(v.user.name, 'Amina');
  state.users.push({ _id: 'adm', email: 'boss@example.test', phone: '+254700000001', role: 'admin' });
  await assert.rejects(
    () => phoneOnlyVendorLogin({ User: UserStub, body: { phone: '0798765432', email: 'boss@example.test' } }),
    (e) => e.status === 409);
  console.log('PASS vendor phone-only: create/repeat pending+unverified, email squat 409');

  // ---- Quick product ----
  assert.throws(() => buildQuickProduct({ body: { name: '  ', price: 5, description: 'y' }, files: [{ path: 'x' }], vendorId: 'v' }), /required/);
  assert.throws(() => buildQuickProduct({ body: { name: 'x', price: 5, description: 'y', stock: -1 }, files: [{ path: 'x' }], vendorId: 'v' }), /stock/);
  const qp = buildQuickProduct({ body: { name: 'Watch', price: '10', description: 'Nice' }, files: [{ path: 'x.jpg' }], vendorId: 'v1' });
  assert.strictEqual(qp.isApproved, false); assert.strictEqual(qp.isActive, false);
  console.log('PASS quick product: pending+inactive, blank name/negative stock rejected');

  // ---- Product visibility / approval ----
  reset(); seedProduct({ isApproved: false, isActive: false });
  r = await call(products.getProductById, { params: { id: 'prod1' } });
  assert.strictEqual(r.code, 404, 'pending product hidden from public');
  r = await call(products.getProductById, { params: { id: 'prod1' }, user: { _id: 'v1', role: 'vendor' } });
  assert.strictEqual(r.code, 200, 'owner can preview pending product');
  r = await call(products.createProduct, { user: { _id: 'v1', role: 'vendor', vendorAgreementVersion: 'vendor-v3.2' }, files: [], body: { name: 'Hat', price: 100, description: 'd', category: 'Fashion', stock: 3 } });
  assert.strictEqual(r.code, 201); assert.strictEqual(r.body.isApproved, false); assert.strictEqual(r.body.isActive, false);
  const live = seedProduct({ _id: 'prod2' });
  r = await call(products.updateProduct, { params: { id: 'prod2' }, user: { _id: 'v1', role: 'vendor' }, files: [], body: { price: 600 } });
  assert.strictEqual(r.body.isApproved, false); assert.strictEqual(r.body.isActive, false, 'vendor edit hides until re-approval');
  assert.strictEqual(live.price, 600);
  console.log('PASS products: pending hidden, create pending+inactive, edit re-pends');

  // ---- Checkout: server-side pricing ----
  reset(); seedProduct();
  r = await call(orders.addOrderItems, {
    user: { _id: 'buyer1', role: 'user' },
    body: { buyerAgreementAccepted: true, orderItems: [{ product: 'prod1', quantity: 2, price: 1 }], shippingPrice: 100, totalPrice: 1, itemsPrice: 2, shippingAddress: { town: 'Nairobi' } },
  });
  assert.strictEqual(r.code, 201);
  assert.strictEqual(r.body.totalPrice, 1200, 'tampered total ignored: 2x500 + KSh 200 Nairobi CBD minimum delivery fee (vendor base 100 topped up; client shippingPrice ignored)');
  assert.strictEqual(r.body.deliveryFee, 200); assert.strictEqual(r.body.shippingPrice, 200);
  assert.strictEqual(r.body.orderItems[0].price, 500);
  r = await call(orders.addOrderItems, { user: { _id: 'b' }, body: { buyerAgreementAccepted: true, orderItems: [{ product: 'prod1', quantity: 99 }] } });
  assert.strictEqual(r.code, 400, 'over-stock rejected');
  r = await call(orders.addOrderItems, { user: { _id: 'b' }, body: { buyerAgreementAccepted: true, orderItems: [{ product: 'prod1', quantity: 1.5 }] } });
  assert.strictEqual(r.code, 400, 'fractional quantity rejected');
  seedProduct({ _id: 'pend', isApproved: false, isActive: false });
  r = await call(orders.addOrderItems, { user: { _id: 'b' }, body: { buyerAgreementAccepted: true, orderItems: [{ product: 'pend', quantity: 1 }] } });
  assert.strictEqual(r.code, 400, 'pending product cannot be bought');
  state.settings.set('coupon_SAVE10', JSON.stringify({ code: 'SAVE10', discountType: 'percentage', discountValue: 10, isActive: true }));
  r = await call(orders.addOrderItems, { user: { _id: 'b' }, body: { buyerAgreementAccepted: true, orderItems: [{ product: 'prod1', quantity: 2 }], couponCode: 'save10' } });
  assert.strictEqual(r.code, 201); assert.strictEqual(r.body.totalPrice, 1100, 'server-validated coupon: 900 items + 200 CBD minimum delivery fee');
  r = await call(orders.addOrderItems, { user: { _id: 'b' }, body: { buyerAgreementAccepted: true, orderItems: [{ product: 'prod1', quantity: 1 }], couponCode: 'NOPE' } });
  assert.strictEqual(r.code, 400, 'unknown coupon rejected');
  console.log('PASS checkout: DB pricing, stock/pending/qty guards, coupon server-side');

  // ---- Mark-paid / complete guards ----
  reset(); seedOrder();
  r = await call(orders.updateOrderToPaid, { params: { id: 'ord1' }, user: { _id: 'buyer1', role: 'user' }, body: {} });
  assert.strictEqual(r.code, 403, 'buyer cannot mark own order paid');
  r = await call(orders.updateOrderToCompleted, { params: { id: 'ord1' }, user: { _id: 'buyer1', role: 'user' } });
  assert.strictEqual(r.code, 400); assert.strictEqual(state.payouts.length, 0, 'unpaid completion pays nobody');
  r = await call(orders.updateOrderToPaid, { params: { id: 'ord1' }, user: { _id: 'adm', role: 'admin' }, body: {} });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.body.invoiceStatus, 'PAID'); assert.strictEqual(r.body.status, 'paid');
  r = await call(orders.updateOrderToCompleted, { params: { id: 'ord1' }, user: { _id: 'buyer1', role: 'user' } });
  assert.strictEqual(r.code, 200); assert.strictEqual(state.payouts.length, 1);
  r = await call(orders.updateOrderToCompleted, { params: { id: 'ord1' }, user: { _id: 'buyer1', role: 'user' } });
  assert.strictEqual(state.payouts.length, 1, 'repeat complete is idempotent, no duplicate payout');
  console.log('PASS payment guards: admin-only mark-paid PAID, complete paid-only + idempotent');

  // ---- STK push: ownership + server amount ----
  reset(); seedOrder({ totalPrice: 1100.50 });
  r = await call(payments.initiateStkPush, { user: { _id: 'someone-else', role: 'user' }, body: { orderId: 'ord1', phoneNumber: '0712345678', amount: 1 } });
  assert.strictEqual(r.code, 403); assert.strictEqual(state.axiosCalls.length, 0);
  r = await call(payments.initiateStkPush, { user: { _id: 'buyer1', role: 'user' }, body: { orderId: 'ord1', phoneNumber: '0712345678', amount: 1 } });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(state.axiosCalls[0].data.Amount, 1101, 'amount = ceil(order total), client amount ignored');
  assert.strictEqual(state.axiosCalls[0].data.PartyA, '254712345678');
  assert.strictEqual(state.payments[0].amount, 1101);
  seedOrder({ _id: 'ord2', isPaid: true, status: 'paid' });
  r = await call(payments.initiateStkPush, { user: { _id: 'buyer1', role: 'user' }, body: { orderId: 'ord2', phoneNumber: '0712345678' } });
  assert.strictEqual(r.code, 400, 'already-paid order cannot be paid again');
  console.log('PASS STK push: owner-only, server amount, phone normalized, no double-pay');

  // ---- Callback: underpayment + PAID without status regression ----
  const cb = (amount) => ({ body: { Body: { stkCallback: {
    MerchantRequestID: 'm1', CheckoutRequestID: 'ws_CO_MOCK', ResultCode: 0, ResultDesc: 'ok',
    CallbackMetadata: { Item: [
      { Name: 'Amount', Value: amount },
      { Name: 'MpesaReceiptNumber', Value: 'MOCK123' },
      { Name: 'PhoneNumber', Value: 254712345678 },
    ] },
  } } } });
  const order = state.orders.get('ord1'); order.status = 'delivered';
  r = await call(payments.mpesaCallback, cb(1));
  assert.strictEqual(order.isPaid, false, 'KSh 1 callback does not settle KSh 1101 order');
  r = await call(payments.mpesaCallback, cb(1101));
  assert.strictEqual(order.isPaid, true);
  assert.strictEqual(order.invoiceStatus, 'PAID'); assert.strictEqual(order.paymentStatus, 'PAID');
  assert.strictEqual(order.status, 'delivered', 'paid callback does not regress delivered status');
  console.log('PASS callback: underpayment rejected, full payment -> PAID, no regression');

  // ---- Reconciliation underpayment + invoice helpers ----
  const { createReconciler } = stubs['utils/paymentReconciliation'];
  const rec = createReconciler({
    now: () => Date.now(), queryStkPush: async () => ({ ResultCode: 0 }),
    Payment: { findByOrder: async () => [{ status: 'completed', amount: 1 }], save: async (p) => p },
    Order: { save: async (o) => o },
  });
  const underpaid = { _id: 'x', isPaid: false, status: 'pending', totalPrice: 1100 };
  await rec.reconcileOrder(underpaid);
  assert.strictEqual(underpaid.isPaid, false, 'completed underpayment does not heal to PAID');
  assert.strictEqual(generateInvoice.invoicePaymentStatus({ isPaid: true }), 'PAID');
  assert.strictEqual(generateInvoice.invoicePaymentStatus({ isPaid: false, status: 'paid' }), 'PENDING');
  const { rowToOrder } = (() => {
    // Load the real model with a stubbed pool to test row normalization.
    const m = new Module('order-model'); m.filename = require.resolve('./src/models/Order');
    const src = require('fs').readFileSync(m.filename, 'utf8');
    const fn = new Function('module', 'exports', 'require', src);
    fn(m, m.exports, (req) => req.endsWith('config/db') ? { pool: {} } : Module.createRequire(m.filename)(req));
    return m.exports;
  })();
  assert.strictEqual(rowToOrder({ id: '1', is_paid: true, status: 'PENDING', total_price: '10' }).invoiceStatus, 'PAID');
  assert.strictEqual(rowToOrder({ id: '1', is_paid: true, status: 'PENDING', total_price: '10' }).status, 'paid');
  assert.strictEqual(rowToOrder({ id: '1', is_paid: false, status: 'paid', total_price: '10' }).status, 'pending');
  assert.strictEqual(rowToOrder({ id: '1', is_paid: false, status: 'paid', total_price: '10' }).invoiceStatus, 'PENDING');
  console.log('PASS invoice PAID: reconciliation guard, PDF status, row normalization both ways');

  // ---- Middleware roles ----
  const mw = (fn, role) => { let next = false; let code = 200;
    fn({ user: { _id: 'x', role } }, { status: (c) => { code = c; return { json: () => {} }; } }, () => { next = true; });
    return { next, code }; };
  assert.strictEqual(mw(adminMw, 'user').next, false);
  assert.strictEqual(mw(adminMw, 'vendor').next, false);
  assert.strictEqual(mw(adminMw, 'admin').next, true);
  assert.strictEqual(mw(vendorMw, 'user').next, false);
  assert.strictEqual(mw(vendorMw, 'vendor').next, true);
  reset(); state.users.push({ _id: 'v1', role: 'vendor' });
  let req = { headers: {} }; let nexted = false;
  await optionalProtect(req, {}, () => { nexted = true; });
  assert.ok(nexted && !req.user, 'guest passes optionalProtect');
  req = { headers: { authorization: `Bearer ${jwt.sign({ id: 'v1' }, process.env.JWT_SECRET)}` } };
  await optionalProtect(req, {}, () => {});
  assert.strictEqual(req.user._id, 'v1');
  console.log('PASS roles middleware: admin/vendor gates + optionalProtect guest/owner');

  // ---- Admin hardening ----
  reset();
  r = await call(admin.createAdminUser, { user: { role: 'admin' }, body: { name: 'A', email: 'a@example.test', role: 'admin' } });
  assert.strictEqual(r.code, 400, 'no default password123');
  r = await call(admin.createAdminUser, { user: { role: 'admin' }, body: { name: 'A', email: 'a@example.test', role: 'admin', password: 'long-enough' } });
  assert.strictEqual(r.code, 201); assert.ok(!('password' in r.body), 'password hash never returned');
  const p = seedProduct({ isApproved: true, isActive: true });
  r = await call(admin.approveProduct, { params: { id: 'prod1' }, body: { isApproved: 'false' } });
  assert.strictEqual(r.body.isApproved, false, "string 'false' does not approve");
  assert.strictEqual(r.body.isActive, false);
  seedOrder();
  r = await call(admin.updateOrderStatus, { params: { id: 'ord1' }, body: { status: 'banana' } });
  assert.strictEqual(r.code, 400);
  r = await call(admin.updateOrderStatus, { params: { id: 'ord1' }, body: { status: 'paid' } });
  assert.strictEqual(r.body.isPaid, true); assert.ok(r.body.paidAt);
  r = await call(admin.getAllOrders, {});
  assert.strictEqual(state.reconcileCalls, 1, 'admin order list reconciles PAID like buyer views');
  console.log('PASS admin: no default password/hash leak, approve/status validation, orders reconcile');

  // ---- Vendor profile + dispute participation ----
  reset(); state.users.push({ _id: 'v1', name: 'Amina', role: 'vendor', vendorStatus: 'pending', isVerified: false, createdAt: new Date() });
  r = await call(vendorCtl.getVendorProfile, { params: { id: 'v1' } });
  assert.strictEqual(r.body.vendor.isVerified, false, 'pending vendor not shown verified');
  assert.strictEqual(state.productFindFilter.isApproved, true, 'vendor catalogue is approved-only');
  seedOrder();
  r = await call(disputeCtl.createDispute, { user: { _id: 'stranger', role: 'user' }, body: { orderId: 'ord1', reason: 'x', description: 'y' } });
  assert.strictEqual(r.code, 403, 'stranger cannot dispute someone else\'s order');
  console.log('PASS vendor/dispute: honest verified flag, approved-only, participants only');

  console.log('ALL AUDIT MOCK TESTS PASS');
})().catch((e) => { console.error('FAIL:', e); process.exit(1); });
