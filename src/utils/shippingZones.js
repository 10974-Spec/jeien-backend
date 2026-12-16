// Dukani-like shipping zones.
//
// A zone is either a platform zone (vendor_id NULL, created by an admin
// and usable for every vendor's products) or a vendor zone (vendor_id =
// the owning vendor, usable only for that vendor). At checkout the buyer
// picks one active zone per vendor in the cart; the zone fee replaces
// that vendor's base delivery fee, while the manual per-km / per-litre
// rates still apply on top. Vendors with no applicable zone (neither
// their own nor a platform one) keep the legacy manual-delivery flow.
const { round2, MAX_DELIVERY_FEE } = require('./delivery');

const MAX_ZONE_NAME = 255;
const MAX_ZONE_AREAS = 2000;

const firstDefined = (...values) => values.find((v) => v !== undefined);

// areas/regions: a string, or an array of area names joined for storage.
const parseAreas = (value) => {
    if (Array.isArray(value)) {
        const parts = value.map((v) => (typeof v === 'string' ? v.trim() : ''))
            .filter(Boolean);
        if (!parts.length || parts.length !== value.length) return null;
        const joined = parts.join(', ');
        return joined.length <= MAX_ZONE_AREAS ? joined : null;
    }
    if (typeof value !== 'string') return null;
    const s = value.trim();
    return s && s.length <= MAX_ZONE_AREAS ? s : null;
};

const parseFee = (value) => {
    if (typeof value === 'boolean' || value === null || typeof value === 'object'
        || (typeof value === 'string' && value.trim() === '')) return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 && n <= MAX_DELIVERY_FEE ? round2(n) : null;
};

// Validate a create/update zone body. Aliases: regions = areas,
// rate / fee / base_rate = baseRate, active = isActive.
// partial=true (update): only validate fields that are present.
// Returns { ok, value, message } with value in canonical field names.
const parseShippingZoneInput = (body = {}, { partial = false } = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, message: 'Invalid shipping zone' };
    }
    const value = {};

    const rawName = firstDefined(body.name);
    if (rawName !== undefined) {
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name || name.length > MAX_ZONE_NAME) {
            return { ok: false, message: `Shipping zone name is required (max ${MAX_ZONE_NAME} characters)` };
        }
        value.name = name;
    } else if (!partial) {
        return { ok: false, message: 'Shipping zone name is required' };
    }

    const rawAreas = firstDefined(body.areas, body.regions, body.area, body.region);
    if (rawAreas !== undefined) {
        const areas = parseAreas(rawAreas);
        if (!areas) {
            return { ok: false, message: 'Shipping zone areas/regions are required (text or list of area names)' };
        }
        value.areas = areas;
    } else if (!partial) {
        return { ok: false, message: 'Shipping zone areas/regions are required' };
    }

    const rawFee = firstDefined(body.baseRate, body.rate, body.fee, body.base_rate, body.shippingFee);
    if (rawFee !== undefined) {
        const fee = parseFee(rawFee);
        if (fee === null) {
            return { ok: false, message: `Shipping zone fee must be between 0 and ${MAX_DELIVERY_FEE}` };
        }
        value.baseRate = fee;
    } else if (!partial) {
        value.baseRate = 0;
    }

    const rawFreeAbove = firstDefined(body.freeAbove, body.free_above);
    if (rawFreeAbove !== undefined) {
        if (rawFreeAbove === null || rawFreeAbove === '') {
            value.freeAbove = null;
        } else {
            const n = Number(rawFreeAbove);
            if (typeof rawFreeAbove === 'boolean' || !Number.isFinite(n) || n < 0) {
                return { ok: false, message: 'freeAbove must be a number of 0 or more, or null' };
            }
            value.freeAbove = round2(n);
        }
    }

    const rawActive = firstDefined(body.isActive, body.active, body.is_active);
    if (rawActive !== undefined) {
        if (typeof rawActive !== 'boolean') {
            return { ok: false, message: 'isActive must be true or false' };
        }
        value.isActive = rawActive;
    } else if (!partial) {
        value.isActive = true;
    }

    return { ok: true, value };
};

// Admin-only owner assignment: vendorId null/absent = platform zone.
const parseZoneOwner = (body = {}) => {
    const raw = firstDefined(body.vendorId, body.vendor_id, body.ownerId, body.owner_id);
    if (raw === undefined) return { ok: true, present: false, vendorId: undefined };
    if (raw === null || raw === '' || raw === 'platform') {
        return { ok: true, present: true, vendorId: null };
    }
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 100) {
        return { ok: false, message: 'vendorId must be a vendor id or null for a platform zone' };
    }
    return { ok: true, present: true, vendorId: raw.trim() };
};

// Canonical zone shape leaving the API (aliases included for the
// Dukani-style frontend: regions = areas, rate/fee = baseRate).
const publicZone = (zone) => {
    if (!zone) return null;
    const areas = zone.areas ?? zone.regions ?? null;
    const baseRate = round2(Number(zone.baseRate ?? zone.rate ?? zone.fee ?? 0) || 0);
    const vendorId = zone.vendorId ?? zone.vendor_id ?? null;
    const isActive = zone.isActive !== false && zone.active !== false;
    return {
        _id: zone._id || zone.id, id: zone.id || zone._id,
        name: zone.name,
        areas, regions: areas,
        baseRate, rate: baseRate, fee: baseRate,
        freeAbove: zone.freeAbove ?? zone.free_above ?? null,
        isActive, active: isActive,
        vendorId,
        ownerId: vendorId,
        ownerType: vendorId ? 'vendor' : 'platform',
        isPlatform: !vendorId,
        vendorName: zone.vendorName ?? null,
        vendorStoreName: zone.vendorStoreName ?? null,
        createdAt: zone.createdAt ?? null,
        updatedAt: zone.updatedAt ?? null,
    };
};

// Zones a buyer may pick for one vendor: active platform + own zones.
const zonesForVendor = (zones, vendorId) => (zones || [])
    .filter((z) => z && z.isActive !== false
        && (!z.vendorId || String(z.vendorId) === String(vendorId)));

// Parse checkout zone selections:
//   shippingZoneSelections: [{ vendorId, zoneId }]  (per vendor)
//   shippingZoneId: '<zone id>'                     (single; a platform
//     zone then applies to every vendor, a vendor zone to its vendor)
// Also accepts the same fields nested under body.delivery.
// Returns { ok, selections: Map vendorId->zoneId, singleZoneId, message }.
const parseShippingZoneSelections = (body = {}) => {
    const delivery = body.delivery && typeof body.delivery === 'object' ? body.delivery : {};
    const rawList = firstDefined(body.shippingZoneSelections, body.shippingZones,
        delivery.shippingZoneSelections, delivery.shippingZones);
    const rawSingle = firstDefined(body.shippingZoneId, body.shipping_zone_id,
        delivery.shippingZoneId, delivery.shipping_zone_id);
    const selections = new Map();

    if (rawList !== undefined && rawList !== null) {
        if (!Array.isArray(rawList)) {
            return { ok: false, message: 'shippingZoneSelections must be a list of {vendorId, zoneId}' };
        }
        for (const entry of rawList) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return { ok: false, message: 'Each shipping zone selection needs a vendorId and a zoneId' };
            }
            const vendorId = firstDefined(entry.vendorId, entry.vendor_id, entry.vendor);
            const zoneId = firstDefined(entry.zoneId, entry.shippingZoneId, entry.zone_id, entry.id, entry._id);
            if (!vendorId || typeof vendorId !== 'string' && typeof vendorId !== 'number'
                || !zoneId || typeof zoneId !== 'string' && typeof zoneId !== 'number') {
                return { ok: false, message: 'Each shipping zone selection needs a vendorId and a zoneId' };
            }
            const key = String(vendorId);
            if (selections.has(key) && selections.get(key) !== String(zoneId)) {
                return { ok: false, message: 'Conflicting shipping zones selected for one vendor' };
            }
            selections.set(key, String(zoneId));
        }
    }

    let singleZoneId = null;
    if (rawSingle !== undefined && rawSingle !== null && rawSingle !== '') {
        if (typeof rawSingle !== 'string' && typeof rawSingle !== 'number') {
            return { ok: false, message: 'shippingZoneId must be a shipping zone id' };
        }
        singleZoneId = String(rawSingle);
    }
    return { ok: true, selections, singleZoneId };
};

// Resolve selections against the cart's vendors + the zones that exist.
// vendors: [{ vendorId, storeName }]; zones: every zone that could apply
// (active platform + cart vendors' zones, plus any selected zone rows so
// inactive / wrong-vendor selections get a precise error).
// Returns { ok, byVendor: Map vendorId->zone, message, code, vendorId,
//           shippingZones } — shippingZones lists what the buyer may pick
// for the vendor named in a SHIPPING_ZONE_REQUIRED error.
const resolveShippingZones = ({ vendors = [], zones = [], selections = new Map(), singleZoneId = null } = {}) => {
    const cartVendorIds = vendors.map((v) => String(v.vendorId));
    const zoneById = new Map((zones || []).filter(Boolean).map((z) => [String(z.id || z._id), z]));
    const fail = (message, extra = {}) => ({ ok: false, message, ...extra });

    for (const vendorId of selections.keys()) {
        if (!cartVendorIds.includes(vendorId)) {
            return fail('Shipping zone selected for a vendor who is not in this order',
                { code: 'SHIPPING_ZONE_INVALID', vendorId });
        }
    }

    const chosen = new Map(selections);
    if (singleZoneId) {
        const zone = zoneById.get(String(singleZoneId));
        if (!zone) return fail('Selected shipping zone was not found', { code: 'SHIPPING_ZONE_INVALID' });
        if (zone.isActive === false) {
            return fail('Selected shipping zone is not available', { code: 'SHIPPING_ZONE_INVALID' });
        }
        const targets = zone.vendorId ? [String(zone.vendorId)] : cartVendorIds;
        if (zone.vendorId && !cartVendorIds.includes(String(zone.vendorId))) {
            return fail('Selected shipping zone does not belong to a vendor in this order',
                { code: 'SHIPPING_ZONE_INVALID', vendorId: String(zone.vendorId) });
        }
        for (const vendorId of targets) {
            if (chosen.has(vendorId) && chosen.get(vendorId) !== String(singleZoneId)) {
                return fail('Conflicting shipping zones selected for one vendor',
                    { code: 'SHIPPING_ZONE_INVALID', vendorId });
            }
            chosen.set(vendorId, String(singleZoneId));
        }
    }

    const byVendor = new Map();
    for (const vendor of vendors) {
        const vendorId = String(vendor.vendorId);
        const applicable = zonesForVendor(zones, vendorId);
        const zoneId = chosen.get(vendorId);
        if (!zoneId) {
            if (applicable.length) {
                return fail(
                    `Please select a shipping zone for ${vendor.storeName || 'this vendor'}`,
                    {
                        code: 'SHIPPING_ZONE_REQUIRED', vendorId,
                        shippingZones: applicable.map(publicZone),
                    });
            }
            continue; // no zones for this vendor: legacy manual flow
        }
        const zone = zoneById.get(String(zoneId));
        if (!zone) {
            return fail('Selected shipping zone was not found',
                { code: 'SHIPPING_ZONE_INVALID', vendorId });
        }
        if (zone.isActive === false) {
            return fail('Selected shipping zone is not available',
                { code: 'SHIPPING_ZONE_INVALID', vendorId });
        }
        if (zone.vendorId && String(zone.vendorId) !== vendorId) {
            return fail('Selected shipping zone does not belong to this vendor',
                { code: 'SHIPPING_ZONE_INVALID', vendorId });
        }
        byVendor.set(vendorId, publicZone(zone));
    }
    return { ok: true, byVendor };
};

// Order-level snapshot from the per-vendor zones actually charged.
// One distinct zone -> its id/name/areas. Several distinct zones -> the
// joined names/areas with a null id (deliveryBreakdown stays the
// per-vendor truth). No zone -> all null.
const zoneSnapshot = (zones) => {
    const distinct = [];
    const seen = new Set();
    for (const zone of zones || []) {
        if (!zone) continue;
        const id = String(zone.id || zone._id || '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        distinct.push(zone);
    }
    if (!distinct.length) {
        return { shippingZoneId: null, shippingZoneName: null, shippingZoneAreas: null };
    }
    if (distinct.length === 1) {
        const z = distinct[0];
        return {
            shippingZoneId: z.id || z._id || null,
            shippingZoneName: z.name || null,
            shippingZoneAreas: z.areas ?? z.regions ?? null,
        };
    }
    return {
        shippingZoneId: null,
        shippingZoneName: distinct.map((z) => z.name).filter(Boolean).join('; ') || null,
        shippingZoneAreas: distinct.map((z) => z.areas ?? z.regions).filter(Boolean).join('; ') || null,
    };
};

// Per-vendor selections as charged, from an order's deliveryBreakdown.
const selectionsFromBreakdown = (breakdown) => (Array.isArray(breakdown) ? breakdown : [])
    .filter((b) => b && (b.zoneId || b.shippingZoneId))
    .map((b) => ({
        vendorId: b.vendorId || null,
        storeName: b.storeName || null,
        zoneId: b.zoneId || b.shippingZoneId,
        zoneName: b.zoneName || null,
        zoneAreas: b.zoneAreas ?? b.zoneRegions ?? null,
        zoneFee: b.zoneFee ?? null,
    }));

// Snapshot object for order/invoice payloads (null when no zone).
const orderShippingZone = (order = {}) => {
    const id = order.shippingZoneId ?? order.shipping_zone_id ?? null;
    const name = order.shippingZoneName ?? order.shipping_zone_name ?? null;
    const areas = order.shippingZoneAreas ?? order.shipping_zone_areas ?? null;
    if (!id && !name) return null;
    return { id, _id: id, name, areas, regions: areas };
};

// Idempotent schema upgrade (same pattern as delivery/guestCheckout):
// schema.sql carries the same statements for fresh databases; this lets
// a deployed server self-heal on first use. Existing admin zones keep
// vendor_id NULL = platform zones. orders.shipping_zone_id is SET NULL
// if the zone is later deleted — the name/areas snapshot survives.
const SHIPPING_ZONE_SCHEMA_SQL = [
    `CREATE TABLE IF NOT EXISTS shipping_zones (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        vendor_id UUID REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        areas TEXT NOT NULL,
        base_rate NUMERIC(10,2) NOT NULL DEFAULT 0,
        free_above NUMERIC(10,2),
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    'ALTER TABLE shipping_zones ADD COLUMN IF NOT EXISTS vendor_id UUID REFERENCES users(id) ON DELETE CASCADE',
    'CREATE INDEX IF NOT EXISTS idx_shipping_zones_vendor ON shipping_zones(vendor_id)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_id UUID REFERENCES shipping_zones(id) ON DELETE SET NULL',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_name VARCHAR(255)',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_zone_areas TEXT',
    `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_shipping_zone_id_fk') THEN
            ALTER TABLE orders ADD CONSTRAINT orders_shipping_zone_id_fk
                FOREIGN KEY (shipping_zone_id) REFERENCES shipping_zones(id) ON DELETE SET NULL;
        END IF;
    END $$`,
];
const ensuredPools = new WeakMap();
const ensureShippingZoneSchema = (pool) => {
    if (!pool || typeof pool.query !== 'function') return Promise.resolve();
    if (!ensuredPools.has(pool)) {
        ensuredPools.set(pool, (async () => {
            for (const sql of SHIPPING_ZONE_SCHEMA_SQL) await pool.query(sql);
        })().catch((e) => {
            ensuredPools.delete(pool);
            console.warn('Shipping zone schema ensure failed:', e.message);
        }));
    }
    return ensuredPools.get(pool);
};

module.exports = {
    MAX_ZONE_NAME, MAX_ZONE_AREAS,
    parseShippingZoneInput, parseZoneOwner, publicZone,
    zonesForVendor, parseShippingZoneSelections, resolveShippingZones,
    zoneSnapshot, selectionsFromBreakdown, orderShippingZone,
    SHIPPING_ZONE_SCHEMA_SQL, ensureShippingZoneSchema,
};
