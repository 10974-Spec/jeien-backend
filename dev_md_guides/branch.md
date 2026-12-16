# branch
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- Branch muse-jeien-fixes-20261216 (from origin/main 86263d3): CORS Idempotency-Key, Daraja IPv6 fallback, vendor delivery fees + COD upfront delivery payment, order form, keepAlive no-op. Mock test test.delivery-cod.js. Not deployed from this branch yet.
