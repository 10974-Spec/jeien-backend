// Category normalization/dedupe shared by controller + tests.
const normalizeKey = (value = '') => String(value).toLowerCase().trim()
  .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').replace(/s$/, '');
const slugify = (value = '') => String(value).toLowerCase().trim()
  .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function dedupeCategories(categories = []) {
  const byKey = new Map();
  for (const cat of categories) {
    if (!cat?.name) continue;
    const key = normalizeKey(cat.slug || cat.name);
    const existing = byKey.get(key);
    if (!existing || (!existing.image && cat.image)) byKey.set(key, cat);
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}
module.exports = { normalizeKey, slugify, dedupeCategories };
