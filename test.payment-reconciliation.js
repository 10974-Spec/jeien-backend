// Regression tests for payment reconciliation: a paid order must flip to
// PAID even if the M-Pesa callback never arrives (stale callback URL,
// server not restarted, callback lost). Order reads reconcile against the
// payment record and, for still-pending payments, Daraja's STK query.
//
// Run: node test.payment-reconciliation.js
const assert = require('node:assert');
const Module = require('node:module');

// Stub the util's top-level dependencies; tests inject their own fakes.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'axios') return { post: async () => ({ data: {} }) };
    if (request.endsWith('utils/mpesaToken')) return async () => 'token';
    if (request.endsWith('models/Payment')) return {};
    if (request.endsWith('models/Order')) return {};
    return originalLoad.apply(this, arguments);
};
const { createReconciler } = require('./src/utils/paymentReconciliation');
Module._load = originalLoad;

const NOW = new Date('2026-12-12T10:00:00Z').getTime();
const minutesAgo = (m) => new Date(NOW - m * 60 * 1000).toISOString();

function makeOrder(overrides = {}) {
    return { _id: 'order-1', isPaid: false, paidAt: null, status: 'pending', ...overrides };
}
function makePayment(overrides = {}) {
    return {
        _id: 'pay-1',
        order: 'order-1',
        status: 'pending',
        checkoutRequestID: 'ws_CO_TEST123',
        createdAt: minutesAgo(10),
        transactionDate: null,
        ...overrides,
    };
}
function makeDeps({ payments, queryResult, queryError }) {
    const calls = { query: 0, paymentSave: 0, orderSave: 0, findByOrder: 0 };
    const deps = {
        Payment: {
            findByOrder: async () => { calls.findByOrder++; return payments; },
            save: async (p) => { calls.paymentSave++; return p; },
        },
        Order: { save: async (o) => { calls.orderSave++; return o; } },
        queryStkPush: async () => {
            calls.query++;
            if (queryError) throw queryError;
            return queryResult;
        },
        now: () => NOW,
    };
    return { deps, calls };
}

async function run() {
    // 1. Completed payment, order unpaid -> self-heal, no Daraja query.
    {
        const order = makeOrder();
        const payment = makePayment({ status: 'completed', transactionDate: minutesAgo(9) });
        const { deps, calls } = makeDeps({ payments: [payment] });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(order.isPaid, true);
        assert.strictEqual(order.status, 'paid');
        assert.strictEqual(order.paidAt, minutesAgo(9));
        assert.strictEqual(calls.query, 0);
        console.log('PASS 1: completed payment self-heals unpaid order');
    }

    // 2. Pending payment, callback lost, STK query says success -> PAID.
    {
        const order = makeOrder();
        const payment = makePayment();
        const { deps, calls } = makeDeps({
            payments: [payment],
            queryResult: { ResultCode: '0', ResultDesc: 'The service request is processed successfully.' },
        });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(payment.status, 'completed');
        assert.strictEqual(order.isPaid, true);
        assert.strictEqual(order.status, 'paid');
        assert.ok(order.paidAt);
        assert.strictEqual(calls.query, 1);
        console.log('PASS 2: STK query success marks order PAID when callback never arrived');
    }

    // 3. Pending payment, STK query says user cancelled -> failed, unpaid.
    {
        const order = makeOrder();
        const payment = makePayment();
        const { deps } = makeDeps({
            payments: [payment],
            queryResult: { ResultCode: '1032', ResultDesc: 'Request cancelled by user' },
        });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(payment.status, 'failed');
        assert.strictEqual(order.isPaid, false);
        console.log('PASS 3: STK query cancellation leaves order unpaid, payment failed');
    }

    // 4. STK query errors (still processing / network) -> unchanged.
    {
        const order = makeOrder();
        const payment = makePayment();
        const { deps } = makeDeps({ payments: [payment], queryError: new Error('being processed') });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(payment.status, 'pending');
        assert.strictEqual(order.isPaid, false);
        console.log('PASS 4: inconclusive STK query leaves everything unchanged');
    }

    // 5. Payment younger than 30s -> no query yet (PIN may be in flight).
    {
        const order = makeOrder();
        const payment = makePayment({ createdAt: new Date(NOW - 5000).toISOString() });
        const { deps, calls } = makeDeps({ payments: [payment], queryResult: { ResultCode: '0' } });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(calls.query, 0);
        assert.strictEqual(order.isPaid, false);
        console.log('PASS 5: fresh pending payment is not queried');
    }

    // 6. Already-paid order -> no lookup at all.
    {
        const order = makeOrder({ isPaid: true, status: 'paid' });
        const { deps, calls } = makeDeps({ payments: [makePayment()] });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(calls.findByOrder, 0);
        assert.strictEqual(calls.query, 0);
        console.log('PASS 6: already-paid order untouched');
    }

    // 7. Delivered order with completed payment -> isPaid heals, status kept.
    {
        const order = makeOrder({ status: 'delivered' });
        const payment = makePayment({ status: 'completed', transactionDate: minutesAgo(9) });
        const { deps } = makeDeps({ payments: [payment] });
        await createReconciler(deps).reconcileOrder(order);
        assert.strictEqual(order.isPaid, true);
        assert.strictEqual(order.status, 'delivered');
        console.log('PASS 7: delivered order heals isPaid without regressing status');
    }

    // 8. Throttle: second reconcile within a minute does not re-query.
    {
        const order = makeOrder();
        const payment = makePayment();
        const { deps, calls } = makeDeps({
            payments: [payment],
            queryResult: { ResultCode: '1001', ResultDesc: 'Unable to lock subscriber' },
        });
        const reconciler = createReconciler(deps);
        await reconciler.reconcileOrder(order);
        await reconciler.reconcileOrder(order);
        assert.strictEqual(calls.query, 1);
        assert.strictEqual(order.isPaid, false);
        assert.strictEqual(payment.status, 'pending');
        console.log('PASS 8: ambiguous ResultCode stays pending and queries are throttled');
    }

    console.log('All reconciliation tests passed.');
}

run().catch((error) => {
    console.error('FAIL:', error);
    process.exit(1);
});
