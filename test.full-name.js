// Customer names may be 1, 2, 3 or more names (registration + checkout).
const assert = require('node:assert');
const fs = require('node:fs');
const { parseGuestCheckout } = require('./src/utils/guestCheckout');

for (const [typed, expected] of [
  ['Peter', 'Peter'],
  ['Peter Brian', 'Peter Brian'],
  ['Peter Brian Gwadenya', 'Peter Brian Gwadenya'],
  ['  Peter   Brian   Gwadenya  ', 'Peter Brian Gwadenya'],
]) {
  const parsed = parseGuestCheckout({
    phone: '0712345678',
    guestInfo: { name: typed },
    shippingAddress: { fullName: typed, address: 'Nairobi', city: 'Nairobi' },
  });
  assert.strictEqual(parsed.name, expected);
  assert.strictEqual(parsed.shippingAddress.fullName, expected);
}

const auth = fs.readFileSync('src/controllers/authController.js', 'utf8');
assert.ok(auth.includes("String(req.body.name || '').trim().replace(/\\s+/g, ' ')"));
assert.ok(!/name.*split\(/.test(auth), 'registration must not split/truncate names');
console.log('full-name tests PASS');
