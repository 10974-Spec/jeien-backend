const express = require('express');
const Product = require('../models/Product');
const Category = require('../models/Category');
const { dedupeCategories } = require('../utils/categories');
const router = express.Router();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
// Dynamic sitemap: static pages + deduped categories + approved products.
// Frontend static public/sitemap.xml is the fallback; point robots/Search
// Console here once backend deploy is verified.
router.get('/sitemap.xml', async (req, res) => {
  try {
    const [products, categories] = await Promise.all([
      Product.find({ isApproved: true, isActive: true }, { limit: 5000 }),
      Category.find({}),
    ]);
    const urls = [
      ['https://jeien.com/', '1.0'], ['https://jeien.com/products', '0.9'],
      ['https://jeien.com/categories', '0.8'], ['https://jeien.com/contact', '0.5'],
      ['https://jeien.com/vendor/register', '0.6'],
      ...dedupeCategories(categories).map((c) => [`https://jeien.com/products?category=${encodeURIComponent(c.slug || c.name)}`, '0.7']),
      ...products.map((p) => [`https://jeien.com/product/${p._id}`, '0.8']),
    ];
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(([loc, pr]) => `  <url><loc>${esc(loc)}</loc><priority>${pr}</priority></url>`).join('\n')}\n</urlset>`);
  } catch (e) { res.status(500).type('text/plain').send('sitemap unavailable'); }
});
module.exports = router;
