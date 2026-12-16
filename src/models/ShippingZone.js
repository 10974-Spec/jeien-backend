const { pool } = require('../config/db');
const { publicZone, ensureShippingZoneSchema } = require('../utils/shippingZones');

// vendor_id NULL = platform (admin) zone, usable for every vendor;
// otherwise the zone belongs to that vendor only.
const rowToZone = (row) => {
    if (!row) return null;
    return publicZone({
        id: row.id,
        name: row.name,
        areas: row.areas,
        baseRate: parseFloat(row.base_rate || 0),
        isActive: row.is_active !== false,
        vendorId: row.vendor_id || null,
        vendorName: row.vendor_name || null,
        vendorStoreName: row.vendor_store_name || null,
        createdAt: row.created_at, updatedAt: row.updated_at,
    });
};

const SELECT_ZONES = `
    SELECT z.*, u.name AS vendor_name, u.store_name AS vendor_store_name
    FROM shipping_zones z
    LEFT JOIN users u ON u.id = z.vendor_id`;

const isUuid = (v) => typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

const ShippingZone = {
    // filter: { vendorId } exact owner (null = platform only),
    // { vendorIds, includePlatform } owners in list (+ platform),
    // { activeOnly }, { ids }. No filter = every zone (admin list).
    async find(filter = {}) {
        await ensureShippingZoneSchema(pool);
        const where = [];
        const values = [];
        if (filter.ids) {
            const ids = filter.ids.filter(isUuid);
            if (!ids.length) return [];
            values.push(ids);
            where.push(`z.id = ANY($${values.length}::uuid[])`);
        }
        if (filter.vendorId !== undefined) {
            if (filter.vendorId === null) {
                where.push('z.vendor_id IS NULL');
            } else if (isUuid(String(filter.vendorId))) {
                values.push(String(filter.vendorId));
                where.push(`z.vendor_id = $${values.length}`);
            } else {
                return [];
            }
        }
        if (filter.vendorIds !== undefined) {
            const ids = (filter.vendorIds || []).map(String).filter(isUuid);
            if (ids.length) {
                values.push(ids);
                where.push(filter.includePlatform
                    ? `(z.vendor_id IS NULL OR z.vendor_id = ANY($${values.length}::uuid[]))`
                    : `z.vendor_id = ANY($${values.length}::uuid[])`);
            } else if (filter.includePlatform) {
                where.push('z.vendor_id IS NULL');
            } else {
                return [];
            }
        }
        if (filter.activeOnly) where.push('z.is_active = true');
        const { rows } = await pool.query(
            `${SELECT_ZONES}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
             ORDER BY z.vendor_id NULLS FIRST, z.name`,
            values
        );
        return rows.map(rowToZone);
    },
    async findById(id) {
        if (!isUuid(String(id || ''))) return null;
        const zones = await this.find({ ids: [String(id)] });
        return zones[0] || null;
    },
    async findByIds(ids) {
        return this.find({ ids: (ids || []).map(String) });
    },
    // Active zones a buyer may pick for these vendors: platform + theirs.
    async findForVendors(vendorIds) {
        return this.find({
            vendorIds: (vendorIds || []).map(String),
            includePlatform: true,
            activeOnly: true,
        });
    },
    async findByOwnerAndName(vendorId, name) {
        const zones = await this.find({ vendorId: vendorId || null });
        const want = String(name || '').trim().toLowerCase();
        return zones.find((z) => String(z.name).trim().toLowerCase() === want) || null;
    },
    async create(data) {
        // Duplicate name for same owner: update the existing zone
        // instead of erroring / creating a second copy.
        const existing = await this.findByOwnerAndName(data.vendorId || null, data.name);
        if (existing) return this.findByIdAndUpdate(existing.id, data);
        await ensureShippingZoneSchema(pool);
        const { rows } = await pool.query(
            `INSERT INTO shipping_zones (vendor_id, name, areas, base_rate, is_active)
             VALUES ($1,$2,$3,$4,$5) RETURNING *`,
            [data.vendorId || null, data.name, data.areas,
                data.baseRate ?? data.rate ?? data.fee ?? 0,
                data.isActive !== false]
        );
        // Re-read joined so the owner name/store ride along.
        return (await this.findById(rows[0].id)) || rowToZone(rows[0]);
    },
    // opts.vendorId (when present, null = platform) scopes the update to
    // that owner — vendor CRUD can never touch another vendor's zone.
    async findByIdAndUpdate(id, data, opts = {}) {
        await ensureShippingZoneSchema(pool);
        if (!isUuid(String(id || ''))) return null;
        const colMap = {
            name: 'name', areas: 'areas', regions: 'areas',
            baseRate: 'base_rate', rate: 'base_rate', fee: 'base_rate',
isActive: 'is_active', active: 'is_active',
            vendorId: 'vendor_id',
        };
        const sets = [];
        const values = [];
        const seen = new Set();
        for (const [k, v] of Object.entries(data || {})) {
            const col = colMap[k];
            if (!col || seen.has(col)) continue;
            seen.add(col);
            values.push(v === undefined ? null : v);
            sets.push(`${col} = $${values.length}`);
        }
        if (!sets.length) {
            // Nothing to change: still honour the owner scope.
            const zone = await this.findById(id);
            if (!zone) return null;
            if ('vendorId' in opts && String(zone.vendorId || '') !== String(opts.vendorId || '')) return null;
            return zone;
        }
        values.push(String(id));
        let sql = `UPDATE shipping_zones SET ${sets.join(', ')}, updated_at=NOW() WHERE id=$${values.length}`;
        if ('vendorId' in opts) {
            if (opts.vendorId === null) {
                sql += ' AND vendor_id IS NULL';
            } else {
                values.push(String(opts.vendorId));
                sql += ` AND vendor_id = $${values.length}`;
            }
        }
        const { rows } = await pool.query(`${sql} RETURNING *`, values);
        if (!rows[0]) return null;
        return (await this.findById(rows[0].id)) || rowToZone(rows[0]);
    },
    // Returns true when a row was deleted. opts.vendorId scopes as above.
    async findByIdAndDelete(id, opts = {}) {
        await ensureShippingZoneSchema(pool);
        if (!isUuid(String(id || ''))) return false;
        const values = [String(id)];
        let sql = 'DELETE FROM shipping_zones WHERE id = $1';
        if ('vendorId' in opts) {
            if (opts.vendorId === null) {
                sql += ' AND vendor_id IS NULL';
            } else {
                values.push(String(opts.vendorId));
                sql += ` AND vendor_id = $${values.length}`;
            }
        }
        const result = await pool.query(sql, values);
        return (result.rowCount ?? 1) > 0;
    },
};

module.exports = ShippingZone;
module.exports.rowToZone = rowToZone; // exported for mock tests
