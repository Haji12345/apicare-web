// ========================================================================
// Local tests for order-pipeline/Code.gs — no Google account needed.
//   node order-pipeline/test.mjs
// Runs Code.gs in a sandbox with fake Sheets / Mail / Razorpay, and checks
// that its catalogue, states and shop settings match the website's data.
// ========================================================================

import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const here = new URL('.', import.meta.url);
const code = readFileSync(new URL('Code.gs', here), 'utf8');
const { honey } = await import(new URL('../src/data/honey.js', here));
const { indianStates } = await import(new URL('../src/data/india.js', here));
const { shop, analytics } = await import(new URL('../src/data/site.js', here));

const KEY_ID = 'rzp_test_abc';
const GA_KEY_ID = 'rzp_ga_abc'; // not a test key, so the GA4 purchase is not skipped
const SECRET = 'test_secret_123';

// ---------------------------------------------------------------- fakes
function makeWorld(overrides = {}) {
  const props = { RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: SECRET, NOTIFY_EMAIL: 'owner@apicare.test', ...overrides };
  const mail = [];
  const rawWrites = [];
  const ga = []; // requests to Google Analytics: { url, body }
  const logs = [];
  // gaDown: true, or (url) => the error message to throw. propsDown: Script Properties fail.
  const world = { gaDown: false, propsDown: false };
  const rzp = { orders: {}, payments: {}, seq: 0 };

  const strip = (v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v);
  const sheet = {
    rows: [],
    getLastRow() { return this.rows.length; },
    getLastColumn() { return Math.max(0, ...this.rows.map((r) => r.length)); },
    getRange(r, c, nr = 1, nc = 1) {
      const sh = this;
      return {
        setValues(v) {
          v.forEach((row, i) => row.forEach((x, j) => {
            (sh.rows[r - 1 + i] ||= [])[c - 1 + j] = strip(x);
          }));
          return this;
        },
        getValues() {
          return Array.from({ length: nr }, (_, i) =>
            Array.from({ length: nc }, (_, j) => sh.rows[r - 1 + i]?.[c - 1 + j] ?? ''));
        },
        setValue(v) { rawWrites.push(v); (sh.rows[r - 1] ||= [])[c - 1] = strip(v); return this; },
        setFontWeight() { return this; },
      };
    },
    appendRow(row) { rawWrites.push(...row); this.rows.push(row.map(strip)); },
    getDataRange() { return { getValues: () => this.rows.map((r) => [...r]) }; },
    setFrozenRows() {},
    getParent() { return ss; },
  };
  const ss = {
    getSheetByName: (n) => (n === 'Orders' && sheet.inserted ? sheet : null),
    insertSheet: () => { sheet.inserted = true; return sheet; },
    getUrl: () => 'https://docs.google.com/spreadsheets/d/test',
  };

  const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const UrlFetchApp = {
    fetch(url, opts) {
      if (url.startsWith('https://www.google-analytics.com/')) {
        if (world.gaDown) throw new Error(typeof world.gaDown === 'function' ? world.gaDown(url) : 'timeout');
        ga.push({ url, body: JSON.parse(opts.payload) });
        return url.includes('/debug/') ? reply(200, { validationMessages: [] }) : reply(204, {});
      }
      const auth = Buffer.from(opts.headers.Authorization.replace('Basic ', ''), 'base64').toString();
      if (auth !== `${KEY_ID}:${SECRET}` && auth !== `${GA_KEY_ID}:${SECRET}`) {
        return reply(401, { error: { description: 'bad auth' } });
      }
      const path = url.replace('https://api.razorpay.com/v1', '');
      const body = opts.payload ? JSON.parse(opts.payload) : null;
      let m;
      if (opts.method === 'post' && path === '/orders') {
        const id = `order_${++rzp.seq}`;
        rzp.orders[id] = { id, amount: body.amount, currency: body.currency, receipt: body.receipt, notes: body.notes };
        return reply(200, rzp.orders[id]);
      }
      if (opts.method === 'get' && path.startsWith('/orders?')) return reply(200, { items: [] });
      if ((m = path.match(/^\/orders\/([^/]+)\/payments$/))) {
        return reply(200, { items: Object.values(rzp.payments).filter((p) => p.order_id === m[1]) });
      }
      if ((m = path.match(/^\/payments\/([^/]+)\/capture$/))) {
        const p = rzp.payments[m[1]];
        assert.equal(body.amount, p.amount);
        p.status = 'captured';
        return reply(200, p);
      }
      if ((m = path.match(/^\/payments\/([^/]+)$/))) {
        const p = rzp.payments[m[1]];
        return p ? reply(200, p) : reply(400, { error: { description: 'not found' } });
      }
      return reply(404, { error: { description: `no route ${opts.method} ${path}` } });
    },
  };

  const fmt = (d, _tz, f) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: 'long', day: 'numeric',
        weekday: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
      }).formatToParts(d).map((x) => [x.type, x.value]));
    const mm = String(new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getMonth() + 1).padStart(2, '0');
    const dd = p.day.padStart(2, '0');
    if (f === 'yyMMdd') return p.year.slice(2) + mm + dd;
    if (f === 'yyyy-MM-dd HH:mm') return `${p.year}-${mm}-${dd} ${p.hour}:${p.minute}`;
    if (f === 'EEEE, d MMMM yyyy') return `${p.weekday}, ${Number(p.day)} ${p.month} ${p.year}`;
    throw new Error(`fmt ${f}`);
  };

  const triggers = [];
  const ctx = vm.createContext({
    console: {
      log: (...a) => logs.push(a.map(String).join(' ')),
      error: (...a) => logs.push(a.map(String).join(' ')),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => {
          if (world.propsDown) throw new Error('Service unavailable: Properties');
          return props[k] ?? null;
        },
      }),
    },
    Utilities: {
      base64Encode: (s) => Buffer.from(s).toString('base64'),
      computeHmacSha256Signature: (msg, key) => [...new Int8Array(createHmac('sha256', key).update(msg).digest())],
      formatDate: fmt,
    },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush() {} },
    UrlFetchApp,
    MailApp: { sendEmail: (to, subject, body, options = {}) => mail.push({ to, subject, body, ...options }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (s) => ({ setMimeType() { return this; }, s }),
    },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => triggers.push({ getHandlerFunction: () => fn }) }) }) }),
    },
  });
  vm.runInContext(`${code}\n;globalThis.__api = { doPost, reconcilePending, setup, ga4Validate, ga4Safe_, CONFIG, CATALOGUE, STATES };`, ctx);
  const api = ctx.__api;
  const post = (body) => JSON.parse(api.doPost({ postData: { contents: JSON.stringify(body) } }).s);
  const rows = () => {
    const [h, ...rest] = sheet.rows;
    return rest.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]])));
  };
  // Simulate the customer paying inside the Razorpay modal
  const pay = (orderId, status = 'captured') => {
    const id = `pay_${++rzp.seq}`;
    rzp.payments[id] = { id, order_id: orderId, amount: rzp.orders[orderId].amount, currency: 'INR', status };
    return id;
  };
  const sign = (orderId, paymentId) => createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  return Object.assign(world, { api, post, rows, pay, sign, mail, rawWrites, rzp, sheet, triggers, ga, props, logs });
}

const validOrder = () => ({
  action: 'create',
  sku: 'kewzing-south',
  size: '250g',
  quantity: 2,
  name: 'Pema Lepcha',
  email: 'Pema@Example.com',
  phone: '098765 43210',
  shipping: { line1: '12 MG Marg', line2: 'Near post office', city: 'Gangtok', state: 'Sikkim', pin: '737101' },
  mailingSame: true,
  mailing: null,
  notes: 'Gift for my mother',
  website: '',
});

// A world with the server-side GA4 purchase switched on.
const gaWorld = (extra) => makeWorld({ RAZORPAY_KEY_ID: GA_KEY_ID, GA4_API_SECRET: 'test_secret', ...extra });
const payAndVerify = (w, c) => {
  const p = w.pay(c.orderId);
  return w.post({ action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: p, razorpay_signature: w.sign(c.orderId, p) });
};
const GA_IDS = { clientId: '1234567890.1765432100', sessionId: '1765432199' };
const GA_COLUMNS = ['GA client id', 'GA session id', 'GA4 purchase sent'];
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const RANDOM_CLIENT_ID = /^\d{6,10}\.\d{10}$/;
// The Orders header as it is on the live sheet before this change.
const OLD_COLUMNS = [
  'Order ref', 'Created at', 'Status', 'Product', 'Size', 'Unit price (INR)', 'Quantity',
  'Shipping (INR)', 'Total (INR)', 'Name', 'Email', 'Phone',
  'Delivery address 1', 'Delivery address 2', 'Delivery city', 'Delivery state', 'Delivery PIN',
  'Mailing same as delivery', 'Mailing address 1', 'Mailing address 2', 'Mailing city',
  'Mailing state', 'Mailing PIN', 'Note', 'Razorpay order id', 'Razorpay payment id',
  'Paid at', 'Deliver by', 'Customer emailed', 'Dispatched',
];

// ---------------------------------------------------------------- tests
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('catalogue matches src/data/honey.js', () => {
  const { api } = makeWorld();
  const site = Object.fromEntries(honey.filter((h) => h.available).map((h) => [
    h.slug, { name: h.name, sizes: Object.fromEntries(h.sizes.map((s) => [s.weight, s.priceINR])) },
  ]));
  assert.deepEqual(JSON.parse(JSON.stringify(api.CATALOGUE)), site);
});

test('states match src/data/india.js', () => {
  assert.deepEqual([...makeWorld().api.STATES], indianStates);
});

test('shipping and delivery days match src/data/site.js', () => {
  const { CONFIG } = makeWorld().api;
  assert.equal(CONFIG.SHIPPING_INR, shop.shippingINR);
  assert.equal(CONFIG.DELIVERY_DAYS, shop.deliveryDays);
  assert.equal(CONFIG.MAX_QTY, shop.maxQuantity);
});

test('create: prices server-side, opens Razorpay order, logs every detail', () => {
  const w = makeWorld();
  const res = w.post({ ...validOrder(), price: 1, amount: 100 }); // browser-sent prices ignored
  assert.equal(res.ok, true, res.error);
  assert.match(res.ref, /^APC-\d{6}-[A-Z2-9]{4}$/);
  assert.equal(res.amount, 130000);
  assert.equal(res.keyId, KEY_ID);
  assert.deepEqual({ ...res.prefill }, { name: 'Pema Lepcha', email: 'pema@example.com', contact: '+919876543210' });
  const [row] = w.rows();
  assert.equal(row['Status'], 'Awaiting payment');
  assert.equal(row['Total (INR)'], 1300);
  assert.equal(row['Quantity'], 2);
  assert.equal(row['Phone'], '+919876543210');
  assert.equal(row['Delivery PIN'], '737101');
  assert.equal(row['Delivery city'], 'Gangtok');
  assert.equal(row['Mailing same as delivery'], 'Yes');
  assert.equal(row['Mailing address 1'], '12 MG Marg');
  assert.equal(row['Note'], 'Gift for my mother');
  assert.equal(row['Razorpay order id'], res.orderId);
  assert.equal(w.mail.length, 0, 'no email before payment');
});

test('create: separate mailing address is stored', () => {
  const w = makeWorld();
  const res = w.post({
    ...validOrder(),
    mailingSame: false,
    mailing: { line1: 'Flat 4B, Park St', line2: '', city: 'Kolkata', state: 'West Bengal', pin: '700016' },
  });
  assert.equal(res.ok, true, res.error);
  const [row] = w.rows();
  assert.equal(row['Mailing same as delivery'], 'No');
  assert.equal(row['Mailing city'], 'Kolkata');
  assert.equal(row['Mailing PIN'], '700016');
});

test('create: rejects bad input with a readable message', () => {
  const w = makeWorld();
  const cases = [
    [{ sku: 'dzongu-north' }, /not available/],
    [{ size: '1kg' }, /jar size/],
    [{ quantity: 0 }, /between 1 and 10/],
    [{ quantity: 11 }, /between 1 and 10/],
    [{ quantity: 1.5 }, /between 1 and 10/],
    [{ name: '  ' }, /full name/],
    [{ email: 'nope' }, /valid email/],
    [{ phone: '12345' }, /mobile number/],
    [{ phone: '5876543210' }, /mobile number/],
    [{ shipping: { ...validOrder().shipping, pin: '012345' } }, /PIN/],
    [{ shipping: { ...validOrder().shipping, state: 'Narnia' } }, /state/],
    [{ shipping: { ...validOrder().shipping, line1: '' } }, /delivery address/],
    [{ mailingSame: false, mailing: null }, /mailing state/],
    [{ website: 'http://spam' }, /Could not place/],
  ];
  for (const [patch, msg] of cases) {
    const res = w.post({ ...validOrder(), ...patch });
    assert.equal(res.ok, false, JSON.stringify(patch));
    assert.match(res.error, msg, JSON.stringify(patch));
  }
  assert.equal(w.rows().length, 0, 'nothing logged for rejected orders');
});

test('create: spreadsheet formulas in customer text are neutralised', () => {
  const w = makeWorld();
  w.post({ ...validOrder(), name: '=HYPERLINK("http://evil","x")' });
  assert.ok(w.rawWrites.includes(`'=HYPERLINK("http://evil","x")`));
});

test('verify: forged signature is rejected, nothing marked paid', () => {
  const w = makeWorld();
  const c = w.post(validOrder());
  const paymentId = w.pay(c.orderId);
  const res = w.post({ action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: paymentId, razorpay_signature: 'f'.repeat(64) });
  assert.equal(res.ok, false);
  assert.equal(w.rows()[0]['Status'], 'Awaiting payment');
  assert.equal(w.mail.length, 0);
});

test('verify: marks paid, sets deliver-by, emails customer and owner exactly once', () => {
  const w = makeWorld();
  const c = w.post(validOrder());
  const paymentId = w.pay(c.orderId);
  const body = { action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: paymentId, razorpay_signature: w.sign(c.orderId, paymentId) };
  const res = w.post(body);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.ref, c.ref);
  assert.match(res.deliverBy, /^\w+day, \d+ \w+ \d{4}$/);

  const [row] = w.rows();
  assert.equal(row['Status'], 'Paid');
  assert.equal(row['Razorpay payment id'], paymentId);
  const days = (row['Deliver by'] - row['Paid at']) / 864e5;
  assert.equal(days, 14);
  assert.match(row['Customer emailed'], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  assert.equal(w.mail.length, 2);
  const [customer, owner] = w.mail;
  assert.equal(customer.to, 'pema@example.com');
  assert.match(customer.subject, new RegExp(c.ref));
  assert.match(customer.body, /delivered within 2 weeks/);
  assert.match(customer.body, /Gangtok/);
  assert.match(customer.htmlBody, /₹1,300/);
  assert.equal(customer.replyTo, 'owner@apicare.test');
  assert.equal(owner.to, 'owner@apicare.test');
  assert.match(owner.body, /\+919876543210/);
  assert.match(owner.body, /Gift for my mother/);

  // Browser retries verify: no duplicate emails
  assert.equal(w.post(body).ok, true);
  assert.equal(w.mail.length, 2);
});

test('verify: authorized payments are captured', () => {
  const w = makeWorld();
  const c = w.post(validOrder());
  const paymentId = w.pay(c.orderId, 'authorized');
  const res = w.post({ action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: paymentId, razorpay_signature: w.sign(c.orderId, paymentId) });
  assert.equal(res.ok, true, res.error);
  assert.equal(w.rzp.payments[paymentId].status, 'captured');
  assert.equal(w.rows()[0]['Status'], 'Paid');
});

test('verify: payment for a different amount is not accepted', () => {
  const w = makeWorld();
  const c = w.post(validOrder());
  const paymentId = w.pay(c.orderId);
  w.rzp.payments[paymentId].amount = 100;
  const res = w.post({ action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: paymentId, razorpay_signature: w.sign(c.orderId, paymentId) });
  assert.equal(res.ok, false);
  assert.equal(w.rows()[0]['Status'], 'Awaiting payment');
});

test('reconcile: catches paid orders whose browser closed, abandons stale ones', () => {
  const w = makeWorld();
  const paidLater = w.post(validOrder());
  w.pay(paidLater.orderId); // paid, but verify never arrived
  const stale = w.post({ ...validOrder(), email: 'stale@example.com' });
  const fresh = w.post({ ...validOrder(), email: 'fresh@example.com' });
  // Age the stale order past 48h
  const h = w.sheet.rows[0];
  w.sheet.rows[2][h.indexOf('Created at')] = new Date(Date.now() - 49 * 36e5);

  w.api.reconcilePending();
  const byOrder = Object.fromEntries(w.rows().map((r) => [r['Razorpay order id'], r['Status']]));
  assert.equal(byOrder[paidLater.orderId], 'Paid');
  assert.equal(byOrder[stale.orderId], 'Abandoned');
  assert.equal(byOrder[fresh.orderId], 'Awaiting payment');
  assert.equal(w.mail.filter((m) => m.to === 'pema@example.com').length, 1);

  w.api.reconcilePending(); // idempotent
  assert.equal(w.mail.length, 2);
});

test('keys with stray spaces still work; wrong keys give a clear error', () => {
  const w = makeWorld({ RAZORPAY_KEY_ID: ` ${KEY_ID} `, RAZORPAY_KEY_SECRET: `${SECRET}
` });
  assert.equal(w.post(validOrder()).ok, true);
  const bad = makeWorld({ RAZORPAY_KEY_SECRET: 'wrong' });
  assert.throws(() => bad.api.setup(), /rejected the API keys/);
});

test('setup: creates the sheet and exactly one reconcile trigger', () => {
  const w = makeWorld();
  w.api.setup();
  w.api.setup();
  assert.equal(w.triggers.length, 1);
  assert.equal(w.sheet.rows[0][0], 'Order ref');
  assert.equal(w.mail.at(-1).to, 'owner@apicare.test');
});

// ------------------------------------------- GA4 purchase sent by the server
test('ga4: switched off without GA4_API_SECRET', () => {
  const w = makeWorld({ RAZORPAY_KEY_ID: GA_KEY_ID });
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(c.ok, true, c.error);
  assert.equal(c.serverPurchase, false);
  payAndVerify(w, c);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 0);
  const [row] = w.rows();
  assert.equal(row['GA4 purchase sent'], '');
  assert.equal(row['GA client id'], '', 'ids are not kept while the switch is off');
  assert.equal(row['GA session id'], '');
});

test('ga4: verify queues; reconcile sends one purchase with the server amount and the browser ids', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(c.serverPurchase, true);
  assert.equal(w.rows()[0]['GA4 purchase sent'], 'WHEN PAID'); // the promise made to the browser is kept in the row
  assert.equal(w.rows()[0]['GA client id'], '1234567890.1765432100');
  assert.equal(w.rows()[0]['GA session id'], '1765432199');
  assert.ok(w.rawWrites.includes("'1234567890.1765432100"), 'the client id is stored as text, not as a number');
  assert.equal(payAndVerify(w, c).ok, true);
  assert.equal(w.ga.length, 0);                          // verify never calls Google
  assert.equal(w.rows()[0]['GA4 purchase sent'], 'QUEUED');
  w.api.reconcilePending();
  w.api.reconcilePending();                              // second run sends nothing
  assert.equal(w.ga.length, 1);
  const { url, body: sent } = w.ga[0];
  assert.equal(url, 'https://www.google-analytics.com/mp/collect?measurement_id=G-V6JJSE8GGH&api_secret=test_secret');
  assert.equal(sent.client_id, '1234567890.1765432100');
  assert.ok(Number.isInteger(sent.timestamp_micros));
  assert.equal(sent.timestamp_micros, w.rows()[0]['Paid at'].getTime() * 1000);
  assert.deepEqual(sent.consent, { ad_user_data: 'DENIED', ad_personalization: 'DENIED' });
  assert.equal(sent.events.length, 1);
  const ev = sent.events[0];
  assert.equal(ev.name, 'purchase');
  assert.equal(ev.params.transaction_id, c.ref);
  assert.equal(ev.params.value, 1300);
  assert.equal(ev.params.currency, 'INR');
  assert.equal(ev.params.session_id, '1765432199');
  assert.equal(ev.params.engagement_time_msec, 1);
  assert.deepEqual(ev.params.items, [{ item_id: 'kewzing-south', item_name: 'Kewzing, South Sikkim', item_variant: '250g', price: 650, quantity: 2 }]);
  const [row] = w.rows();
  assert.match(row['GA4 purchase sent'], STAMP);
  assert.equal(row['GA client id'], '');
  assert.equal(row['GA session id'], '');
});

test('ga4: a retried verify and many reconcile runs still send one purchase', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  const p = w.pay(c.orderId);
  const body = { action: 'verify', razorpay_order_id: c.orderId, razorpay_payment_id: p, razorpay_signature: w.sign(c.orderId, p) };
  assert.equal(w.post(body).ok, true);
  assert.equal(w.post(body).ok, true);
  w.api.reconcilePending();
  assert.equal(w.post(body).ok, true);                   // a late retry must not queue it again
  w.api.reconcilePending();
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  assert.equal(w.mail.length, 2);
});

test('ga4: orders whose browser closed are sent too', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  w.pay(c.orderId);                                      // paid, but verify never arrived
  w.api.reconcilePending();
  w.api.reconcilePending();
  assert.equal(w.rows()[0]['Status'], 'Paid');
  assert.equal(w.ga.length, 1);
  assert.equal(w.ga[0].body.events[0].params.transaction_id, c.ref);
  assert.equal(w.ga[0].body.client_id, '1234567890.1765432100');
});

test('ga4: no ids → random client id, no session id', () => {
  const w = gaWorld();
  const c = w.post(validOrder());
  assert.equal(c.ok, true, c.error);
  payAndVerify(w, c);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  const sent = w.ga[0].body;
  assert.match(sent.client_id, RANDOM_CLIENT_ID);
  assert.ok(!('session_id' in sent.events[0].params));
  assert.equal(sent.events[0].params.value, 1300);
});

test('ga4: rubbish ids from the browser are dropped', () => {
  const w = gaWorld();
  const rubbish = [
    { clientId: '<script>x</script>', sessionId: 'abc'.repeat(100) },
    'x',
    ['1234567890.1765432100'],
    { clientId: 1234567890.5, sessionId: { a: 1 } },
    null,
  ];
  for (const ga of rubbish) {
    const c = w.post({ ...validOrder(), ga });
    assert.equal(c.ok, true, JSON.stringify(ga));
    payAndVerify(w, c);
  }
  for (const row of w.rows()) {
    assert.equal(row['GA client id'], '');
    assert.equal(row['GA session id'], '');
  }
  w.api.reconcilePending();
  assert.equal(w.ga.length, rubbish.length);
  for (const { body } of w.ga) {
    assert.match(body.client_id, RANDOM_CLIENT_ID);
    assert.ok(!('session_id' in body.events[0].params));
  }
  // Each id is judged on its own: a good client id survives a bad session id.
  const w2 = gaWorld();
  w2.post({ ...validOrder(), ga: { clientId: GA_IDS.clientId, sessionId: '12 34' } });
  assert.equal(w2.rows()[0]['GA client id'], GA_IDS.clientId);
  assert.equal(w2.rows()[0]['GA session id'], '');
});

test('ga4: nothing personal is sent', () => {
  const w = gaWorld();
  const c = w.post({
    ...validOrder(),
    ga: GA_IDS,
    mailingSame: false,
    mailing: { line1: 'Flat 4B, Park St', line2: '', city: 'Kolkata', state: 'West Bengal', pin: '700016' },
  });
  payAndVerify(w, c);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  const wire = JSON.stringify(w.ga[0]).toLowerCase();
  for (const bit of ['pema', '98765', 'lepcha', 'gangtok', '737101', 'mg marg', 'gift for my mother', 'example.com', 'park st', 'kolkata', '700016']) {
    assert.ok(!wire.includes(bit), bit);
  }
  assert.deepEqual(Object.keys(w.ga[0].body).sort(), ['client_id', 'consent', 'events', 'timestamp_micros']);
  assert.deepEqual(Object.keys(w.ga[0].body.events[0].params).sort(),
    ['currency', 'engagement_time_msec', 'items', 'session_id', 'transaction_id', 'value']);
});

test('ga4: test orders are skipped', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), notes: 'This is a test', ga: GA_IDS });
  payAndVerify(w, c);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 0);
  assert.equal(w.rows()[0]['GA4 purchase sent'], 'SKIPPED: test');
  assert.equal(w.rows()[0]['GA client id'], '');
  assert.equal(w.rows()[0]['GA session id'], '');

  const real = gaWorld();                                // "test" inside another word is a real order
  payAndVerify(real, real.post({ ...validOrder(), notes: 'My latest order, the greatest honey' }));
  assert.equal(real.rows()[0]['GA4 purchase sent'], 'QUEUED');

  const t = makeWorld({ GA4_API_SECRET: 'test_secret' }); // Razorpay test key
  payAndVerify(t, t.post(validOrder()));
  t.api.reconcilePending();
  assert.equal(t.ga.length, 0);
  assert.equal(t.rows()[0]['GA4 purchase sent'], 'SKIPPED: test');
});

test('ga4: a failed send never puts the secret in the sheet or the log', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  payAndVerify(w, c);
  w.gaDown = (url) => `Address unavailable: ${url}`;
  w.api.reconcilePending();
  const cell = w.rows()[0]['GA4 purchase sent'];
  assert.match(cell, /^FAILED: Address unavailable/);
  assert.ok(cell.length <= 160, 'the reason is kept short');
  assert.ok(!JSON.stringify(w.sheet.rows).includes('test_secret'));
  assert.equal(w.rows()[0]['Status'], 'Paid');
});

test('ga4: failure text is made safe before it is written or logged', () => {
  const w = gaWorld();
  const safe = w.api.ga4Safe_;
  assert.equal(safe('boom test_secret here'), 'boom *** here');     // the secret alone, no web address
  assert.equal(
    safe('Address unavailable: https://www.google-analytics.com/mp/collect?measurement_id=G-1&api_secret=other'),
    'Address unavailable: https://www.google-analytics.com/mp/collect', // any query string goes
  );
  assert.equal(safe('x'.repeat(500)).length, 120);
  assert.equal(safe(undefined), '');
  w.propsDown = true;                                                // even when the secret cannot be read
  assert.equal(safe('lost https://h/p?api_secret=abc'), 'lost https://h/p');
});

test('ga4: who sends is decided when the order is created, not when it is paid', () => {
  // Switch OFF at create, ON before payment: the browser was told to send, so the server must not.
  const a = makeWorld({ RAZORPAY_KEY_ID: GA_KEY_ID });
  a.api.setup();
  const ca = a.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(ca.serverPurchase, false);
  a.props.GA4_API_SECRET = 'test_secret';
  assert.equal(payAndVerify(a, ca).ok, true);
  a.api.reconcilePending();
  a.api.reconcilePending();
  assert.equal(a.ga.length, 0);
  assert.equal(a.rows()[0]['GA4 purchase sent'], '');

  // Switch ON at create, OFF before payment: the browser stays silent, so the server still owes the sale.
  const b = gaWorld();
  const cb = b.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(cb.serverPurchase, true);
  delete b.props.GA4_API_SECRET;
  assert.equal(payAndVerify(b, cb).ok, true);
  assert.equal(b.rows()[0]['GA4 purchase sent'], 'QUEUED');
  b.api.reconcilePending();
  assert.equal(b.ga.length, 0, 'nothing is sent while the switch is off');
  assert.equal(b.rows()[0]['GA4 purchase sent'], 'QUEUED');
  assert.equal(b.rows()[0]['GA client id'], GA_IDS.clientId);
  b.props.GA4_API_SECRET = 'test_secret';                // switched back on within 72 hours
  b.api.reconcilePending();
  b.api.reconcilePending();
  assert.equal(b.ga.length, 1);
  assert.equal(b.ga[0].body.events[0].params.transaction_id, cb.ref);
  assert.equal(b.ga[0].body.client_id, GA_IDS.clientId);
});

test('ga4: a paid row whose QUEUED note was never written is still sent', () => {
  const w = gaWorld();
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  const skipped = w.post({ ...validOrder(), notes: 'test', ga: GA_IDS });
  payAndVerify(w, c);
  payAndVerify(w, skipped);
  const h = w.sheet.rows[0];
  const set = (r, k, v) => { w.sheet.rows[r][h.indexOf(k)] = v; };
  // As if the script stopped right after marking the rows Paid.
  set(1, 'GA4 purchase sent', 'WHEN PAID');
  set(2, 'GA4 purchase sent', 'WHEN PAID');
  set(2, 'GA client id', GA_IDS.clientId);

  w.api.reconcilePending();                              // just paid: settle_ may still be running, leave it
  assert.equal(w.ga.length, 0);
  assert.equal(w.rows()[0]['GA4 purchase sent'], 'WHEN PAID');

  set(1, 'Paid at', new Date(Date.now() - 11 * 60e3));
  set(2, 'Paid at', new Date(Date.now() - 11 * 60e3));
  w.api.reconcilePending();
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  assert.equal(w.ga[0].body.events[0].params.transaction_id, c.ref);
  assert.match(w.rows()[0]['GA4 purchase sent'], STAMP);
  assert.equal(w.rows()[1]['GA4 purchase sent'], 'SKIPPED: test');
  assert.equal(w.rows()[1]['GA client id'], '');

  // An unpaid row keeps waiting and is never sent.
  const unpaid = gaWorld();
  unpaid.post({ ...validOrder(), ga: GA_IDS });
  unpaid.api.reconcilePending();
  assert.equal(unpaid.ga.length, 0);
  assert.equal(unpaid.rows()[0]['GA4 purchase sent'], 'WHEN PAID');
});

test('ga4: with the switch off, old rows are still given up and their ids cleared', () => {
  const w = gaWorld();
  payAndVerify(w, w.post({ ...validOrder(), ga: GA_IDS }));
  const h = w.sheet.rows[0];
  w.sheet.rows[1][h.indexOf('Paid at')] = new Date(Date.now() - 73 * 36e5);
  delete w.props.GA4_API_SECRET;
  w.api.reconcilePending();
  const [row] = w.rows();
  assert.equal(row['GA4 purchase sent'], 'GAVE UP: QUEUED');
  assert.equal(row['GA client id'], '');
  assert.equal(row['GA session id'], '');
  assert.equal(w.ga.length, 0);
});

test('ga4: an old sheet header still takes orders; setup adds the columns once', () => {
  const w = gaWorld();
  w.sheet.inserted = true;
  w.sheet.rows[0] = [...OLD_COLUMNS];
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(c.ok, true, c.error);
  assert.equal(c.serverPurchase, false, 'no column to queue in yet, so the browser keeps sending purchase');
  assert.equal(payAndVerify(w, c).ok, true);
  assert.equal(w.rows()[0]['Status'], 'Paid');
  assert.equal(w.mail.length, 2);
  w.api.reconcilePending();                              // no column yet: nothing queued, nothing sent
  assert.equal(w.ga.length, 0);
  assert.deepEqual(w.sheet.rows[0], OLD_COLUMNS);

  w.api.setup();
  w.api.setup();
  assert.deepEqual(w.sheet.rows[0], [...OLD_COLUMNS, ...GA_COLUMNS]);
  w.api.reconcilePending();                              // the old Paid row is history: never sent
  assert.equal(w.ga.length, 0);

  const c2 = w.post({ ...validOrder(), ga: GA_IDS });    // new orders use the new columns
  assert.equal(c2.serverPurchase, true);
  payAndVerify(w, c2);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  assert.equal(w.ga[0].body.events[0].params.transaction_id, c2.ref);
});

test('ga4: a new sheet gets the three columns', () => {
  const w = makeWorld();
  w.api.setup();
  assert.deepEqual(w.sheet.rows[0], [...OLD_COLUMNS, ...GA_COLUMNS]);
});

test('ga4: Google being down never breaks the order, and the row is retried', () => {
  const w = gaWorld();
  w.gaDown = true;
  const c = w.post({ ...validOrder(), ga: GA_IDS });
  assert.equal(payAndVerify(w, c).ok, true);
  assert.equal(w.rows()[0]['Status'], 'Paid');
  assert.equal(w.mail.length, 2);
  w.api.reconcilePending();
  w.api.reconcilePending();
  let [row] = w.rows();
  assert.equal(row['GA4 purchase sent'], 'FAILED: timeout');
  assert.equal(row['GA client id'], GA_IDS.clientId, 'ids are kept for the retry');
  assert.equal(row['GA session id'], GA_IDS.sessionId);
  assert.equal(w.ga.length, 0);

  w.gaDown = false;
  w.api.reconcilePending();
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  assert.equal(w.ga[0].body.client_id, GA_IDS.clientId);
  assert.equal(w.ga[0].body.events[0].params.session_id, GA_IDS.sessionId);
  [row] = w.rows();
  assert.match(row['GA4 purchase sent'], STAMP);
  assert.equal(row['GA client id'], '');
  assert.equal(row['GA session id'], '');
  assert.equal(w.mail.length, 2);
});

test('ga4: rows older than 72 hours are given up, not sent', () => {
  const w = gaWorld();
  for (let i = 0; i < 3; i++) payAndVerify(w, w.post({ ...validOrder(), ga: GA_IDS }));
  const h = w.sheet.rows[0];
  const set = (r, k, v) => { w.sheet.rows[r][h.indexOf(k)] = v; };
  set(1, 'GA4 purchase sent', 'FAILED: timeout');
  set(1, 'Paid at', new Date(Date.now() - 73 * 36e5));
  set(2, 'Paid at', new Date(Date.now() - 73 * 36e5));
  const stillInTime = new Date(Date.now() - 71 * 36e5);
  set(3, 'GA4 purchase sent', 'FAILED: HTTP 500');
  set(3, 'Paid at', stillInTime);

  w.api.reconcilePending();
  w.api.reconcilePending();
  const rows = w.rows();
  assert.equal(rows[0]['GA4 purchase sent'], 'GAVE UP: FAILED: timeout');
  assert.equal(rows[1]['GA4 purchase sent'], 'GAVE UP: QUEUED');
  for (const row of rows) {
    assert.equal(row['GA client id'], '');
    assert.equal(row['GA session id'], '');
  }
  assert.equal(w.ga.length, 1, 'only the row still inside 72 hours is sent');
  assert.equal(w.ga[0].body.timestamp_micros, stillInTime.getTime() * 1000);
  assert.match(rows[2]['GA4 purchase sent'], STAMP);
});

test('ga4: first deploy never sends history', () => {
  const w = makeWorld({ RAZORPAY_KEY_ID: GA_KEY_ID });
  for (let i = 0; i < 3; i++) payAndVerify(w, w.post({ ...validOrder(), ga: GA_IDS }));
  w.props.GA4_API_SECRET = 'test_secret';                // the owner switches it on
  w.api.setup();
  w.api.reconcilePending();
  w.api.reconcilePending();
  assert.equal(w.ga.length, 0);
  assert.deepEqual(w.rows().map((r) => r['GA4 purchase sent']), ['', '', '']);
});

test('ga4: abandoned orders lose their ids', () => {
  const w = gaWorld();
  w.post({ ...validOrder(), ga: GA_IDS });
  const h = w.sheet.rows[0];
  assert.equal(w.rows()[0]['GA client id'], GA_IDS.clientId);
  w.sheet.rows[1][h.indexOf('Created at')] = new Date(Date.now() - 49 * 36e5);
  w.api.reconcilePending();
  const [row] = w.rows();
  assert.equal(row['Status'], 'Abandoned');
  assert.equal(row['GA client id'], '');
  assert.equal(row['GA session id'], '');
  // The note stays: if this order is paid late after all, the server still sends it (with no ids).
  assert.equal(row['GA4 purchase sent'], 'WHEN PAID');
  assert.equal(w.ga.length, 0);

  const paymentId = w.pay(w.rows()[0]['Razorpay order id']);
  const late = w.post({ action: 'verify', razorpay_order_id: row['Razorpay order id'], razorpay_payment_id: paymentId, razorpay_signature: w.sign(row['Razorpay order id'], paymentId) });
  assert.equal(late.ok, true, late.error);
  w.api.reconcilePending();
  assert.equal(w.ga.length, 1);
  assert.match(w.ga[0].body.client_id, RANDOM_CLIENT_ID);
});

test('ga4Validate sends a fixed sample to the debug endpoint and never touches the sheet', () => {
  const w = gaWorld();
  payAndVerify(w, w.post({ ...validOrder(), ga: GA_IDS }));
  const before = JSON.stringify(w.sheet.rows);
  w.api.ga4Validate();
  assert.equal(w.ga.length, 1);
  const { url, body } = w.ga[0];
  assert.ok(url.startsWith('https://www.google-analytics.com/debug/mp/collect?'));
  assert.equal(body.client_id, '1111111111.1700000000');
  const ev = body.events[0];
  assert.equal(ev.name, 'purchase');
  assert.equal(ev.params.transaction_id, 'VALIDATE-ONLY');
  assert.equal(ev.params.session_id, '1700000000');
  assert.equal(ev.params.items.length, 1);
  assert.ok(Math.abs(body.timestamp_micros / 1000 - Date.now()) < 60000, 'uses the current time');
  assert.equal(JSON.stringify(w.sheet.rows), before);
  const log = w.logs.join('\n');
  assert.match(log, /validationMessages/);
  assert.match(log, /https:\/\/www\.google-analytics\.com\/debug\/mp\/collect(?!\?)/);
  assert.ok(!log.includes('test_secret'), 'the log never shows the secret');

  // Rollout runs it before the secret exists: it must still check the format.
  const early = makeWorld();
  early.api.ga4Validate();
  assert.equal(early.ga.length, 1);
  assert.ok(!early.sheet.inserted, 'no sheet is created or read');
  assert.match(early.logs.join('\n'), /GA4_API_SECRET is not set/);

  const down = gaWorld();                                // a failure is logged, not thrown
  down.gaDown = (u) => `Address unavailable: ${u}`;
  down.api.ga4Validate();
  assert.ok(!down.logs.join('\n').includes('test_secret'));
});

test('config: GA4 measurement id matches the website', () => {
  assert.equal(makeWorld().api.CONFIG.GA4_MEASUREMENT_ID, analytics.ga4Id);
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`  ✓ ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${t.name}\n    ${err.message.split('\n').join('\n    ')}`);
  }
}
console.log(failed ? `\n${failed} failed` : `\nAll ${tests.length} passed`);
process.exit(failed ? 1 : 0);
