# structure
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- src/utils/delivery.js: delivery-fee calc/validation, COD detection, applyPaymentToOrder, ensureDeliverySchema. src/utils/darajaHttp.js: Daraja default->IPv6->IPv4 fallback. src/utils/pdf.js: shared invoice/order-form documents. test.delivery-cod.js mock suite.
