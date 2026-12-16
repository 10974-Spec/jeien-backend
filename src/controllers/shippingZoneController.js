const ShippingZone = require('../models/ShippingZone');
const { parseShippingZoneInput, publicZone } = require('../utils/shippingZones');

// Vendor CRUD (/api/vendors/me/shipping-zones, protect + vendor role):
// a vendor only ever sees/edits their own zones. An admin using this
// route owns the platform zones (vendor_id NULL) — platform zones are
// managed here as "own" or through /api/admin/shipping-zones.
const ownVendorId = (req) => (req.user.role === 'admin' ? null : req.user._id);

const getMyShippingZones = async (req, res) => {
    try {
        const zones = await ShippingZone.find({ vendorId: ownVendorId(req) });
        res.json(zones.map(publicZone));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const createMyShippingZone = async (req, res) => {
    try {
        const parsed = parseShippingZoneInput(req.body);
        if (!parsed.ok) return res.status(400).json({ message: parsed.message });
        // Owner is forced from the token; a vendorId in the body is ignored.
        const zone = await ShippingZone.create({ ...parsed.value, vendorId: ownVendorId(req) });
        res.status(201).json(publicZone(zone));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const updateMyShippingZone = async (req, res) => {
    try {
        const parsed = parseShippingZoneInput(req.body, { partial: true });
        if (!parsed.ok) return res.status(400).json({ message: parsed.message });
        const zone = await ShippingZone.findByIdAndUpdate(
            req.params.id, parsed.value, { vendorId: ownVendorId(req) });
        if (!zone) return res.status(404).json({ message: 'Shipping zone not found' });
        res.json(publicZone(zone));
    } catch (e) { res.status(500).json({ message: e.message }); }
};

const deleteMyShippingZone = async (req, res) => {
    try {
        const deleted = await ShippingZone.findByIdAndDelete(
            req.params.id, { vendorId: ownVendorId(req) });
        if (!deleted) return res.status(404).json({ message: 'Shipping zone not found' });
        res.json({ message: 'Shipping zone deleted', id: req.params.id });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

// Public checkout zones: GET /api/vendors/shipping-zones?vendorIds=a,b
// Active platform zones + active zones of the named vendors, grouped
// for the checkout picker. Without vendorIds, every active zone is
// returned grouped the same way. ?vendorId=<id> is the single-vendor
// form; ?scope=platform returns platform zones only.
const getPublicShippingZones = async (req, res) => {
    try {
        const raw = []
            .concat(req.query.vendorIds || [], req.query.vendorId || [])
            .flatMap((v) => String(v).split(','))
            .map((v) => v.trim()).filter(Boolean);
        const vendorIds = [...new Set(raw)];
        const platformOnly = String(req.query.scope || '').toLowerCase() === 'platform';
        const zones = platformOnly
            ? await ShippingZone.find({ vendorId: null, activeOnly: true })
            : (vendorIds.length
                ? await ShippingZone.findForVendors(vendorIds)
                : await ShippingZone.find({ activeOnly: true }));
        const list = zones.map(publicZone);
        const platformZones = list.filter((z) => !z.vendorId);
        const byVendor = {};
        for (const id of vendorIds) byVendor[id] = [];
        for (const zone of list) {
            if (!zone.vendorId) continue;
            if (!byVendor[zone.vendorId]) byVendor[zone.vendorId] = [];
            byVendor[zone.vendorId].push(zone);
        }
        res.json({
            zones: list,
            platformZones,
            vendorZones: byVendor,
            byVendor,
            vendorIds,
        });
    } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = {
    getMyShippingZones, createMyShippingZone,
    updateMyShippingZone, deleteMyShippingZone,
    getPublicShippingZones,
};
