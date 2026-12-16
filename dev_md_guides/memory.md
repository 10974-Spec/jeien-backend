# memory
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- 2026-12-16: backend on Scaleway PM2 (no IPv4 route, IPv6 works for Daraja; keepAlive no-op unless KEEPALIVE_URL). No free delivery: vendor delivery_fee + flat-rate fallback. COD = delivery fee upfront via M-Pesa, balance cash on delivery; paymentStatus DELIVERY_PAID. Order form != invoice.
