# structure
## 2026-12-14 SEO/categories
- Categories deduped by normalized name/slug (image preferred, ?all=1 raw), create rejects normalized dupes + auto-slug; product category match name/slug/plural, tag search fixed (unnest), reviewCount alias; dynamic GET /api/sitemap.xml. Test: node test.seo-categories.js.
## 2026-12-16 delivery/COD
- src/utils/delivery.js: delivery-fee calc/validation, COD detection, applyPaymentToOrder, ensureDeliverySchema. src/utils/darajaHttp.js: Daraja default->IPv6->IPv4 fallback. src/utils/pdf.js: shared invoice/order-form documents. test.delivery-cod.js mock suite.
## 2026-12-16 shipping zones + Nairobi CBD minimum
- src/utils/shippingZones.js: zone validation/aliases, selection parsing/resolution, snapshot, ensureShippingZoneSchema. src/controllers/shippingZoneController.js: vendor + public zone endpoints. src/utils/delivery.js: CBD minimum/beyond-CBD/weight/adjustment quote. test.shipping-zones.js mock suite.
## 2026-12-17 COD 50% deposit
- src/utils/delivery.js: codDepositAmount/depositCovered/amountDueNow/balanceDueOnDelivery/paymentPlanFor + deposit-aware applyPaymentToOrder/paymentStatusFor. Purpose 'deposit' across paymentController/paymentReconciliation/Payment model; deposit columns in Order model + schema.sql.
