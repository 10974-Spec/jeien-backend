// Regression test: a successful M-Pesa callback must mark the order paid.
//
// Bug: Safaricom sends TransactionDate as YYYYMMDDHHmmss (e.g. 20261210192942).
// The callback stored that raw value into payments.transaction_date, a
// TIMESTAMPTZ column. PostgreSQL rejects it ("date/time field value out of
// range"), Payment.save() threw, and the order update below it never ran —
// so paid orders stayed PENDING / Unpaid on the invoice and admin view.
//
// Run: node test.payment-callback.js
const assert = require('node:assert');
const Module = require('node:module');

// --- Stub the controller's dependencies before requiring it ---
const payment = {
    _id: 'pay-1',
    order: 'order-1',
    user: 'user-1',
    amount: 20,
    phoneNumber: '254746917511',
    checkoutRequestID: 'ws_CO_TEST123',
    status: 'pending',
};
const order = {
    _id: 'order-1',
    user: { email: 'caprufru@gmail.com', phone: '0746917511' },
    shippingAddress: { phone: '0746917511' },
    isPaid: false,
    paidAt: null,
    status: 'pending',
};

const PaymentStub = {
    findOne: async () => payment,
    save: async (p) => {
        // Emulate PostgreSQL TIMESTAMPTZ input validation: a raw
        // YYYYMMDDHHmmss value is rejected, ISO strings / null are accepted.
        if (p.transactionDate != null && !/^\d{4}-\d{2}-\d{2}T/.test(String(p.transactionDate))) {
            throw new Error(`date/time field value out of range: "${p.transactionDate}"`);
        }
        return p;
    },
};
const OrderStub = {
    findById: async () => order,
    save: async (o) => o,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'axios') return { post: async () => ({ data: {} }) };
    if (request.endsWith('utils/mpesaToken')) return async () => 'token';
    if (request.endsWith('utils/sms')) return async () => {};
    if (request.endsWith('models/Payment')) return PaymentStub;
    if (request.endsWith('models/Order')) return OrderStub;
    return originalLoad.apply(this, arguments);
};

const { mpesaCallback } = require('./src/controllers/paymentController');

async function run() {
    const req = {
        body: {
            Body: {
                stkCallback: {
                    MerchantRequestID: '29115-34620561-1',
                    CheckoutRequestID: 'ws_CO_TEST123',
                    ResultCode: 0,
                    ResultDesc: 'The service request is processed successfully.',
                    CallbackMetadata: {
                        Item: [
                            { Name: 'Amount', Value: 20 },
                            { Name: 'MpesaReceiptNumber', Value: 'TKB7XYZ123' },
                            { Name: 'TransactionDate', Value: 20261210192942 },
                            { Name: 'PhoneNumber', Value: 254746917511 },
                        ],
                    },
                },
            },
        },
    };
    let statusCode = 200;
    let body;
    const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { body = data; return res; },
        send: (data) => { body = data; return res; },
    };

    await mpesaCallback(req, res);

    assert.strictEqual(statusCode, 200, `callback should succeed, got ${statusCode}: ${body}`);
    assert.strictEqual(payment.status, 'completed', 'payment should be completed');
    // 2026-12-10 19:29:42 EAT (UTC+3) == 16:29:42 UTC
    assert.strictEqual(payment.transactionDate, '2026-12-10T16:29:42.000Z');
    assert.strictEqual(order.isPaid, true, 'order should be marked paid');
    assert.ok(order.paidAt, 'order.paidAt should be set');
    assert.strictEqual(order.status, 'paid', 'order status should be paid');

    console.log('PASS: successful M-Pesa callback marks order PAID');

    const call = async (stkCallback) => {
        let code = 200;
        const r = {
            status: (c) => { code = c; return r; },
            json: () => r,
            send: () => r,
        };
        await mpesaCallback({ body: { Body: { stkCallback } } }, r);
        return code;
    };
    const reset = () => {
        payment.status = 'pending';
        payment.mpesaReceiptNumber = undefined;
        payment.transactionDate = undefined;
        order.isPaid = false;
        order.paidAt = null;
        order.status = 'pending';
    };
    const success = (overrides = {}) => ({
        MerchantRequestID: '29115-34620561-1',
        CheckoutRequestID: 'ws_CO_TEST123',
        ResultCode: 0,
        ResultDesc: 'The service request is processed successfully.',
        CallbackMetadata: {
            Item: [
                { Name: 'Amount', Value: 20 },
                { Name: 'MpesaReceiptNumber', Value: 'TKB7XYZ123' },
                { Name: 'TransactionDate', Value: 20261210192942 },
                { Name: 'PhoneNumber', Value: 254746917511 },
            ],
        },
        ...overrides,
    });

    // ResultCode arriving as a string must still count as success.
    reset();
    assert.strictEqual(await call(success({ ResultCode: '0' })), 200);
    assert.strictEqual(order.isPaid, true, 'string ResultCode "0" should mark order paid');
    console.log('PASS: string ResultCode "0" marks order PAID');

    // Success without CallbackMetadata must not crash before marking paid.
    reset();
    const noMeta = success();
    delete noMeta.CallbackMetadata;
    assert.strictEqual(await call(noMeta), 200);
    assert.strictEqual(order.isPaid, true, 'missing metadata should still mark order paid');
    console.log('PASS: success without CallbackMetadata marks order PAID');

    // Duplicate callback after payment completed but order never marked paid
    // (previous callback failed between the two saves) must reconcile.
    reset();
    payment.status = 'completed';
    assert.strictEqual(await call(success()), 200);
    assert.strictEqual(order.isPaid, true, 'duplicate callback should reconcile unpaid order');
    assert.strictEqual(order.status, 'paid');
    console.log('PASS: duplicate callback reconciles order to PAID');
}

run().catch((err) => {
    console.error('FAIL:', err.message);
    process.exit(1);
});
