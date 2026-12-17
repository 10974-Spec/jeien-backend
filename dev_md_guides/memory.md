# memory
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- 2026-12-16: backend on Scaleway PM2 (no IPv4 route, IPv6 works for Daraja; keepAlive no-op unless KEEPALIVE_URL). No free delivery: vendor delivery_fee + flat-rate fallback. COD = delivery fee upfront via M-Pesa, balance cash on delivery; paymentStatus DELIVERY_PAID. Order form != invoice.
## 2026-12-16 shipping zones + Nairobi CBD minimum
- Peter's rule: minimum/base delivery KSh 200 Nairobi CBD under 5 kg, per order; beyond-CBD km added at per-km rate; manual adjustment space (>=0 + note). Platform zone = vendor_id NULL. While an active platform zone exists (schema.sql seeds Nairobi CBD 200), checkout requires a zone selection per vendor — frontend must send shippingZoneSelections/shippingZoneId.
## 2026-12-17 COD 50% deposit
- Peter's rule: COD = 50% deposit now, 50% on delivery (supersedes 2026-12-16 delivery-fee-only upfront); upfront methods 100%. Legacy delivery-fee payments/orders honoured as partial credit / deliverable.
