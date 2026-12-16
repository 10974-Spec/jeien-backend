// Payment reconciliation: make paid orders flip to PAID even when the
// M-Pesa callback is delayed, lost, or was sent to a stale URL.
//
// Two layers, both triggered when orders are read (single order, my orders,
// admin order list):
//   1. Self-heal: a completed payment exists but the order is still unpaid
//      (e.g. the order update failed after the payment was saved).
//   2. STK query: the payment is still pending, so ask Safaricom directly
//      (Daraja stkpushquery) what happened to that CheckoutRequestID and
//      mark the order paid only on an explicit ResultCode 0.
//
// Safety guards: never query a payment younger than 30s (customer may still
// be entering their PIN), never query payments older than 30 days, at most
// one query per CheckoutRequestID per minute (in-memory throttle), at most
// 5 reconciliations per list request, and any error/ambiguous response
// leaves the order exactly as it was. Reconciliation must never break an
// order read, so all failures are logged and swallowed.
const { darajaPost, formatDarajaError } = require('./darajaHttp');
const { applyPaymentToOrder, isCashOnDelivery, orderDeliveryFee } = require('./delivery');
const getMpesaToken = require('./mpesaToken');
const Payment = require('../models/Payment');
const Order = require('../models/Order');

const MIN_PAYMENT_AGE_MS = 30 * 1000;
const MAX_PAYMENT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const QUERY_THROTTLE_MS = 60 * 1000;
const MAX_RECONCILE_PER_REQUEST = 5;
// Daraja ResultCodes that mean the transaction is definitively over without
// payment: 1032 = cancelled by user, 1037 = DS timeout (user unreachable).
const TERMINAL_FAILURE_CODES = [1032, 1037];

const mpesaTimestamp = (date = new Date()) =>
    date.getFullYear() +
    ('0' + (date.getMonth() + 1)).slice(-2) +
    ('0' + date.getDate()).slice(-2) +
    ('0' + date.getHours()).slice(-2) +
    ('0' + date.getMinutes()).slice(-2) +
    ('0' + date.getSeconds()).slice(-2);

// Ask Safaricom for the status of an STK push. Uses the same Daraja
// credentials/config as initiateStkPush; no new config needed.
const queryStkPush = async (checkoutRequestID) => {
    const token = await getMpesaToken();
    const timestamp = mpesaTimestamp();
    const shortCode = process.env.MPESA_SHORTCODE;
    const password = Buffer.from(shortCode + process.env.MPESA_PASSKEY + timestamp).toString('base64');
    const url =
        process.env.MPESA_ENV === 'production'
            ? 'https://api.safaricom.co.ke/mpesa/stkpushquery/v1/query'
            : 'https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query';
    // darajaPost falls back default -> IPv6 -> IPv4 on network errors
    // (production host has no IPv4 route; IPv6 reaches Daraja).
    const response = await darajaPost(
        url,
        {
            BusinessShortCode: shortCode,
            Password: password,
            Timestamp: timestamp,
            CheckoutRequestID: checkoutRequestID,
        },
        { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 }
    );
    return response.data;
};

const createReconciler = (deps) => {
    const lastQueryAt = new Map();

    const markOrderPaid = async (order, paidAt, source) => {
        order.isPaid = true;
        order.paidAt = order.paidAt || paidAt || new Date(deps.now()).toISOString();
        if (Number(order.totalPrice) > 0) order.amountPaid = Number(order.totalPrice);
        order.deliveryFeePaid = true;
        order.deliveryPaidAt = order.deliveryPaidAt || order.paidAt;
        order.balanceDue = 0;
        // Invoice UIs key off status/paymentStatus, not isPaid alone. A paid
        // order left at pending (any casing) must read PAID everywhere.
        if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
        order.paymentStatus = 'PAID';
        order.invoiceStatus = 'PAID';
        await deps.Order.save(order);
        console.log(`[M-Pesa] Reconciled order ${order._id} to PAID (${source})`);
        return order;
    };

    // COD upfront delivery-fee payment: mark the delivery fee paid and
    // add to amountPaid, but do NOT mark the order paid (balance is cash
    // on delivery) unless the payment covers the whole total.
    const markDeliveryPaid = async (order, payment, source) => {
        applyPaymentToOrder(order, payment, payment.amount,
            payment.transactionDate || payment.createdAt || new Date(deps.now()).toISOString());
        await deps.Order.save(order);
        console.log(`[M-Pesa] Reconciled order ${order._id} delivery fee PAID, balance due ${order.balanceDue} (${source})`);
        return order;
    };

    const reconcileOrder = async (order) => {
        try {
            if (!order) return order;
            if (order.isPaid) {
                // Self-heal split-brain rows: is_paid=true but status still
                // pending / paidAt missing -> invoice showed PENDING.
                if (!order.status || String(order.status).toLowerCase() === 'pending' || !order.paidAt) {
                    return await markOrderPaid(order, order.paidAt, 'already-paid order normalization');
                }
                order.paymentStatus = 'PAID'; order.invoiceStatus = 'PAID';
                return order;
            }
            const payments = await deps.Payment.findByOrder(order._id);
            if (!payments || payments.length === 0) return order;

            // A completed FULL payment for less than the order total (e.g.
            // an old client-priced STK push) must not settle the invoice.
            // A completed DELIVERY payment (COD upfront fee) is checked
            // against the delivery fee instead — it is supposed to be
            // less than the total, and coversTotal must not block it from
            // reconciling the delivery status.
            const coversTotal = (p) => !(Number(order.totalPrice) > 0 && Number(p.amount) > 0)
                || Number(p.amount) + 0.01 >= Number(order.totalPrice);
            const deliveryFee = orderDeliveryFee(order);
            const coversDeliveryFee = (p) => !(deliveryFee > 0 && Number(p.amount) > 0)
                || Number(p.amount) + 0.01 >= deliveryFee;
            const isDelivery = (p) => p.purpose === 'delivery';

            // Layer 1: payment completed, order never flipped.
            const completedFull = payments.find((p) => p.status === 'completed' && !isDelivery(p) && coversTotal(p));
            if (completedFull) {
                return await markOrderPaid(
                    order,
                    completedFull.transactionDate || completedFull.createdAt,
                    'completed payment record'
                );
            }
            const completedDelivery = payments.find((p) => p.status === 'completed' && isDelivery(p) && coversDeliveryFee(p));
            if (completedDelivery && !order.deliveryFeePaid) {
                return await markDeliveryPaid(order, completedDelivery, 'completed delivery payment record');
            }

            // Layer 2: payment still pending — ask Safaricom.
            const pending = payments.find((p) => p.status === 'pending' && p.checkoutRequestID
                && (isDelivery(p)
                    ? (!order.deliveryFeePaid && coversDeliveryFee(p))
                    : coversTotal(p)));
            if (!pending) return order;
            const ageMs = deps.now() - new Date(pending.createdAt).getTime();
            if (isNaN(ageMs) || ageMs < MIN_PAYMENT_AGE_MS || ageMs > MAX_PAYMENT_AGE_MS) return order;
            const last = lastQueryAt.get(pending.checkoutRequestID) || 0;
            if (deps.now() - last < QUERY_THROTTLE_MS) return order;
            lastQueryAt.set(pending.checkoutRequestID, deps.now());

            let result;
            try {
                result = await deps.queryStkPush(pending.checkoutRequestID);
            } catch (error) {
                // Includes Daraja's "transaction is being processed" error
                // while the customer is still entering their PIN.
                console.log(
                    `[M-Pesa] STK query for order ${order._id} inconclusive: ${formatDarajaError(error)}`
                );
                return order;
            }

            const resultCode = Number(result?.ResultCode);
            console.log(
                `[M-Pesa] STK query for order ${order._id}: ResultCode=${result?.ResultCode} ${result?.ResultDesc || ''}`
            );
            if (resultCode === 0) {
                pending.status = 'completed';
                pending.resultDesc = result.ResultDesc || pending.resultDesc;
                await deps.Payment.save(pending);
                if (pending.purpose === 'delivery') {
                    return await markDeliveryPaid(order, pending, 'STK query ResultCode 0');
                }
                return await markOrderPaid(order, new Date(deps.now()).toISOString(), 'STK query ResultCode 0');
            }
            if (TERMINAL_FAILURE_CODES.includes(resultCode)) {
                pending.status = 'failed';
                pending.resultDesc = result.ResultDesc || pending.resultDesc;
                await deps.Payment.save(pending);
            }
            return order;
        } catch (error) {
            console.error(`[M-Pesa] Reconciliation failed for order ${order?._id}:`, error.message);
            return order;
        }
    };

    const reconcileOrders = async (orders) => {
        // COD orders with the delivery fee already paid are legitimately
        // unpaid until delivery; don't spend reconcile slots on them.
        const unpaid = (orders || []).filter((o) => o
            && !(isCashOnDelivery(o.paymentMethod) && o.deliveryFeePaid && !o.isPaid)
            && (!o.isPaid || !o.paidAt || !o.status || String(o.status).toLowerCase() === 'pending')).slice(0, MAX_RECONCILE_PER_REQUEST);
        for (const order of unpaid) {
            await reconcileOrder(order);
        }
        return orders;
    };

    return { reconcileOrder, reconcileOrders };
};

const defaultReconciler = createReconciler({
    Payment,
    Order,
    queryStkPush,
    now: () => Date.now(),
});

module.exports = {
    reconcileOrder: defaultReconciler.reconcileOrder,
    reconcileOrders: defaultReconciler.reconcileOrders,
    createReconciler,
    queryStkPush,
};
