// Jeien agreements (screenshot v3.2, 7% commission).
// Vendor: all 6 confirmation ticks required before registration completes
// or a product can be uploaded. Buyer: accept after cart, before payment.
const VENDOR_AGREEMENT_VERSION = 'vendor-v3.2';
const BUYER_AGREEMENT_VERSION = 'buyer-v3.2';
const VENDOR_TICKS = [
  'I have read and understood this agreement.',
  'Buyer pays Jeien. I will not divert payment direct.',
  'I will deliver within 7 hours of Jeien alert, Nairobi +25km.',
  'Customer must confirm receipt by SMS/WhatsApp on own phone.',
  'Jeien deducts 7%, payout in 24hrs after customer confirms.',
  'Jeien may hold/refund if I fail to deliver as listed.',
];
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
// Accept {vendorAgreement:{version,accepted,ticks:[6 bool]}} or flat fields.
function parseVendorAgreement(body = {}) {
  const a = (body.vendorAgreement && typeof body.vendorAgreement === 'object') ? body.vendorAgreement : body;
  const ticks = a.vendorAgreementTicks || a.ticks || a.confirmations;
  const version = a.vendorAgreementVersion || a.version;
  const accepted = truthy(a.vendorAgreementAccepted ?? a.accepted);
  const allTicks = Array.isArray(ticks) && ticks.length >= 6 && ticks.slice(0, 6).every(truthy);
  if (!accepted || !allTicks || (version && version !== VENDOR_AGREEMENT_VERSION)) {
    throw Object.assign(new Error('Tick all 6 vendor agreement confirmations to continue.'), { status: 400, code: 'VENDOR_AGREEMENT_REQUIRED', agreementVersion: VENDOR_AGREEMENT_VERSION, ticks: VENDOR_TICKS });
  }
  return { version: VENDOR_AGREEMENT_VERSION, acceptedAt: new Date() };
}
function parseBuyerAgreement(body = {}) {
  const a = (body.buyerAgreement && typeof body.buyerAgreement === 'object') ? body.buyerAgreement : body;
  const version = a.buyerAgreementVersion || a.version;
  const accepted = truthy(a.buyerAgreementAccepted ?? a.agreementAccepted ?? a.accepted);
  if (!accepted || (version && version !== BUYER_AGREEMENT_VERSION)) {
    throw Object.assign(new Error('Please accept the buyer agreement before payment.'), { status: 400, code: 'BUYER_AGREEMENT_REQUIRED', agreementVersion: BUYER_AGREEMENT_VERSION });
  }
  return { version: BUYER_AGREEMENT_VERSION, acceptedAt: new Date() };
}
let ensured = false;
async function ensureAgreementSchema(pool) {
  if (ensured) return;
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS vendor_agreement_version VARCHAR(32), ADD COLUMN IF NOT EXISTS vendor_agreement_accepted_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_agreement_version VARCHAR(32), ADD COLUMN IF NOT EXISTS buyer_agreement_accepted_at TIMESTAMPTZ`);
  ensured = true;
}
module.exports = { VENDOR_AGREEMENT_VERSION, BUYER_AGREEMENT_VERSION, VENDOR_TICKS, parseVendorAgreement, parseBuyerAgreement, ensureAgreementSchema };
