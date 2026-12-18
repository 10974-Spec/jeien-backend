const { darajaPost, formatDarajaError, describeDarajaError } = require('../utils/darajaHttp');
const {
    isCashOnDelivery, isImportOrder, orderDeliveryFee, orderBalanceDue, orderAmountPaid,
    applyPaymentToOrder, paymentPlanFor, paymentStatusFor, round2,
} = require('../utils/delivery');
const getMpesaToken = require('../utils/mpesaToken');
const sendSMS = require('../utils/sms');
const Payment = require('../models/Payment');
const Order = require('../models/Order');
const { normalizePhone } = require('../utils/vendorOtp');
const Setting = require('../models/Setting');
const { reconcileOrder } = require('../utils/paymentReconciliation');
const {
    guestAccessOk, guestCredentials, verifyGuestToken, buyerPhone, buyerEmail,
    publicOrder, buildManualContact, sellerContactsFromOrder,
} = require('../utils/guestCheckout');

// Manual seller-contact block for payment responses (no SMS/email yet).
// Fail-soft: settings errors never block a payment response.
const manualContactFor = async (order) => {
    const settings = {};
    for (const key of ['support_phone', 'seller_phone', 'seller_whatsapp', 'contact_email', 'site_name', 'manual_payment_instructions']) {
        try { const row = await Setting.findOne({ key }); if (row?.value) settings[key] = row.value; } catch (_) {}
    }
    return buildManualContact(order, { settings, sellers: sellerContactsFromOrder(order) });
};
const isOwnerOrAdmin = (req, order) => {
    if (!req.user) return false;
    const ownerId = order.user?._id?.toString() || (typeof order.user === 'string' ? order.user : null);
    return (ownerId && ownerId === req.user._id.toString()) || req.user.role === 'admin';
};

// M-Pesa sends TransactionDate as YYYYMMDDHHmmss in East Africa Time
// (e.g. 20261210192942). payments.transaction_date is TIMESTAMPTZ, and
// PostgreSQL rejects the raw value ("date/time field value out of range"),
// which made Payment.save() throw before the order could be marked paid.
// Convert it to an ISO timestamp first; return null if unparseable.
const parseMpesaTransactionDate = (value) => {
    if (!value) return null;
    const match = String(value).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (!match) {
        const parsed = new Date(value);
        return isNaN(parsed) ? null : parsed.toISOString();
    }
    const [, year, month, day, hour, minute, second] = match;
    // EAT is UTC+3, so subtract 3 hours to get UTC.
    return new Date(Date.UTC(+year, +month - 1, +day, +hour - 3, +minute, +second)).toISOString();
};

// @desc    Initiate STK Push
// @route   POST /api/payments/stkpush
// @access  Buyer (account owner/admin) or guest buyer. Guests: STK goes to
//          the checkout phone by default; phoneNumber may be omitted.
//          Proving phone+order id only pays to that same phone — paying
//          from a different number needs the guest token (or the account).
const initiateStkPush = async (req, res) => {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ message: 'Missing required fields' });

    // The amount is the order's server-side total and only the buyer (or an
    // admin) may pay it: a client-supplied amount must never let a KSh 1
    // STK push settle a full-price order via the callback.
    const order = await Order.findById(orderId).catch(() => null);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const creds = guestCredentials(req);
    const requestedPhone = req.body.phoneNumber || req.body.phone || null;
    const ownerOrAdmin = isOwnerOrAdmin(req, order);
    if (!ownerOrAdmin && !guestAccessOk(order, {
        phone: creds.phone || requestedPhone, token: creds.token,
    })) {
        return res.status(403).json({ message: 'Not authorized to pay for this order. Guests: send your checkout phone number or guest token.' });
    }

    // STK target: explicit number, else the buyer phone from checkout.
    const normalizedPhone = normalizePhone(requestedPhone || buyerPhone(order) || '');
    if (!normalizedPhone) return res.status(400).json({ message: 'Enter a valid Kenyan phone number e.g. 0712345678' });
    if (!ownerOrAdmin && normalizedPhone !== buyerPhone(order) && !verifyGuestToken(order, creds.token)) {
        return res.status(403).json({ message: 'Guest STK push goes to your checkout phone number. Use your guest token to pay from a different number, or contact the seller manually.' });
    }
    const darajaPhone = normalizedPhone.replace('+', '');
    if (order.isPaid) return res.status(400).json({ message: 'Order is already paid' });
    if (['cancelled', 'Cancelled', 'refunded'].includes(order.status)) {
        return res.status(400).json({ message: `Order is ${order.status}` });
    }
    // Cash on Delivery: a 50% deposit is paid now via M-Pesa (purpose
    // 'deposit'); the remaining 50% is paid on delivery. Import and
    // upfront pay 100% on order (purpose 'full'); the Import full amount
    // includes supplier handling, shipping, customs and warehouse
    // charges. Amounts are recomputed server-side either way. Legacy
    // partial payments count toward what remains due.
    const cod = isCashOnDelivery(order.paymentMethod);
    const deliveryFee = orderDeliveryFee(order);
    const plan = paymentPlanFor(order);
    const purpose = cod ? 'deposit' : 'full';
    if (plan.isImport && plan.importMode==='confirm-first' && plan.amountDueNow <= 0 && !order.isPaid) {
        return res.status(400).json({
            message: 'Import quote not confirmed yet. No payment is due until JEIEN confirms availability, final price and arrival estimate.',
            ...plan, amountPaid: orderAmountPaid(order), balanceDue: orderBalanceDue(order),
        });
    }
    if (cod && plan.amountDueNow <= 0) {
        return res.status(400).json({
            message: '50% deposit already paid. Pay the remaining balance on delivery.',
            ...plan, amountPaid: orderAmountPaid(order), balanceDue: orderBalanceDue(order),
        });
    }
    const chargeAmount = plan.amountDueNow;
    const amount = Math.ceil(chargeAmount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ message: 'Order total is not payable' });

    try {
        const token = await getMpesaToken();
        const date = new Date();
        const timestamp =
            date.getFullYear() +
            ('0' + (date.getMonth() + 1)).slice(-2) +
            ('0' + date.getDate()).slice(-2) +
            ('0' + date.getHours()).slice(-2) +
            ('0' + date.getMinutes()).slice(-2) +
            ('0' + date.getSeconds()).slice(-2);

        const shortCode = process.env.MPESA_SHORTCODE;
        const passkey = process.env.MPESA_PASSKEY;
        const password = Buffer.from(shortCode + passkey + timestamp).toString('base64');

        const callbackUrl = `${(process.env.API_URL || '').replace(/\/$/, '')}/api/payments/callback`;
        // Log the exact URL Safaricom will call back. If paid orders stay
        // PENDING, check this first: it must be the public HTTPS address of
        // THIS backend (an http:// URL gets a 301 redirect from nginx, which
        // Safaricom does not follow for POST callbacks, and a stale domain
        // means the callback never arrives here at all).
        console.log(`[M-Pesa] STK push for order ${orderId} (purpose=${purpose}, amount=${amount}), callback URL: ${callbackUrl}`);

        const stkUrl =
            process.env.MPESA_ENV === 'production'
                ? 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
                : 'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest';

        const data = {
            BusinessShortCode: shortCode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: 'CustomerPayBillOnline',
            Amount: amount, // Whole KSh, rounded up so the order is never underpaid
            PartyA: darajaPhone,
            PartyB: shortCode,
            PhoneNumber: darajaPhone,
            CallBackURL: callbackUrl,
            AccountReference: `Order ${orderId}`,
            TransactionDesc: cod ? '50% deposit for Order' : plan.isImport ? 'Full amount for Import Order' : 'Payment for Order',
        };

        // darajaPost falls back default -> IPv6 -> IPv4 on network errors
        // (production host has no IPv4 route; IPv6 reaches Daraja).
        const response = await darajaPost(stkUrl, data, {
            headers: {
                Authorization: `Bearer ${token}`,
            },
        });

        // Save partial payment info
        await Payment.create({
            order: orderId,
            user: req.user?._id || order.user?._id || (typeof order.user === 'string' ? order.user : null),
            amount: amount,
            phoneNumber: darajaPhone,
            checkoutRequestID: response.data.CheckoutRequestID,
            merchantRequestID: response.data.MerchantRequestID,
            status: 'pending',
            purpose
        });

        // Developer Mode webock bypass to trigger SMS automatically locally
        if (process.env.NODE_ENV !== 'production' && req.hostname && (req.hostname.includes('localhost') || req.hostname.includes('127.0.0.1'))) {
            setTimeout(async () => {
                try {
                    console.log('--- SIMULATING MPESA CALLBACK LOCALLY ---');
                    const mockReq = {
                        body: {
                            Body: {
                                stkCallback: {
                                    MerchantRequestID: response.data.MerchantRequestID,
                                    CheckoutRequestID: response.data.CheckoutRequestID,
                                    ResultCode: 0,
                                    ResultDesc: 'The service request is processed successfully.',
                                    CallbackMetadata: {
                                        Item: [
                                            { Name: 'Amount', Value: amount },
                                            { Name: 'MpesaReceiptNumber', Value: 'MOCK' + Math.floor(Math.random() * 1000000) },
                                            { Name: 'PhoneNumber', Value: darajaPhone }
                                        ]
                                    }
                                }
                            }
                        }
                    };
                    const mockRes = { status: () => ({ send: () => { }, json: () => { } }), send: () => { }, json: () => { } };
                    await module.exports.mpesaCallback(mockReq, mockRes);
                    console.log('--- LOCAL SMS & PAYMENT SIMULATION FIRED ---');
                } catch (e) { console.error('Mock callback failed', e); }
            }, 6000); // Wait 6s then fire
        }

        const manual = await manualContactFor(order);
        res.json({
            ...response.data,
            orderId, phoneNumber: normalizedPhone,
            purpose, amount, deliveryFee,
            ...plan,
            amountPaid: orderAmountPaid(order),
            // Balance left after this charge lands (STK rounds up to
            // whole KSh, so this may be under the exact other 50%).
            balanceDue: round2(Math.max(0,
                Number(order.totalPrice || 0) - orderAmountPaid(order) - amount)),
            balanceDueOnDelivery: cod ? round2(Math.max(0,
                Number(order.totalPrice || 0) - orderAmountPaid(order) - amount)) : 0,
            message: cod
                ? `M-Pesa STK prompt sent to ${normalizedPhone} for the 50% deposit of KSh ${amount}. Pay the remaining balance on delivery. No SMS/email confirmation will follow — contact the seller manually if the prompt does not arrive.`
                : plan.isImport
                ? `M-Pesa STK prompt sent to ${normalizedPhone} for the full Import amount of KSh ${amount} on order. Pay the full amount on order. The full amount includes supplier handling, shipping, customs and warehouse charges. No balance is due on delivery. No SMS/email confirmation will follow — contact the seller manually if the prompt does not arrive.`
                : `M-Pesa STK prompt sent to ${normalizedPhone} for the full amount of KSh ${amount}. No SMS/email confirmation will follow — contact the seller manually if the prompt does not arrive.`,
            sellerContact: manual.sellers,
            supportContact: manual.support,
            manualInstructions: manual.manualInstructions,
            nextSteps: manual.instructions,
            notifications: manual.notifications,
        });
    } catch (error) {
        console.error('STK Push Error:', formatDarajaError(error));
        res.status(500).json({ message: 'STK Push failed', error: error.response?.data || describeDarajaError(error).message });
    }
};

// @desc    M-Pesa Callback
// @route   POST /api/payments/callback
// @access  Public (Callback)
const mpesaCallback = async (req, res) => {
    try {
        const { Body } = req.body;

        if (!Body || !Body.stkCallback) {
            return res.status(400).send('Invalid callback');
        }

        const { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc, CallbackMetadata } = Body.stkCallback;

        console.log(`[M-Pesa] Callback received: CheckoutRequestID=${CheckoutRequestID} ResultCode=${ResultCode}`);

        const payment = await Payment.findOne({ checkoutRequestID: CheckoutRequestID });

        if (!payment) {
            console.error('[M-Pesa] Payment not found for callback', CheckoutRequestID);
            return res.status(404).send('Payment not found');
        }

        if (payment.status === 'completed') {
            // Payment was recorded but a previous callback may have failed
            // before marking the order paid (the two saves are not atomic).
            // Reconcile instead of short-circuiting, or the order would stay
            // PENDING/Unpaid forever despite the customer having paid.
            const existingOrder = await Order.findById(payment.order);
            const needsApply = existingOrder && (payment.purpose === 'deposit'
                ? !paymentPlanFor(existingOrder).depositPaid
                : payment.purpose === 'delivery'
                    ? !existingOrder.deliveryFeePaid
                    : !existingOrder.isPaid);
            if (needsApply) {
                applyPaymentToOrder(existingOrder, payment, payment.amount);
                await Order.save(existingOrder);
                console.log(`[M-Pesa] Reconciled order ${existingOrder._id} (${payment.purpose || 'full'} payment) on duplicate callback: paymentStatus=${existingOrder.paymentStatus}`);
            }
            return res.json({ result: 'already_processed' });
        }

        if (Number(ResultCode) === 0) {
            // Success. CallbackMetadata should always be present on success,
            // but never let a missing/odd shape crash the callback before the
            // order is marked paid.
            const metadataItems = CallbackMetadata?.Item || [];
            const amountItem = metadataItems.find(item => item.Name === 'Amount');
            const mpesaReceiptItem = metadataItems.find(item => item.Name === 'MpesaReceiptNumber');
            const phoneItem = metadataItems.find(item => item.Name === 'PhoneNumber');
            const dateItem = metadataItems.find(item => item.Name === 'TransactionDate');

            // Underpayment must not settle the order. (Missing metadata is
            // still accepted, as before: Daraja only calls back on success
            // for the amount we requested, which is now server-derived.)
            const paidAmount = amountItem ? Number(amountItem.Value) : null;
            if (paidAmount !== null && Number.isFinite(paidAmount) && paidAmount + 0.01 < Number(payment.amount)) {
                console.error(`[M-Pesa] Amount mismatch for ${CheckoutRequestID}: paid ${paidAmount}, expected ${payment.amount}`);
                payment.resultDesc = `Amount mismatch: paid ${paidAmount}, expected ${payment.amount}`;
                await Payment.save(payment);
                return res.json({ result: 'amount_mismatch' });
            }

            payment.status = 'completed';
            payment.mpesaReceiptNumber = mpesaReceiptItem?.Value;
            payment.transactionDate = parseMpesaTransactionDate(dateItem?.Value);
            payment.resultDesc = ResultDesc;
            await Payment.save(payment);

            // Update Order, purpose-aware: a COD 50% deposit (or legacy
            // partial Import payment) adds to amountPaid but does NOT mark
            // the order paid. COD remainder is due on delivery; Import
            // remainder stays due on order.
            const order = await Order.findById(payment.order);
            if (order) {
                applyPaymentToOrder(order, payment, paidAmount ?? payment.amount);
                if (order.isPaid) {
                    order.paidAt = order.paidAt || new Date().toISOString();
                    order.paymentResult = {
                        id: mpesaReceiptItem?.Value,
                        status: 'completed',
                        update_time: new Date().toISOString(),
                        email_address: buyerEmail(order) || '', // guests may have no email; never fabricate one
                    };
                }
                await Order.save(order);
                console.log(`[M-Pesa] Order ${order._id} ${payment.purpose === 'deposit' ? '50% deposit PAID' : payment.purpose === 'delivery' ? 'delivery fee PAID' : 'marked PAID'} (receipt ${mpesaReceiptItem?.Value || 'n/a'}, paymentStatus=${order.paymentStatus}, balanceDue=${order.balanceDue})`);

                // Format Phone Number for SMS (ensure starting with +)
                const rawPhone = payment.phoneNumber?.toString() || buyerPhone(order);
                if (rawPhone) {
                    let smsPhone = rawPhone.toString().trim();
                    if (smsPhone.startsWith('0')) smsPhone = '+254' + smsPhone.substring(1);
                    else if (smsPhone.startsWith('254')) smsPhone = '+' + smsPhone;
                    else if (!smsPhone.startsWith('+')) smsPhone = '+' + smsPhone;

                    const msg = payment.purpose === 'deposit' && isImportOrder(order)
                        ? `Dear customer, KSh ${payment.amount} for your Jeien Import order ${order._id.toString().slice(-8).toUpperCase()} has been paid successfully. Please pay the remaining full-amount balance of KSh ${order.balanceDue} on order. The full amount includes supplier handling, shipping, customs and warehouse charges. Thank you!`
                        : payment.purpose === 'deposit'
                        ? `Dear customer, the 50% deposit of KSh ${payment.amount} for your Jeien order ${order._id.toString().slice(-8).toUpperCase()} has been paid successfully. Please pay the remaining balance of KSh ${order.balanceDue} on delivery. Thank you!`
                        : payment.purpose === 'delivery'
                        ? `Dear customer, the delivery fee of KSh ${payment.amount} for your Jeien order ${order._id.toString().slice(-8).toUpperCase()} has been paid successfully. Please pay the balance of KSh ${order.balanceDue} on delivery. Thank you!`
                        : isImportOrder(order)
                        ? `Dear customer, your Jeien Import order ${order._id.toString().slice(-8).toUpperCase()} has been paid in full (KSh ${payment.amount}). The full amount includes supplier handling, shipping, customs and warehouse charges. No balance is due on delivery. Thank you!`
                        : `Dear customer, your Jeien order ${order._id.toString().slice(-8).toUpperCase()} of KSh ${payment.amount} has been paid successfully. Please contact the seller manually to confirm delivery. Thank you!`;
                    // Fail-soft + skipped when SMS is not configured.
                    try { await sendSMS(smsPhone, msg); } catch (_) {}
                }
            }

        } else {
            // Failed
            payment.status = 'failed';
            payment.resultDesc = ResultDesc;
            await Payment.save(payment);
        }

        res.json({ result: 'queued' });
    } catch (error) {
        console.error(error);
        res.status(500).send('Server Error');
    }
};

// @desc    Payment/order status for buyer polling after STK push
// @route   GET /api/payments/status/:orderId?phone=...|guestToken=...
// @access  Owner/admin or guest buyer by phone/token
const getPaymentStatus = async (req, res) => {
    try {
        const order = await Order.findById(req.params.orderId).catch(() => null);
        if (!order || (!isOwnerOrAdmin(req, order) && !guestAccessOk(order, guestCredentials(req)))) {
            return res.status(404).json({ message: 'Order not found. Check the order ID and phone number.' });
        }
        await reconcileOrder(order);
        const payments = Payment.findByOrder ? await Payment.findByOrder(order._id).catch(() => []) : [];
        const latest = payments[0] || null;
        const manual = await manualContactFor(order);
        res.json({
            orderId: order._id,
            status: order.status,
            isPaid: Boolean(order.isPaid),
            paidAt: order.paidAt || null,
            paymentStatus: paymentStatusFor(order),
            invoiceStatus: paymentStatusFor(order),
            ...paymentPlanFor(order),
            totalPrice: order.totalPrice,
            deliveryFee: orderDeliveryFee(order),
            shippingPrice: orderDeliveryFee(order),
            amountPaid: order.amountPaid ?? (order.isPaid ? order.totalPrice : 0),
            balanceDue: orderBalanceDue(order),
            deliveryFeePaid: Boolean(order.deliveryFeePaid || order.isPaid),
            buyerPhone: buyerPhone(order),
            latestPayment: latest ? {
                status: latest.status, amount: latest.amount,
                purpose: latest.purpose || 'full',
                phoneNumber: latest.phoneNumber,
                mpesaReceiptNumber: latest.mpesaReceiptNumber || null,
            } : null,
            order: publicOrder(order),
            sellerContact: manual.sellers,
            supportContact: manual.support,
            manualInstructions: manual.manualInstructions,
            nextSteps: manual.instructions,
            notifications: manual.notifications,
        });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = { initiateStkPush, mpesaCallback, parseMpesaTransactionDate, getPaymentStatus };
