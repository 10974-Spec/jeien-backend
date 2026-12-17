# branch
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- Branch muse-jeien-fixes-20261216 (from origin/main 86263d3): CORS Idempotency-Key, Daraja IPv6 fallback, vendor delivery fees + COD upfront delivery payment, order form, keepAlive no-op. Mock test test.delivery-cod.js. Not deployed from this branch yet.
## 2026-12-16 shipping zones + Nairobi CBD minimum
- Branch muse-jeien-shipping-zones-20261216 (from origin/main): Dukani-like zones (platform vendor_id NULL + vendor zones), vendor/public/admin CRUD, checkout selection, KSh 200 CBD base/minimum per order (first 5 kg), beyond-CBD km, excess weight, manual adjustment. Mock test test.shipping-zones.js; delivery/guest/audit totals updated to the minimum. Not merged/deployed from this branch yet.
- 2026-12-17: `muse-jeien-delivery-wording-20261217` from origin/main — PDF delivery fee label without (vendor).
## 2026-12-17 COD 50% deposit
- Branch muse-jeien-cod50-20261217 (from origin/main 89aa896): COD = 50% deposit now (purpose='deposit', DEPOSIT_PAID) + 50% on delivery, replacing delivery-fee-only upfront; other methods 100% upfront. Legacy purpose='delivery' counts toward deposit (top-up charged), legacy fee-paid orders still deliverable. Mock tests test.delivery-cod.js + test.shipping-zones.js updated.
