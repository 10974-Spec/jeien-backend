// Delivery-fee + Cash-on-Delivery money logic.
//
// Delivery is always charged: each vendor may set their own
// delivery fee (users.delivery_fee) or shipping zones, and every order
// carries at least the Nairobi CBD base/minimum delivery fee of
// KSh 200 (orders under 5 kg; distance beyond the CBD and excess
// weight/volume are added on top). The minimum is per ORDER, not per
// vendor. The client-sent shippingPrice is never trusted for the fee.
//
// Cash on Delivery ('Cash on Delivery'): the buyer pays a 50% deposit of
// the server-computed total (items - discount + delivery fee + tax)
// upfront via M-Pesa STK (payments.purpose='deposit'); the remaining 50%
// is collected when the order is delivered. Every other method pays 100%
// upfront (purpose='full'). A deposit payment must never mark the whole
// order paid unless it actually covers the total. Legacy purpose='delivery'
// payments (the old delivery-fee-only COD rule) still count as partial
// credit toward the deposit, and a legacy order whose delivery fee was
// already paid may still be delivered under the terms it was placed on.
const round2 = (n) => Math.round(Number(n) * 100) / 100;

const MAX_DELIVERY_FEE = 100000;
const MAX_DISTANCE_KM = 2000;
const MAX_VOLUME_LITRES = 100000;
const MAX_WEIGHT_KG = 100000;
// Nairobi CBD base/minimum delivery fee (KSh), per order, covering the
// first 5 kg. Beyond-CBD kilometres and excess weight are added.
const CBD_BASE_FEE = 200;
const MIN_DELIVERY_FEE = CBD_BASE_FEE;
const CBD_INCLUDED_WEIGHT_KG = 5;

// Validate a vendor-supplied delivery fee. null/'' clears the fee (fall
// back to the flat-rate setting). Returns { ok, value }.
const parseDeliveryFee = (value) => {
    if (value === null || value === undefined || value === '') {
        return { ok: true, value: null };
    }
    if (typeof value === 'boolean' || typeof value === 'object') {
        return { ok: false, value: null };
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > MAX_DELIVERY_FEE) {
        return { ok: false, value: null };
    }
    return { ok: true, value: round2(n) };
};

const isCashOnDelivery = (paymentMethod) => {
    const m = String(paymentMethod || '').trim().toLowerCase();
    return m === 'cod' || m.includes('cash on delivery');
};
// IMPORT is a fulfilment path, not local stock: two buyer paths, both
// pay the FULL amount on order (never a balance on delivery).
// confirm-first = no payment until JEIEN confirms availability/final
// price/ETA and admin records the quote, then the full quoted amount is
// due; full = pay the full amount now to start sourcing. Muya John
// confirmed the full amount includes supplier handling, shipping,
// customs and warehouse charges.
const IMPORT_FULL_TERMS = 'Pay the full amount on order. The full amount includes supplier handling, shipping, customs and warehouse charges.';
const importModeOf = (orderOrMethod) => {
    const o = orderOrMethod && typeof orderOrMethod === 'object' ? orderOrMethod : null;
    const raw = String(o?.importMode || o?.import_mode || '').trim().toLowerCase();
    if (['confirm-first','confirm_first','confirm','quote'].includes(raw)) return 'confirm-first';
    if (['full','pay-full','full-amount','deposit','immediate','immediate-deposit','50-deposit'].includes(raw)) return 'full';
    const m = String(o?.paymentMethod || o?.payment_method || orderOrMethod || '').trim().toLowerCase();
    if (!m.includes('import')) return null;
    return (m.includes('confirm') || m.includes('quote')) ? 'confirm-first' : 'full';
};
const isImportOrder = (orderOrMethod) => Boolean(importModeOf(orderOrMethod))
    || String((orderOrMethod && typeof orderOrMethod==='object' ? (orderOrMethod.fulfilmentType||orderOrMethod.fulfillmentType||orderOrMethod.fulfilment_type) : '')||'').toLowerCase()==='import';
const parseImportSelection = (body = {}) => {
    const modeRaw = String(body.importMode || body.import_mode || '').trim().toLowerCase();
    const fulfil = String(body.fulfilmentType || body.fulfillmentType || body.fulfilment_type || '').trim().toLowerCase();
    const methodMode = importModeOf(body.paymentMethod);
    const isImport = fulfil === 'import' || Boolean(modeRaw) || Boolean(methodMode);
    if (!isImport) return { isImport:false, importMode:null, paymentMethod:null };
    let importMode = null;
    if (['confirm-first','confirm_first','confirm','quote'].includes(modeRaw)) importMode='confirm-first';
    else if (['full','pay-full','full-amount','deposit','immediate','immediate-deposit','50-deposit'].includes(modeRaw)) importMode='full';
    else if (modeRaw) return { ok:false, message:'Import mode must be confirm-first or full' };
    else importMode = methodMode || 'confirm-first';
    return { ok:true, isImport:true, importMode,
        paymentMethod: importMode==='confirm-first' ? 'Import - Confirm First' : 'Import - Pay Full Amount' };
};

// Sum the per-vendor fees for the distinct vendors in a cart. A vendor
// with no fee set (null) falls back to the flat-rate setting; a vendor
// who explicitly set 0 charges 0 (their choice).
const computeDeliveryFee = (vendorFees, flatRate) => {
    const flat = Number.isFinite(Number(flatRate)) && Number(flatRate) > 0
        ? Number(flatRate) : 0;
    let total = 0;
    for (const fee of vendorFees || []) {
        if (fee === null || fee === undefined || fee === '') {
            total += flat;
        } else {
            const n = Number(fee);
            total += Number.isFinite(n) && n >= 0 ? n : flat;
        }
    }
    return round2(total);
};

// Manual delivery space: the vendor (or admin fallback) manually fills
// the rates — base fee + fee per km + fee per litre of product volume —
// and the buyer manually fills the delivery distance at checkout. The
// product volume comes from each product's volumeLitres x quantity; when
// no product carries a volume the buyer may fill the total volume by
// hand. The fee is always recomputed server-side from these inputs; a
// client-sent fee/shippingPrice is never trusted.
const parseDeliveryInput = (body = {}) => {
    const d = body.delivery && typeof body.delivery === 'object' ? body.delivery : {};
    // Distance is kilometres BEYOND the Nairobi CBD (the CBD itself is
    // covered by the KSh 200 base/minimum fee). The legacy
    // deliveryDistanceKm field means the same thing for compatibility;
    // an explicit beyond-CBD field wins when both are sent.
    const rawDistance = body.deliveryDistanceBeyondCbdKm ?? body.distanceBeyondCbdKm
        ?? body.beyondCbdKm ?? d.distanceBeyondCbdKm ?? d.deliveryDistanceBeyondCbdKm
        ?? d.beyondCbdKm
        ?? body.deliveryDistanceKm ?? body.distanceKm ?? d.distanceKm ?? d.deliveryDistanceKm;
    const rawVolume = body.deliveryVolumeLitres ?? body.volumeLitres ?? body.productVolumeLitres
        ?? d.volumeLitres ?? d.deliveryVolumeLitres;
    const rawWeight = body.deliveryWeightKg ?? body.weightKg ?? body.productWeightKg
        ?? d.weightKg ?? d.deliveryWeightKg;
    // Manual adjustment space: an extra amount (>= 0) agreed for this
    // delivery (e.g. beyond-CBD handling), with an optional note. It is
    // added server-side and stored on the order/invoice; it can never
    // reduce the fee below the CBD minimum.
    const rawAdjustment = body.deliveryAdjustmentKsh ?? body.deliveryAdjustment
        ?? body.adjustmentKsh ?? body.extraDeliveryFee
        ?? d.adjustmentKsh ?? d.deliveryAdjustmentKsh ?? d.deliveryAdjustment;
    const rawNote = body.deliveryAdjustmentNote ?? body.adjustmentNote
        ?? d.adjustmentNote ?? d.deliveryAdjustmentNote;
    const num = (raw) => (raw === undefined || raw === null || raw === '' ? 0
        : (typeof raw === 'boolean' || typeof raw === 'object' ? NaN : Number(raw)));
    const distanceKm = num(rawDistance);
    const manualVolumeLitres = num(rawVolume);
    const manualWeightKg = num(rawWeight);
    const adjustmentKsh = num(rawAdjustment);
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > MAX_DISTANCE_KM) {
        return { ok: false, message: `Delivery distance beyond Nairobi CBD must be between 0 and ${MAX_DISTANCE_KM} km` };
    }
    if (!Number.isFinite(manualVolumeLitres) || manualVolumeLitres < 0 || manualVolumeLitres > MAX_VOLUME_LITRES) {
        return { ok: false, message: `Product volume must be between 0 and ${MAX_VOLUME_LITRES} litres` };
    }
    if (!Number.isFinite(manualWeightKg) || manualWeightKg < 0 || manualWeightKg > MAX_WEIGHT_KG) {
        return { ok: false, message: `Product weight must be between 0 and ${MAX_WEIGHT_KG} kg` };
    }
    if (!Number.isFinite(adjustmentKsh) || adjustmentKsh < 0 || adjustmentKsh > MAX_DELIVERY_FEE) {
        return { ok: false, message: `Delivery adjustment must be between 0 and ${MAX_DELIVERY_FEE}` };
    }
    const adjustmentNote = rawNote === undefined || rawNote === null ? null
        : String(rawNote).trim().slice(0, 500) || null;
    return {
        ok: true,
        distanceKm: round2(distanceKm),
        distanceBeyondCbdKm: round2(distanceKm),
        manualVolumeLitres: round2(manualVolumeLitres),
        manualWeightKg: round2(manualWeightKg),
        adjustmentKsh: round2(adjustmentKsh),
        adjustmentNote,
    };
};

const rateOr = (value, fallback) => {
    if (value === null || value === undefined || value === '') {
        const f = Number(fallback);
        return Number.isFinite(f) && f > 0 ? f : 0;
    }
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

// vendors: [{ vendorId, storeName, baseFee, feePerKm, feePerLitre,
//             feePerKg?, volumeLitres (from products), weightKg?,
//             quantity, shippingZone? (its fee replaces baseFee) }]
// fallback: { baseFee, feePerKm, feePerLitre, feePerKg } admin rates for
// vendors who have not manually filled their own.
//
// Nairobi CBD rule: the order delivery total is at least
// MIN_DELIVERY_FEE (KSh 200, per order not per vendor), covering the
// first CBD_INCLUDED_WEIGHT_KG (5 kg). distanceKm means kilometres
// BEYOND the CBD, charged at each vendor's per-km rate. Weight comes
// from product weightKg (else volume litres approx kg, else the
// hand-filled manual weight/volume); excess weight over 5 kg is
// charged per kg — at feePerKg when set, else the per-litre rate as a
// proxy on the excess not already charged as volume. A manual
// adjustmentKsh (>= 0) is added on top. Any shortfall to the minimum,
// and the adjustment, are allocated to the first vendor's breakdown
// entry (minimumAdjustment / adjustmentFee) so the breakdown always
// sums to the charged total.
const computeDeliveryQuote = ({
    vendors = [], distanceKm = 0, distanceBeyondCbdKm,
    manualVolumeLitres = 0, manualWeightKg = 0,
    adjustmentKsh = 0, adjustmentNote = null,
    minimumFee = MIN_DELIVERY_FEE, fallback = {},
} = {}) => {
    const distance = Math.max(0, Number(distanceBeyondCbdKm ?? distanceKm) || 0);
    const productVolume = vendors.reduce((sum, v) => sum + Math.max(0, Number(v.volumeLitres) || 0), 0);
    const manualVolume = Math.max(0, Number(manualVolumeLitres) || 0);
    // A vendor's product weight: explicit weightKg, else its product
    // volume in litres approx kg.
    const ownWeight = (v) => Math.max(0, Number(v.weightKg) || 0)
        || Math.max(0, Number(v.volumeLitres) || 0);
    const explicitWeight = vendors.reduce((sum, v) => sum + Math.max(0, Number(v.weightKg) || 0), 0);
    const productWeight = vendors.reduce((sum, v) => sum + ownWeight(v), 0);
    const manualWeight = Math.max(0, Number(manualWeightKg) || 0);
    // Total weight: product weights win; else hand-filled weight; else
    // volume litres approx kg (product volume, else hand-filled volume).
    const totalWeight = productWeight > 0 ? productWeight
        : (manualWeight > 0 ? manualWeight
            : (productVolume > 0 ? productVolume : manualVolume));
    const excessWeight = Math.max(0, totalWeight - CBD_INCLUDED_WEIGHT_KG);
    const totalQuantity = vendors.reduce((sum, v) => sum + Math.max(0, Number(v.quantity) || 0), 0);
    const share = (v, productTotal, manualTotal, own) => {
        // Product totals win; a hand-filled total is only used when no
        // product carries the measure, split across vendors by quantity.
        if (productTotal > 0) return Math.max(0, Number(own) || 0);
        if (!manualTotal) return 0;
        return totalQuantity > 0
            ? manualTotal * Math.max(0, Number(v.quantity) || 0) / totalQuantity
            : manualTotal / Math.max(1, vendors.length);
    };
    const breakdown = vendors.map((v) => {
        const volumeLitres = share(v, productVolume, manualVolume, v.volumeLitres);
        // Vendor weight: own product weight, else its volume approx kg,
        // else a quantity share of the hand-filled weight/volume.
        const weightKg = productWeight > 0
            ? ownWeight(v)
            : (manualWeight > 0
                ? share(v, 0, manualWeight, 0)
                : volumeLitres);
        // This vendor's share of the order-level excess over 5 kg.
        const excessWeightKg = totalWeight > 0
            ? excessWeight * weightKg / totalWeight : 0;
        const zone = v.shippingZone || null;
        const zoneFee = zone
            ? round2(Math.max(0, Number(zone.baseRate ?? zone.rate ?? zone.fee) || 0))
            : null;
        const vendorBaseFee = rateOr(v.baseFee, fallback.baseFee);
        const baseFee = zone ? zoneFee : vendorBaseFee;
        const feePerKm = rateOr(v.feePerKm, fallback.feePerKm);
        const feePerLitre = rateOr(v.feePerLitre, fallback.feePerLitre);
        const explicitFeePerKg = (v.feePerKg === null || v.feePerKg === undefined || v.feePerKg === '')
            && (fallback.feePerKg === null || fallback.feePerKg === undefined || fallback.feePerKg === '')
            ? null : rateOr(v.feePerKg, fallback.feePerKg);
        const feePerKg = explicitFeePerKg === null ? feePerLitre : explicitFeePerKg;
        const distanceFee = round2(feePerKm * distance);
        const volumeFee = round2(feePerLitre * volumeLitres);
        // Excess-weight fee: explicit per-kg rate charges the whole
        // excess share; the per-litre proxy only charges excess not
        // already charged as volume (no double-counting litres as kg).
        const chargeableExcessKg = explicitFeePerKg === null
            ? Math.max(0, excessWeightKg - volumeLitres)
            : excessWeightKg;
        const weightFee = round2(feePerKg * chargeableExcessKg);
        return {
            vendorId: v.vendorId || null,
            storeName: v.storeName || null,
            zoneId: zone ? (zone.id || zone._id || null) : null,
            shippingZoneId: zone ? (zone.id || zone._id || null) : null,
            zoneName: zone ? (zone.name || null) : null,
            zoneAreas: zone ? (zone.areas ?? zone.regions ?? null) : null,
            zoneRegions: zone ? (zone.areas ?? zone.regions ?? null) : null,
            zoneFee,
            vendorBaseFee: round2(vendorBaseFee),
            baseFee: round2(baseFee),
            feePerKm: round2(feePerKm),
            feePerLitre: round2(feePerLitre),
            feePerKg: round2(feePerKg),
            distanceKm: round2(distance),
            distanceBeyondCbdKm: round2(distance),
            volumeLitres: round2(volumeLitres),
            weightKg: round2(weightKg),
            excessWeightKg: round2(excessWeightKg),
            distanceFee,
            volumeFee,
            weightFee,
            adjustmentFee: 0,
            minimumAdjustment: 0,
            fee: round2(baseFee + distanceFee + volumeFee + weightFee),
        };
    });
    const adjustment = round2(Math.max(0, Number(adjustmentKsh) || 0));
    const subtotal = round2(breakdown.reduce((sum, b) => sum + b.fee, 0) + adjustment);
    const minimum = vendors.length
        ? Math.max(0, Number(minimumFee) || 0) : 0;
    const minimumAdjustment = round2(Math.max(0, minimum - subtotal));
    if (breakdown.length && (adjustment > 0 || minimumAdjustment > 0)) {
        breakdown[0].adjustmentFee = adjustment;
        breakdown[0].minimumAdjustment = minimumAdjustment;
        breakdown[0].fee = round2(breakdown[0].fee + adjustment + minimumAdjustment);
    }
    return {
        total: round2(subtotal + minimumAdjustment),
        subtotalBeforeMinimum: subtotal,
        minimumFee: round2(minimum),
        cbdBaseFee: CBD_BASE_FEE,
        minimumAdjustment,
        adjustmentKsh: adjustment,
        adjustmentNote: adjustmentNote || null,
        distanceKm: round2(distance),
        distanceBeyondCbdKm: round2(distance),
        volumeLitres: round2(productVolume > 0 ? productVolume : manualVolume),
        productVolumeLitres: round2(productVolume),
        manualVolumeLitres: round2(manualVolume),
        weightKg: round2(totalWeight),
        weightSource: explicitWeight > 0 ? 'product-weight'
            : (productWeight > 0 ? 'volume-approx-kg'
                : (manualWeight > 0 ? 'manual-weight'
                    : (manualVolume > 0 ? 'manual-volume-approx-kg' : 'none'))),
        productWeightKg: round2(productWeight),
        manualWeightKg: round2(manualWeight),
        includedWeightKg: CBD_INCLUDED_WEIGHT_KG,
        excessWeightKg: round2(excessWeight),
        breakdown,
    };
};

const orderDeliveryFee = (order) => {
    const fee = Number(order?.shippingPrice ?? order?.deliveryFee ?? 0);
    return Number.isFinite(fee) && fee > 0 ? round2(fee) : 0;
};

const orderAmountPaid = (order) => {
    const total = Number(order?.totalPrice || 0);
    let paid = Number(order?.amountPaid || 0);
    if (!Number.isFinite(paid) || paid < 0) paid = 0;
    // Old fully-paid rows predate amount_paid: a paid order has, by
    // definition, had its total paid.
    if (order?.isPaid && total > paid) paid = total;
    return round2(paid);
};

const orderBalanceDue = (order) => {
    if (order?.isPaid) return 0;
    return round2(Math.max(0, Number(order?.totalPrice || 0) - orderAmountPaid(order)));
};

// COD deposit: exactly 50% of the server-computed order total. The
// deposit is always recomputed from totalPrice here — a client-sent
// deposit/amount is never trusted. depositAmount is the exact half
// (round2); the STK charge rounds up to whole KSh like every STK push,
// so amountPaid may exceed the exact half by under KSh 1 and the balance
// due on delivery shrinks by the same amount.
const COD_DEPOSIT_PERCENT = 50;
const codDepositAmount = (orderOrTotal) => {
    const total = Number(
        orderOrTotal && typeof orderOrTotal === 'object'
            ? orderOrTotal.totalPrice : orderOrTotal) || 0;
    return total > 0 ? round2(total * COD_DEPOSIT_PERCENT / 100) : 0;
};
// Has the 50% deposit been covered? True when the deposit flag is set, the
// order is fully paid, or amountPaid already reaches the exact half (e.g.
// a legacy delivery-fee payment that happened to cover half the total).
const depositCovered = (order) => {
    if (!order) return false;
    // Import has no deposit plan: depositPaid is only a legacy marker that
    // an old 50% payment was already applied (duplicate-callback guard).
    if (isImportOrder(order)) return Boolean(order.isPaid || order.depositPaid);
    if (order.isPaid || order.depositPaid) return true;
    const deposit = codDepositAmount(order);
    return deposit > 0 && orderAmountPaid(order) + 0.01 >= deposit;
};
// What the buyer must pay NOW, server-recomputed: COD = the unpaid part
// of the 50% deposit (legacy partial payments count toward it); every
// other method = 100% of the remaining balance upfront.
const amountDueNow = (order) => {
    if (!order || order.isPaid) return 0;
    if (isImportOrder(order)) {
        // Confirm-first: nothing due until admin confirms the quote.
        // Both paths then owe the FULL remaining amount on order; any
        // legacy 50% payment counts toward it, never toward delivery.
        if (importModeOf(order)==='confirm-first'
            && !['quote_confirmed','payment_pending','deposit_pending','deposit_paid','ordered','shipped','arrived','out_for_delivery'].includes(String(order.importStatus||order.import_status||'quote_pending'))) return 0;
        return orderBalanceDue(order);
    }
    if (isCashOnDelivery(order.paymentMethod)) {
        return round2(Math.max(0, codDepositAmount(order) - orderAmountPaid(order)));
    }
    return orderBalanceDue(order);
};
// What stays due when the order is delivered: COD = the other 50% (less
// any STK round-up already paid); upfront methods = nothing once the
// 100% charge lands, so this is 0 before payment too — balanceDue is
// the figure for those.
const balanceDueOnDelivery = (order) => {
    if (!order || order.isPaid) return 0;
    // Import is paid in full on order — no balance on delivery, ever.
    if (!isCashOnDelivery(order.paymentMethod)) return 0;
    const deposit = codDepositAmount(order);
    const paidTowardDeposit = Math.min(orderAmountPaid(order), deposit);
    return round2(Math.max(0, Number(order.totalPrice || 0) - deposit
        - Math.max(0, orderAmountPaid(order) - paidTowardDeposit)));
};
// Payment-plan block shared by order/invoice/payment responses.
const paymentPlanFor = (order) => {
    const cod = isCashOnDelivery(order?.paymentMethod);
    const imp = isImportOrder(order);
    const importMode = imp ? importModeOf(order) : null;
    const total = round2(Number(order?.totalPrice || 0));
    const deposit = cod ? codDepositAmount(order) : 0;
    return {
        isCod: cod,
        isImport: imp,
        fulfilmentType: imp ? 'import' : 'local',
        importMode,
        importStatus: imp ? (['deposit_pending','deposit_paid'].includes(String(order?.importStatus || order?.import_status || '')) && !order?.isPaid ? 'payment_pending' : (order?.importStatus || order?.import_status || (importMode==='confirm-first' ? 'quote_pending' : 'payment_pending'))) : null,
        importQuoteTotal: order?.importQuoteTotal ?? order?.import_quote_total ?? null,
        importEta: order?.importEta || order?.import_eta || null,
        importQuoteNote: order?.importQuoteNote || order?.import_quote_note || null,
        importQuoteConfirmedAt: order?.importQuoteConfirmedAt || order?.import_quote_confirmed_at || null,
        paymentPlan: imp ? (importMode==='confirm-first' ? 'import-confirm-first-full' : 'import-full-100') : (cod ? 'cod-50-50' : 'upfront-100'),
        depositPercent: cod ? COD_DEPOSIT_PERCENT : 100,
        depositAmount: deposit,
        codDepositAmount: deposit,
        depositPaid: cod ? depositCovered(order) : Boolean(order?.isPaid),
        depositPaidAt: order?.depositPaidAt || null,
        amountDueNow: amountDueNow(order),
        fullAmount: total,
        importFullAmount: imp ? total : null,
        importTerms: imp ? IMPORT_FULL_TERMS : null,
        upfrontAmount: imp ? amountDueNow(order) : (cod ? deposit : total),
        balanceDueOnDelivery: balanceDueOnDelivery(order),
        // Both buyer payment agreements, server-computed from the same
        // total so checkout/invoice/order-form show identical figures:
        // upfront 100% now (nothing on delivery), or COD 50% deposit
        // now + 50% balance on delivery. Delivery fee is inside total.
        paymentOptions: [
            { plan: 'upfront-100', label: 'UPFRONT — pay 100% now', amountDueNow: total, balanceDueOnDelivery: 0, total },
            { plan: 'cod-50-50', label: 'CASH ON DELIVERY — 50% deposit now, 50% on delivery', amountDueNow: codDepositAmount(order), balanceDueOnDelivery: round2(Math.max(0, total - codDepositAmount(order))), total },
            { plan: 'import-confirm-first-full', label: `IMPORT — confirm price/ETA first, then pay the full amount on order. ${IMPORT_FULL_TERMS}`, amountDueNow: 0, fullAmountAfterQuote: total, balanceDueOnDelivery: 0, total },
            { plan: 'import-full-100', label: `IMPORT — pay the full amount on order now. ${IMPORT_FULL_TERMS}`, amountDueNow: total, fullAmount: total, balanceDueOnDelivery: 0, total },
        ],
    };
};

const paymentStatusFor = (order) => {
    if (order?.isPaid) return 'PAID';
    if (isImportOrder(order)) {
        if (importModeOf(order)==='confirm-first'
            && !['quote_confirmed','payment_pending','deposit_pending','deposit_paid','ordered','shipped','arrived','out_for_delivery'].includes(String(order.importStatus||order.import_status||'quote_pending'))) return 'IMPORT_QUOTE_PENDING';
        return 'IMPORT_PAYMENT_PENDING';
    }
    if (isCashOnDelivery(order?.paymentMethod) && depositCovered(order)) return 'DEPOSIT_PAID';
    if (order?.deliveryFeePaid) return 'DELIVERY_PAID';
    return 'PENDING';
};

// Apply a completed M-Pesa payment to an order, purpose-aware. Mutates
// and returns the order; the caller persists it. Idempotent for partial
// payments: re-applying after the deposit (or legacy delivery fee) is
// covered never double-counts amountPaid (duplicate callbacks /
// reconciliation self-heal rely on it).
const applyPaymentToOrder = (order, payment, paidAmount, nowIso = new Date().toISOString()) => {
    if (!order) return order;
    const purpose = ['deposit', 'delivery'].includes(payment?.purpose)
        ? payment.purpose : 'full';
    const total = Number(order.totalPrice || 0);
    let amount = Number(paidAmount ?? payment?.amount);
    if (!Number.isFinite(amount) || amount <= 0) amount = Number(payment?.amount || 0);
    if (!Number.isFinite(amount) || amount < 0) amount = 0;

    if (purpose === 'deposit' || purpose === 'delivery') {
        // Skip the amountPaid add when this partial was already applied:
        // a deposit once the deposit is covered, a legacy delivery fee
        // once deliveryFeePaid is set. A legacy fee paid before the 50%
        // rule still counts toward the deposit, and a deposit top-up
        // (deposit not yet covered) still adds.
        const alreadyApplied = purpose === 'deposit'
            ? depositCovered(order)
            : Boolean(order.deliveryFeePaid);
        if (!alreadyApplied) {
            order.amountPaid = round2(orderAmountPaid(order) + amount);
        }
        if (purpose === 'delivery') {
            order.deliveryFeePaid = true;
            order.deliveryPaidAt = order.deliveryPaidAt || nowIso;
        }
        if (isImportOrder(order)) {
            // Legacy 50% Import payment: counts toward the full amount;
            // the remainder stays due on order, not on delivery.
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || nowIso;
            order.depositAmount = 0;
            if (['quote_pending','quote_confirmed','deposit_pending','deposit_paid'].includes(String(order.importStatus||'payment_pending'))) order.importStatus = 'payment_pending';
        } else if (depositCovered(order)) {
            order.depositPaid = true;
            order.depositPaidAt = order.depositPaidAt || nowIso;
            order.depositAmount = codDepositAmount(order);
        }
        // Only a partial payment that actually covers the whole total
        // may settle the order; otherwise the remaining 50% stays due
        // on delivery.
        if (!order.isPaid && total > 0 && orderBalanceDue(order) <= 0) {
            order.isPaid = true;
            order.paidAt = order.paidAt || nowIso;
            if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
        }
    } else {
        order.isPaid = true;
        order.paidAt = order.paidAt || nowIso;
        order.amountPaid = total > 0 ? round2(total) : round2(orderAmountPaid(order) + amount);
        order.deliveryFeePaid = true;
        order.deliveryPaidAt = order.deliveryPaidAt || nowIso;
        order.depositPaid = true;
        order.depositPaidAt = order.depositPaidAt || nowIso;
        order.depositAmount = isCashOnDelivery(order.paymentMethod) ? codDepositAmount(order) : 0;
        if (isImportOrder(order) && ['quote_pending','quote_confirmed','payment_pending','deposit_pending','deposit_paid'].includes(String(order.importStatus||'payment_pending'))) order.importStatus = 'ordered';
        if (!order.status || String(order.status).toLowerCase() === 'pending') order.status = 'paid';
    }
    order.balanceDue = orderBalanceDue(order);
    order.paymentStatus = paymentStatusFor(order);
    order.invoiceStatus = order.paymentStatus;
    return order;
};

// Idempotent schema upgrade (same pattern as guestCheckout/agreements):
// schema.sql carries the same statements for fresh databases; this lets a
// deployed server self-heal on first use. items_price has no default so
// pre-existing rows stay NULL and rowToOrder can fall back to
// total - shipping for them.
const DELIVERY_SCHEMA_SQL = [
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2)',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_km NUMERIC(12,2)',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee_per_litre NUMERIC(12,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS volume_litres NUMERIC(12,3) DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(12,3) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_km NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_volume_litres NUMERIC(12,3) DEFAULT 0',
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_breakdown JSONB DEFAULT '[]'",
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_weight_kg NUMERIC(12,3) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_adjustment_ksh NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_adjustment_note TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_price NUMERIC(12,2)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_price NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_price NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_paid BOOLEAN DEFAULT false',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_paid_at TIMESTAMPTZ',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(12,2)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS deposit_paid BOOLEAN DEFAULT false',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS deposit_paid_at TIMESTAMPTZ',
    "ALTER TABLE payments ADD COLUMN IF NOT EXISTS purpose VARCHAR(20) DEFAULT 'full'",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfilment_type VARCHAR(20) DEFAULT 'local'",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_mode VARCHAR(30)",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_status VARCHAR(40)",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_total NUMERIC(12,2)",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_eta TEXT",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_note TEXT",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_quote_confirmed_at TIMESTAMPTZ",
];
const ensuredPools = new WeakMap();
const ensureDeliverySchema = (pool) => {
    if (!pool || typeof pool.query !== 'function') return Promise.resolve();
    if (!ensuredPools.has(pool)) {
        ensuredPools.set(pool, (async () => {
            for (const sql of DELIVERY_SCHEMA_SQL) await pool.query(sql);
        })().catch((e) => {
            ensuredPools.delete(pool);
            console.warn('Delivery schema ensure failed:', e.message);
        }));
    }
    return ensuredPools.get(pool);
};

module.exports = {
    round2,
    MAX_DELIVERY_FEE,
    parseDeliveryFee,
    parseDeliveryInput,
    computeDeliveryQuote,
    MAX_DISTANCE_KM,
    MAX_VOLUME_LITRES,
    MAX_WEIGHT_KG,
    CBD_BASE_FEE,
    MIN_DELIVERY_FEE,
    CBD_INCLUDED_WEIGHT_KG,
    isCashOnDelivery,
    isImportOrder,
    IMPORT_FULL_TERMS,
    importModeOf,
    parseImportSelection,
    computeDeliveryFee,
    orderDeliveryFee,
    orderAmountPaid,
    orderBalanceDue,
    COD_DEPOSIT_PERCENT,
    codDepositAmount,
    depositCovered,
    amountDueNow,
    balanceDueOnDelivery,
    paymentPlanFor,
    paymentStatusFor,
    applyPaymentToOrder,
    DELIVERY_SCHEMA_SQL,
    ensureDeliverySchema,
};
