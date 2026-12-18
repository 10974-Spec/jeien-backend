const PDFDocument = require('pdfkit');
const { isCashOnDelivery, isImportOrder, orderAmountPaid, orderBalanceDue, paymentPlanFor, paymentStatusFor, round2 } = require('./delivery');

// PAID only when the order is actually settled; a COD order whose 50%
// deposit is paid reads DEPOSIT_PAID (legacy delivery-fee-only orders
// read DELIVERY_PAID), never PAID.
const invoicePaymentStatus = (order) => {
    if (!order) return 'PENDING';
    if (order.isPaid || order.paymentStatus === 'PAID' || order.invoiceStatus === 'PAID') return 'PAID';
    const status = paymentStatusFor(order);
    if (status !== 'PENDING') return status;
    if (order.paymentStatus === 'DEPOSIT_PAID' || order.invoiceStatus === 'DEPOSIT_PAID') return 'DEPOSIT_PAID';
    if (order.paymentStatus === 'DELIVERY_PAID' || order.invoiceStatus === 'DELIVERY_PAID') return 'DELIVERY_PAID';
    return 'PENDING';
};

// Money breakdown shared by invoice + order form. Delivery is a vendor
// charge (possibly 0.00 when the vendor set no fee) — never "FREE".
const orderMoney = (order = {}) => {
    const totalPrice = round2(Number(order.totalPrice || 0));
    const deliveryFee = round2(Number(order.shippingPrice ?? order.deliveryFee ?? 0) || 0);
    const itemsPrice = order.itemsPrice === null || order.itemsPrice === undefined
        ? round2(Math.max(0, totalPrice - deliveryFee))
        : round2(Number(order.itemsPrice || 0));
    return {
        itemsPrice,
        deliveryFee,
        shippingPrice: deliveryFee,
        taxPrice: round2(Number(order.taxPrice || 0)),
        discount: round2(Number(order.discount || 0)),
        totalPrice,
        amountPaid: orderAmountPaid(order),
        balanceDue: orderBalanceDue(order),
        deliveryFeePaid: Boolean(order.deliveryFeePaid || order.isPaid),
        ...paymentPlanFor(order),
    };
};

const kes = (n) => `KSh ${Number(n || 0).toFixed(2)}`;

// Buyer lines for invoice/order form. Guests have phone + shipping
// address and usually no email: show what exists, never a fabricated one.
const buyerLines = (order = {}, heading = 'Bill To:') => {
    const addr = order.shippingAddress || {};
    const name = order.guestName || order.userName || addr.fullName
        || (order.user && typeof order.user === 'object' ? order.user.name : null);
    const phone = order.guestPhone || order.buyerPhone || order.userPhone || addr.phone
        || (order.user && typeof order.user === 'object' ? order.user.phone : null);
    const email = order.guestEmail || order.userEmail
        || (order.user && typeof order.user === 'object' ? order.user.email : null);
    const addressText = [addr.address, addr.street, addr.estate, addr.area,
        addr.town, addr.city, addr.county, addr.country].filter(Boolean).join(', ');
    const lines = [heading];
    if (name) lines.push(String(name));
    if (phone) lines.push(`Phone: ${phone}`);
    if (email) lines.push(`Email: ${email}`);
    if (addressText) lines.push(`Delivery Address: ${addressText}`);
    const sellers = (order.sellerContact || []).filter((x) => x && x.phone);
    if (sellers.length) {
        lines.push(`Seller contact (call/WhatsApp): ${sellers.map((x) => `${x.storeName || x.name || 'Seller'} ${x.phone}`).join('; ')}`);
    } else if (order.supportContact?.phone) {
        lines.push(`Seller contact (call/WhatsApp): ${order.supportContact.phone}`);
    }
    if (order.manualInstructions) lines.push(order.manualInstructions);
    return lines;
};
const invoiceBuyerLines = (order = {}) => buyerLines(order, 'Bill To:');
const orderFormBuyerLines = (order = {}) => buyerLines(order, 'Deliver To:');

// All text lines of a document, in order. The PDF renders exactly these
// (plus the items table), so tests can assert invoice vs order-form
// wording without parsing PDF bytes.
const documentLines = (order = {}, kind = 'invoice') => {
    const isForm = kind === 'order-form';
    const money = orderMoney(order);
    const status = invoicePaymentStatus(order);
    const cod = isCashOnDelivery(order.paymentMethod);
    const imp = isImportOrder(order);
    const lines = [
        isForm ? 'ORDER FORM' : 'Invoice',
        `${isForm ? 'Order Form Number' : 'Invoice Number'}: ${order._id}`,
        `${isForm ? 'Order Date' : 'Invoice Date'}: ${order.createdAt ? new Date(order.createdAt).toLocaleDateString() : new Date().toLocaleDateString()}`,
        `Payment Status: ${status}`,
        `Payment Method: ${order.paymentMethod || 'M-Pesa'}`,
        ...(isForm ? orderFormBuyerLines(order) : invoiceBuyerLines(order)),
        'Items:',
        ...(order.orderItems || []).map((item) =>
            `${item.name} x ${item.quantity} @ ${kes(item.price)} = ${kes(Number(item.price || 0) * Number(item.quantity || 0))}`),
        `Subtotal: ${kes(money.itemsPrice)}`,
    ];
    if (money.discount > 0) lines.push(`Discount: -${kes(money.discount)}`);
    if (money.taxPrice > 0) lines.push(`Tax: ${kes(money.taxPrice)}`);
    const zoneName = order.shippingZoneName || order.shippingZone?.name;
    const zoneAreas = order.shippingZoneAreas || order.shippingZone?.areas;
    if (zoneName) {
        lines.push(`Shipping zone: ${zoneName}${zoneAreas ? ` (${zoneAreas})` : ''}`);
    }
    const beyondCbdKm = Number(order.deliveryDistanceBeyondCbdKm ?? order.deliveryDistanceKm) || 0;
    if (beyondCbdKm > 0) lines.push(`Delivery distance beyond Nairobi CBD: ${beyondCbdKm} km`);
    if (Number(order.deliveryVolumeLitres) > 0) lines.push(`Product volume: ${Number(order.deliveryVolumeLitres)} litres`);
    const weightKg = Number(order.deliveryWeightKg) || (Array.isArray(order.deliveryBreakdown)
        ? order.deliveryBreakdown.reduce((sum, b) => sum + (Number(b?.weightKg) || 0), 0) : 0);
    if (weightKg > 0) lines.push(`Product weight: ${Math.round(weightKg * 100) / 100} kg (first 5 kg included in base fee)`);
    // Delivery fee appears exactly ONCE below. Per-vendor breakdown,
    // minimum-fee and adjustment amounts are components of that single
    // fee — repeating them as extra money lines made buyers think the
    // KSh 200 fee was charged several times.
    if (order.deliveryAdjustmentNote) lines.push(`Delivery adjustment note: ${order.deliveryAdjustmentNote} (included in delivery fee)`);
    lines.push(
        `Delivery fee: ${kes(money.deliveryFee)}`,
        `Total: ${kes(money.totalPrice)}`,
    );
    if (imp) {
        lines.push(`Fulfilment: IMPORT (${money.importMode === 'confirm-first' ? 'confirm price/ETA first, then pay full amount on order' : 'pay full amount on order now'}) — not local stock, not 7-hour delivery`);
        lines.push(`Import status: ${money.importStatus || 'quote_pending'}`);
        if (money.importEta) lines.push(`Import ETA: ${money.importEta}`);
        if (money.importQuoteTotal) lines.push(`Confirmed import quote total: ${kes(money.importQuoteTotal)}`);
        if (money.importMode === 'confirm-first' && money.amountDueNow <= 0 && !money.depositPaid) {
            lines.push('No payment due yet: JEIEN confirms availability, final price and arrival estimate first.');
            lines.push(`After quote approval, full amount due on order: ${kes(money.fullAmount)}`);
        } else {
            lines.push(money.depositPaid ? `Full Import amount paid: ${kes(money.fullAmount)}` : `Full Import amount due on order: ${kes(money.amountDueNow)}`);
        }
        lines.push('Pay the full amount on order. The full amount includes supplier handling, shipping, customs and warehouse charges.');
        lines.push(`Balance due on delivery: ${kes(0)}`);
        lines.push(`${isForm ? 'Amount paid upfront' : 'Amount paid'}: ${kes(money.amountPaid)}`);
    } else if (cod) {
        // COD truth is deposit + balance-on-delivery (= total). Never add
        // a generic balance-due line here: before the deposit is paid
        // total-amountPaid is the whole total, which buyers read as the
        // on-delivery balance (975 deposit + "balance 1950" bug).
        lines.push(money.depositPaid
            ? `50% deposit paid: ${kes(money.depositAmount)}`
            : `50% deposit due now: ${kes(money.amountDueNow)}`);
        lines.push(`50% balance due on delivery: ${kes(money.balanceDueOnDelivery)}`);
        lines.push(`${isForm ? 'Amount paid upfront' : 'Amount paid'}: ${kes(money.amountPaid)}`);
    } else {
        lines.push(
            `Pay upfront (100%): ${kes(money.totalPrice)}`,
            `${isForm ? 'Amount paid upfront' : 'Amount paid'}: ${kes(money.amountPaid)}`,
            `${isForm ? 'Balance due on delivery' : 'Balance Due'}: ${kes(money.balanceDue)}`,
        );
    }
    if (cod) {
        lines.push(money.depositPaid
            ? `Cash on Delivery: 50% deposit paid; pay the remaining balance of ${kes(money.balanceDueOnDelivery)} when your order is delivered.`
            : `Cash on Delivery: pay the 50% deposit of ${kes(money.amountDueNow)} now via M-Pesa, then pay the remaining 50% (${kes(money.balanceDueOnDelivery)}) when your order is delivered.`);
    }
    return lines;
};

const generateDocument = (order, res, kind = 'invoice') => {
    const isForm = kind === 'order-form';
    const doc = new PDFDocument({ margin: 50 });
    const filename = encodeURIComponent(`${isForm ? 'Order-Form' : 'Invoice'}-${order._id}.pdf`);

    res.setHeader('Content-disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Content-type', 'application/pdf');
    doc.pipe(res);

    // Header
    doc
        .fillColor('#444444')
        .fontSize(20)
        .text('Jeien Agencies', 50, 57)
        .fontSize(10)
        .text('123 Main Street', 200, 65, { align: 'right' })
        .text('Nairobi, Kenya', 200, 80, { align: 'right' })
        .moveDown(2);

    const lines = documentLines(order, kind);
    doc.fontSize(20).text(lines[0], 50, 120);
    doc.fontSize(10);
    let y = 155;
    for (const line of lines.slice(1)) {
        const bold = /^(Subtotal|Total|Balance|Delivery fee|Amount paid|Items:)/.test(line);
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
        doc.text(line, 50, y, { width: 500 });
        y += 16 + Math.floor(line.length / 95) * 13;
        if (y > 720) { doc.addPage(); y = 60; }
    }

    doc.end();
};

const generateInvoice = (order, res) => generateDocument(order, res, 'invoice');
const generateOrderForm = (order, res) => generateDocument(order, res, 'order-form');

generateInvoice.invoicePaymentStatus = invoicePaymentStatus;
generateInvoice.invoiceBuyerLines = invoiceBuyerLines;
generateInvoice.orderFormBuyerLines = orderFormBuyerLines;
generateInvoice.documentLines = documentLines;
generateInvoice.orderMoney = orderMoney;
generateInvoice.generateOrderForm = generateOrderForm;
generateInvoice.generateDocument = generateDocument;
module.exports = generateInvoice;
module.exports.generateOrderForm = generateOrderForm;
