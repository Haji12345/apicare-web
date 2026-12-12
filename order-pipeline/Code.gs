/**
 * ============================================================================
 * ApiCare — Order pipeline (Google Apps Script, bound to the Orders sheet)
 * ============================================================================
 *
 *   apicare.co.in/checkout ── POST create ──▶ this script ──▶ Razorpay order
 *                                                 └──▶ Sheet row "Awaiting payment"
 *   Razorpay Checkout (UPI / card / netbanking) — customer pays
 *   apicare.co.in/checkout ── POST verify ──▶ this script
 *                                                 ├─ checks Razorpay's signature
 *                                                 ├─ re-reads the payment from Razorpay
 *                                                 ├─ Sheet row → "Paid"
 *                                                 └─ emails the customer + ApiCare
 *
 *   Every 10 minutes reconcilePending() catches payments whose browser closed
 *   before "verify" ran, and marks unpaid rows older than 48h "Abandoned".
 *   The same run tells Google Analytics about each newly paid order (a
 *   "purchase" event, sent from here so a blocked browser cannot lose it).
 *
 * Secrets live in Project Settings → Script Properties, never in this file:
 *   RAZORPAY_KEY_ID       rzp_test_… while testing, rzp_live_… when live
 *   RAZORPAY_KEY_SECRET   Razorpay Dashboard → Account & Settings → API Keys
 *   NOTIFY_EMAIL          where new-order alerts go, e.g. hello@apicare.co.in
 *   GA4_API_SECRET        optional. Set it and this script sends "purchase" to
 *                         Google Analytics; delete it and the browser does again.
 *
 * Setup: order-pipeline/README.md. Tests: node order-pipeline/test.mjs
 * ============================================================================
 */

const CONFIG = {
  SHEET_NAME: 'Orders',
  CURRENCY: 'INR',
  SHIPPING_INR: 0, // must match shop.shippingINR in src/data/site.js
  DELIVERY_DAYS: 14, // must match shop.deliveryDays in src/data/site.js
  MAX_QTY: 10,
  ABANDON_AFTER_HOURS: 48,
  TIMEZONE: 'Asia/Kolkata',
  BRAND: 'ApiCare',
  SITE_URL: 'https://www.apicare.co.in',
  WHATSAPP: '+91 79080 90298',
  GA4_MEASUREMENT_ID: 'G-V6JJSE8GGH', // must match analytics.ga4Id in src/data/site.js
  GA4_MAX_AGE_HOURS: 72, // Google Analytics accepts a sale up to 72 hours after it happened
};

// Prices are set here, never taken from the browser. Must match the
// available products in src/data/honey.js (test.mjs checks this).
const CATALOGUE = {
  'zitlang-pakyong': { name: 'Zitlang, East Sikkim', sizes: { '250g': 650, '500g': 1200 } },
  'kewzing-south': { name: 'Kewzing, South Sikkim', sizes: { '250g': 650, '500g': 1200 } },
};

// Must match src/data/india.js (test.mjs checks this).
const STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar',
  'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa',
  'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka',
  'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu',
  'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

// Sheet columns, in order. Rows are read and written by header name, so you
// can add your own columns (e.g. courier, tracking no.) to the right freely.
const COLUMNS = [
  'Order ref', 'Created at', 'Status', 'Product', 'Size', 'Unit price (INR)', 'Quantity',
  'Shipping (INR)', 'Total (INR)', 'Name', 'Email', 'Phone',
  'Delivery address 1', 'Delivery address 2', 'Delivery city', 'Delivery state', 'Delivery PIN',
  'Mailing same as delivery', 'Mailing address 1', 'Mailing address 2', 'Mailing city',
  'Mailing state', 'Mailing PIN', 'Note', 'Razorpay order id', 'Razorpay payment id',
  'Paid at', 'Deliver by', 'Customer emailed', 'Dispatched',
  'GA client id', 'GA session id', 'GA4 purchase sent',
];

const STATUS = { PENDING: 'Awaiting payment', PAID: 'Paid', ABANDONED: 'Abandoned' };

// The three Google Analytics columns. "GA4 purchase sent" holds: blank (the
// browser sends this sale, or it is from before the switch), WHEN PAID (not
// paid yet; the browser was told this script sends it), QUEUED, a time (sent),
// "FAILED: why" (tried again every 10 minutes), "GAVE UP: why" (still failing
// after 72 hours) or "SKIPPED: test".
// The two ids come from the buyer's browser and are blanked once used.
const GA = {
  CLIENT: 'GA client id',
  SESSION: 'GA session id',
  SENT: 'GA4 purchase sent',
  WHEN_PAID: 'WHEN PAID',
  QUEUED: 'QUEUED',
  SKIPPED: 'SKIPPED: test',
  FAILED: 'FAILED',
  GAVE_UP: 'GAVE UP',
  CLIENT_ID: /^\d{1,20}\.\d{1,20}$/,
  SESSION_ID: /^\d{1,20}$/,
};

/** An error whose message is safe to show the customer. */
class UserError extends Error {}

// ============================================================================
// Web app entry points
// ============================================================================

function doGet() {
  return json_({ ok: true, service: 'apicare-orders' });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'create') return json_(createOrder_(body));
    if (body.action === 'verify') return json_(verifyPayment_(body));
    throw new UserError('Unknown request.');
  } catch (err) {
    if (err instanceof UserError) return json_({ ok: false, error: err.message });
    console.error(err && err.stack ? err.stack : err);
    return json_({
      ok: false,
      error: `Something went wrong on our side. Please try again, or WhatsApp us on ${CONFIG.WHATSAPP}.`,
    });
  }
}

// ============================================================================
// create — validate, price, open a Razorpay order, log the row
// ============================================================================

function createOrder_(input) {
  if (str_(input.website)) throw new UserError('Could not place this order.'); // honeypot
  const o = validateOrder_(input);
  const ref = newRef_();
  // Who tells Google Analytics about this sale is decided here, once, and
  // written in the row ("WHEN PAID"), because the browser acts on this answer.
  // The server owns "purchase" only when it is switched on and the sheet has
  // the column to note it in. The ids are kept only in that case.
  let serverPurchase = false;
  try {
    serverPurchase = ga4On_() && header_(sheet_()).indexOf(GA.SENT) !== -1;
  } catch (err) {
    console.error(`ga4 create: ${ga4Safe_(err && err.message)}`); // the browser sends it, as before
  }
  const ga = serverPurchase ? gaIds_(input) : { clientId: '', sessionId: '' };

  const rzpOrder = razorpay_('post', '/orders', {
    amount: o.total * 100, // paise
    currency: CONFIG.CURRENCY,
    receipt: ref,
    notes: { ref: ref, product: o.productName, size: o.size, quantity: String(o.quantity) },
  });

  const d = o.shipping;
  const m = o.mailing;
  appendRow_({
    'Order ref': ref,
    'Created at': new Date(),
    'Status': STATUS.PENDING,
    'Product': o.productName,
    'Size': o.size,
    'Unit price (INR)': o.unitPrice,
    'Quantity': o.quantity,
    'Shipping (INR)': o.shippingFee,
    'Total (INR)': o.total,
    'Name': o.name,
    'Email': o.email,
    'Phone': o.phone,
    'Delivery address 1': d.line1,
    'Delivery address 2': d.line2,
    'Delivery city': d.city,
    'Delivery state': d.state,
    'Delivery PIN': d.pin,
    'Mailing same as delivery': o.mailingSame ? 'Yes' : 'No',
    'Mailing address 1': m.line1,
    'Mailing address 2': m.line2,
    'Mailing city': m.city,
    'Mailing state': m.state,
    'Mailing PIN': m.pin,
    'Note': o.notes,
    'Razorpay order id': rzpOrder.id,
    'GA client id': ga.clientId,
    'GA session id': ga.sessionId,
    'GA4 purchase sent': serverPurchase ? GA.WHEN_PAID : '',
  });

  return {
    ok: true,
    ref: ref,
    orderId: rzpOrder.id,
    amount: rzpOrder.amount,
    currency: rzpOrder.currency,
    keyId: prop_('RAZORPAY_KEY_ID'),
    description: `${o.productName} · ${o.size} × ${o.quantity}`,
    prefill: { name: o.name, email: o.email, contact: o.phone },
    serverPurchase: serverPurchase, // true → the browser must not send "purchase" itself
  };
}

function validateOrder_(i) {
  const sku = str_(i.sku);
  const product = CATALOGUE[sku];
  if (!product) throw new UserError('That honey is not available to order.');
  const size = str_(i.size);
  const unitPrice = product.sizes[size];
  if (!unitPrice) throw new UserError('Please choose a jar size.');
  const quantity = Number(i.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > CONFIG.MAX_QTY) {
    throw new UserError(`Quantity must be between 1 and ${CONFIG.MAX_QTY}.`);
  }

  const name = required_(i.name, 'your full name', 100);
  const email = required_(i.email, 'your email', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError('Please enter a valid email address.');
  const phone = phone_(i.phone);
  const shipping = address_(i.shipping, 'delivery');
  const mailingSame = i.mailingSame !== false;
  const mailing = mailingSame ? shipping : address_(i.mailing, 'mailing');

  return {
    sku: sku,
    productName: product.name,
    size: size,
    unitPrice: unitPrice,
    quantity: quantity,
    shippingFee: CONFIG.SHIPPING_INR,
    total: unitPrice * quantity + CONFIG.SHIPPING_INR,
    name: name,
    email: email,
    phone: phone,
    shipping: shipping,
    mailingSame: mailingSame,
    mailing: mailing,
    notes: str_(i.notes).slice(0, 500),
  };
}

function address_(a, label) {
  a = a || {};
  const state = str_(a.state);
  if (STATES.indexOf(state) === -1) throw new UserError(`Please choose the ${label} state.`);
  const pin = str_(a.pin).replace(/\s/g, '');
  const result = {
    line1: required_(a.line1, `your ${label} address`, 200),
    line2: str_(a.line2).slice(0, 200),
    city: required_(a.city, `the ${label} city or town`, 100),
    state: state,
    pin: pin,
  };
  if (!/^[1-9]\d{5}$/.test(pin)) throw new UserError(`Please enter a valid 6-digit ${label} PIN code.`);
  return result;
}

function phone_(raw) {
  let d = str_(raw).replace(/\D/g, '');
  if (d.length === 12 && d.indexOf('91') === 0) d = d.slice(2);
  if (d.length === 11 && d.charAt(0) === '0') d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) throw new UserError('Please enter a valid 10-digit Indian mobile number.');
  return '+91' + d;
}

function newRef_() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  let tail = '';
  for (let i = 0; i < 4; i++) tail += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  return `APC-${Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyMMdd')}-${tail}`;
}

// ============================================================================
// verify — Razorpay's success callback, relayed by the browser
// ============================================================================

function verifyPayment_(i) {
  const orderId = str_(i.razorpay_order_id);
  const paymentId = str_(i.razorpay_payment_id);
  const signature = str_(i.razorpay_signature);
  if (!orderId || !paymentId || !signature) throw new UserError('Missing payment details.');

  const expected = hmacHex_(`${orderId}|${paymentId}`, prop_('RAZORPAY_KEY_SECRET'));
  if (!safeEqual_(expected, signature)) {
    throw new UserError('We could not verify this payment. If money left your account, WhatsApp us and we will sort it out.');
  }

  const row = settle_(orderId, paymentId);
  return { ok: true, ref: row['Order ref'], deliverBy: formatDate_(row['Deliver by']) };
}

/**
 * Confirms a payment with Razorpay and marks its row Paid (once).
 * Safe to call repeatedly and from both verify and the reconcile trigger.
 */
function settle_(orderId, paymentId) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sh = sheet_();
    const found = findRow_(sh, 'Razorpay order id', orderId);
    if (!found) throw new Error(`No sheet row for Razorpay order ${orderId}`);
    if (found.record['Status'] === STATUS.PAID) return found.record;

    let payment = razorpay_('get', `/payments/${encodeURIComponent(paymentId)}`);
    const expectedPaise = Math.round(Number(found.record['Total (INR)']) * 100);
    if (payment.order_id !== orderId || Number(payment.amount) !== expectedPaise) {
      throw new Error(`Payment ${paymentId} does not match order ${orderId}`);
    }
    if (payment.status === 'authorized') {
      payment = razorpay_('post', `/payments/${encodeURIComponent(paymentId)}/capture`, {
        amount: payment.amount,
        currency: payment.currency,
      });
    }
    if (payment.status !== 'captured') {
      throw new UserError('Your payment has not completed yet. If money left your account, it will be confirmed within 15 minutes.');
    }

    const paidAt = new Date();
    const deliverBy = new Date(paidAt.getTime() + CONFIG.DELIVERY_DAYS * 864e5);
    const update = {
      'Status': STATUS.PAID,
      'Razorpay payment id': paymentId,
      'Paid at': paidAt,
      'Deliver by': deliverBy,
    };
    setCells_(sh, found, update);
    SpreadsheetApp.flush();
    const record = Object.assign({}, found.record, update);

    let emailed;
    try {
      sendCustomerEmail_(record);
      emailed = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm');
    } catch (err) {
      console.error(err);
      emailed = `FAILED: ${err.message}`;
    }
    setCells_(sh, found, { 'Customer emailed': emailed });

    try {
      sendOwnerEmail_(record, sh.getParent().getUrl());
    } catch (err) {
      console.error(err);
    }

    // Last, and never allowed to fail the order: note that Google Analytics
    // still has to hear about this sale. reconcilePending() does the sending.
    try {
      queueGa4_(sh, found, record);
    } catch (err) {
      console.error(`ga4 queue ${record['Order ref']}: ${ga4Safe_(err && err.message)}`);
    }
    return record;
  } finally {
    lock.releaseLock();
  }
}

// ============================================================================
// reconcilePending — time-driven trigger, every 10 minutes (see setup())
// ============================================================================

function reconcilePending() {
  const sh = sheet_();
  const data = sh.getDataRange().getValues();
  const header = data[0];
  const now = Date.now();

  for (let r = 1; r < data.length; r++) {
    const rec = toRecord_(header, data[r]);
    if (rec['Status'] !== STATUS.PENDING || !rec['Razorpay order id']) continue;
    try {
      const orderId = rec['Razorpay order id'];
      const payments = razorpay_('get', `/orders/${encodeURIComponent(orderId)}/payments`).items || [];
      const paid =
        payments.find((p) => p.status === 'captured') || payments.find((p) => p.status === 'authorized');
      if (paid) {
        settle_(orderId, paid.id);
      } else if (now - new Date(rec['Created at']).getTime() > CONFIG.ABANDON_AFTER_HOURS * 36e5) {
        // An order that was never paid has no use for the buyer's Google Analytics ids.
        // Its "WHEN PAID" note stays: if it is paid late after all, the sale is still sent.
        const hasIds = rec[GA.CLIENT] || rec[GA.SESSION];
        setCells_(sh, { rowNumber: r + 1, header: header },
          Object.assign({ 'Status': STATUS.ABANDONED }, hasIds ? blankGaIds_(header) : {}));
      }
    } catch (err) {
      console.error(`reconcile ${rec['Order ref']}: ${err.message}`);
    }
  }

  // Read the sheet again (rows may just have turned Paid) and tell Google
  // Analytics about every queued sale.
  try {
    sendQueuedGa4_(sh, sh.getDataRange().getValues());
  } catch (err) {
    console.error(`ga4: ${ga4Safe_(err && err.message)}`);
  }
}

// ============================================================================
// Google Analytics — "purchase" sent from here (GA4 Measurement Protocol)
// ============================================================================
// Why: the browser's own "purchase" is lost when the buyer blocks Google or
// closes the tab. Switch: the GA4_API_SECRET Script Property. Nothing personal
// is ever sent: only order ref, amount, honey, jar size and quantity.

function ga4Secret_() {
  return (PropertiesService.getScriptProperties().getProperty('GA4_API_SECRET') || '').trim();
}

function ga4On_() {
  return ga4Secret_() !== '';
}

/** The browser's Google Analytics ids, or '' for anything that is not plain digits. */
function gaIds_(input) {
  const ga = input && input.ga;
  const ok = ga !== null && typeof ga === 'object' && !Array.isArray(ga);
  const pick = (v, pattern) => (typeof v === 'string' && pattern.test(v) ? v : '');
  return {
    clientId: ok ? pick(ga.clientId, GA.CLIENT_ID) : '',
    sessionId: ok ? pick(ga.sessionId, GA.SESSION_ID) : '',
  };
}

/** Blank values for whichever of the two id columns this sheet has. */
function blankGaIds_(header) {
  const blank = {};
  [GA.CLIENT, GA.SESSION].forEach((k) => {
    if (header.indexOf(k) !== -1) blank[k] = '';
  });
  return blank;
}

/** Test orders are never sent: the Note has the word "test", or Razorpay is in test mode. */
function ga4IsTest_(record) {
  const keyId = (PropertiesService.getScriptProperties().getProperty('RAZORPAY_KEY_ID') || '').trim();
  return /\btest\b/i.test(String(record['Note'] || '')) || keyId.indexOf('rzp_test_') === 0;
}

/**
 * Called once, when a row turns Paid. Only marks the row; sends nothing.
 * It goes by what create promised the browser ("WHEN PAID" in the row), not
 * by the switch as it is now: flipping the switch between order and payment
 * must not make a sale count twice or not at all.
 */
function queueGa4_(sh, found, record) {
  if (found.header.indexOf(GA.SENT) === -1) return; // old sheet: run setup() once
  if (String(record[GA.SENT] || '') !== GA.WHEN_PAID) return; // the browser sends this one
  const update = {};
  if (ga4IsTest_(record)) {
    update[GA.SENT] = GA.SKIPPED;
    Object.assign(update, blankGaIds_(found.header));
  } else {
    update[GA.SENT] = GA.QUEUED;
  }
  setCells_(sh, found, update);
}

function ga4Payload_(record) {
  const stored = gaIds_({ ga: { clientId: String(record[GA.CLIENT] || ''), sessionId: String(record[GA.SESSION] || '') } });
  const paidAt = new Date(record['Paid at']).getTime();
  const product = String(record['Product']);
  const sku = Object.keys(CATALOGUE).filter((k) => CATALOGUE[k].name === product)[0] || product;
  const params = {
    transaction_id: String(record['Order ref']),
    value: Number(record['Total (INR)']),
    currency: CONFIG.CURRENCY,
    engagement_time_msec: 1,
    items: [{
      item_id: sku,
      item_name: product,
      item_variant: String(record['Size']),
      price: Number(record['Unit price (INR)']),
      quantity: Number(record['Quantity']),
    }],
  };
  // A session id only means something next to the client id it came with.
  if (stored.clientId && stored.sessionId) params.session_id = stored.sessionId;
  return {
    // No id from the browser → a fresh random one: the sale is counted, and
    // linked to no visit.
    client_id: stored.clientId || randomClientId_(),
    timestamp_micros: (isFinite(paidAt) ? paidAt : Date.now()) * 1000,
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' },
    events: [{ name: 'purchase', params: params }],
  };
}

/** Same shape as a real one: <6 to 10 random digits>.<unix seconds>. */
function randomClientId_() {
  return `${100000 + Math.floor(Math.random() * 2147383647)}.${Math.floor(Date.now() / 1000)}`;
}

function ga4Url_(path, secret) {
  return `https://www.google-analytics.com${path}?measurement_id=${encodeURIComponent(CONFIG.GA4_MEASUREMENT_ID)}` +
    `&api_secret=${encodeURIComponent(secret)}`;
}

/** Removes the API secret from any text. Never throws: it runs inside error handlers. */
function ga4Scrub_(text) {
  const s = String(text == null ? '' : text);
  let secret = '';
  try {
    secret = ga4Secret_();
  } catch (_) {
    return s.replace(/\?\S*/g, ''); // cannot read the secret: drop every query string instead
  }
  return secret ? s.split(secret).join('***').split(encodeURIComponent(secret)).join('***') : s;
}

/** Text that is safe for the sheet and the log: no API secret, no query string, short. */
function ga4Safe_(text) {
  return ga4Scrub_(text).replace(/\?\S*/g, '').slice(0, 120);
}

/**
 * Run by hand from the editor (choose ga4Validate → Run), then read the log.
 * Sends one made-up purchase to Google's checking address, which says whether
 * the format is right and records nothing. It does not read or write the
 * sheet. Google does not check the API secret here, so this works before the
 * secret exists. Expected log: {"validationMessages": []}
 */
function ga4Validate() {
  const sku = Object.keys(CATALOGUE)[0];
  const size = Object.keys(CATALOGUE[sku].sizes)[0];
  const price = CATALOGUE[sku].sizes[size];
  const record = {
    'Order ref': 'VALIDATE-ONLY',
    'Paid at': new Date(),
    'Product': CATALOGUE[sku].name,
    'Size': size,
    'Unit price (INR)': price,
    'Quantity': 1,
    'Total (INR)': price,
  };
  record[GA.CLIENT] = '1111111111.1700000000';
  record[GA.SESSION] = '1700000000';

  const path = '/debug/mp/collect';
  if (!ga4On_()) console.log('GA4_API_SECRET is not set yet. That is fine here: this only checks the format.');
  try {
    const res = UrlFetchApp.fetch(ga4Url_(path, ga4Secret_() || 'not-set'), {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(ga4Payload_(record)),
      muteHttpExceptions: true,
    });
    console.log(`https://www.google-analytics.com${path} answered HTTP ${res.getResponseCode()}:`);
    console.log(ga4Scrub_(res.getContentText()).slice(0, 2000));
  } catch (err) {
    console.log(`Could not reach https://www.google-analytics.com${path}: ${ga4Safe_(err && err.message)}`);
  }
}

/** Sends one event. Returns the value for the "GA4 purchase sent" cell. Never throws. */
function sendGa4_(payload) {
  try {
    const res = UrlFetchApp.fetch(ga4Url_('/mp/collect', ga4Secret_()), {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm');
    return `${GA.FAILED}: HTTP ${code}`;
  } catch (err) {
    return `${GA.FAILED}: ${ga4Safe_(err && err.message)}`;
  }
}

/**
 * Sends every queued row. `data` is the whole sheet, header first.
 * With the switch off nothing is sent, but rows past 72 hours are still given
 * up and their ids blanked, so ids never stay in the sheet for good.
 */
function sendQueuedGa4_(sh, data) {
  const header = data[0] || [];
  const c = header.indexOf(GA.SENT);
  if (c === -1) return;

  const on = ga4On_();
  const now = Date.now();
  for (let r = 1; r < data.length; r++) {
    // Only rows this script owns: waiting, queued, or failed last time. Old
    // Paid rows have a blank cell and are never sent.
    let state = String(data[r][c] || '');
    if (state !== GA.WHEN_PAID && state !== GA.QUEUED && state.indexOf(GA.FAILED) !== 0) continue;
    const rec = toRecord_(header, data[r]);
    try {
      const paidAt = new Date(rec['Paid at']).getTime();
      if (state === GA.WHEN_PAID) {
        // Normally settle_() turns WHEN PAID into QUEUED. If it stopped just
        // after marking the row Paid, pick the row up here. Wait 10 minutes
        // first, so a settle_() that is still running is never overtaken.
        if (rec['Status'] !== STATUS.PAID || !isFinite(paidAt) || now - paidAt < 10 * 60e3) continue;
        state = ga4IsTest_(rec) ? GA.SKIPPED : GA.QUEUED;
      }

      const update = {};
      if (state === GA.SKIPPED) {
        update[GA.SENT] = GA.SKIPPED;
      } else if (isFinite(paidAt) && now - paidAt > CONFIG.GA4_MAX_AGE_HOURS * 36e5) {
        update[GA.SENT] = `${GA.GAVE_UP}: ${state}`.slice(0, 160); // too old for Google to accept
      } else if (!on) {
        continue; // switched off: keep the row for when the switch comes back
      } else {
        update[GA.SENT] = sendGa4_(ga4Payload_(rec));
      }
      // Keep the ids only while another try is coming.
      if (update[GA.SENT].indexOf(GA.FAILED) !== 0) Object.assign(update, blankGaIds_(header));
      setCells_(sh, { rowNumber: r + 1, header: header }, update);
    } catch (err) {
      console.error(`ga4 ${rec['Order ref']}: ${ga4Safe_(err && err.message)}`);
    }
  }
}

// ============================================================================
// setup — run once from the editor after setting Script Properties
// ============================================================================

function setup() {
  prop_('RAZORPAY_KEY_ID');
  prop_('RAZORPAY_KEY_SECRET');
  razorpay_('get', '/orders?count=1'); // fails loudly if the keys are wrong
  ensureColumns_(sheet_());

  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'reconcilePending')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('reconcilePending').timeBased().everyMinutes(10).create();

  const notify = PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL');
  if (notify) {
    MailApp.sendEmail(notify, `${CONFIG.BRAND} order pipeline connected`,
      'Razorpay keys work, the Orders sheet is ready, and the 10-minute reconcile trigger is installed.');
  }
  console.log('Setup complete. Now deploy as a Web App (see README).');
}

// ============================================================================
// Emails
// ============================================================================

function sendCustomerEmail_(r) {
  const first = String(r['Name']).split(/\s+/)[0];
  const deliverBy = formatDate_(r['Deliver by']);
  const address = deliveryAddress_(r);
  const total = rupees_(r['Total (INR)']);
  const shipping = Number(r['Shipping (INR)']) ? rupees_(r['Shipping (INR)']) : 'Included';

  const text = [
    `Hi ${first},`,
    '',
    `Thank you. Your order ${r['Order ref']} is placed and paid, and will be delivered within ${deliveryWindow_()} (by ${deliverBy}).`,
    '',
    `${r['Product']} · ${r['Size']} × ${r['Quantity']}`,
    `Shipping: ${shipping}`,
    `Total paid: ${total}`,
    '',
    'Delivering to:',
    `${r['Name']}`,
    address,
    `${r['Phone']}`,
    '',
    `Questions? Reply to this email or WhatsApp us on ${CONFIG.WHATSAPP}.`,
    '',
    `— ${CONFIG.BRAND}, Sikkim`,
    CONFIG.SITE_URL,
  ].join('\n');

  const e = escape_;
  const html = `
<div style="font-family:Georgia,serif;color:#1A1916;max-width:560px;line-height:1.6">
  <p style="font-size:12px;letter-spacing:.15em;text-transform:uppercase;color:#B8541A;margin:0 0 16px">Order placed</p>
  <h1 style="font-weight:400;font-size:26px;margin:0 0 16px">Thank you, ${e(first)}.</h1>
  <p>Your order <strong>${e(r['Order ref'])}</strong> is placed and paid, and will be delivered
     within ${e(deliveryWindow_())}: <strong>by ${e(deliverBy)}</strong>.</p>
  <table style="width:100%;border-collapse:collapse;margin:24px 0;font-family:Arial,sans-serif;font-size:14px">
    <tr><td style="padding:8px 0;border-top:1px solid #ddd">${e(r['Product'])} · ${e(r['Size'])} × ${e(r['Quantity'])}</td>
        <td style="padding:8px 0;border-top:1px solid #ddd;text-align:right">${e(rupees_(r['Unit price (INR)'] * r['Quantity']))}</td></tr>
    <tr><td style="padding:8px 0">Shipping</td><td style="padding:8px 0;text-align:right">${e(shipping)}</td></tr>
    <tr><td style="padding:8px 0;border-top:1px solid #1A1916"><strong>Total paid</strong></td>
        <td style="padding:8px 0;border-top:1px solid #1A1916;text-align:right"><strong>${e(total)}</strong></td></tr>
  </table>
  <p style="font-family:Arial,sans-serif;font-size:14px;margin:0 0 4px;color:#7A7269">Delivering to</p>
  <p style="font-family:Arial,sans-serif;font-size:14px;margin:0 0 24px">${e(r['Name'])}<br>${e(address).replace(/\n/g, '<br>')}<br>${e(r['Phone'])}</p>
  <p style="font-size:15px">Questions? Reply to this email or WhatsApp us on ${e(CONFIG.WHATSAPP)}.</p>
  <p style="font-size:15px">— ${e(CONFIG.BRAND)}, Sikkim<br><a href="${CONFIG.SITE_URL}" style="color:#B8541A">${CONFIG.SITE_URL.replace('https://', '')}</a></p>
</div>`;

  const options = { name: CONFIG.BRAND, htmlBody: html };
  const notify = PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL');
  if (notify) options.replyTo = notify;
  MailApp.sendEmail(r['Email'], `Your ${CONFIG.BRAND} order ${r['Order ref']} is confirmed`, text, options);
}

function sendOwnerEmail_(r, sheetUrl) {
  const notify = PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL');
  if (!notify) return;
  const mailing = r['Mailing same as delivery'] === 'Yes' ? 'Same as delivery' : [
    r['Mailing address 1'], r['Mailing address 2'], r['Mailing city'],
    `${r['Mailing state']} ${r['Mailing PIN']}`,
  ].filter(Boolean).join('\n');
  const text = [
    `${r['Order ref']} · PAID ${rupees_(r['Total (INR)'])}`,
    `${r['Product']} · ${r['Size']} × ${r['Quantity']}`,
    `Deliver by ${formatDate_(r['Deliver by'])}`,
    '',
    `${r['Name']} · ${r['Phone']} · ${r['Email']}`,
    '',
    'Delivery address:',
    deliveryAddress_(r),
    '',
    'Mailing address:',
    mailing,
    r['Note'] ? `\nNote: ${r['Note']}` : '',
    '',
    `Razorpay payment: ${r['Razorpay payment id']}`,
    `Sheet: ${sheetUrl}`,
  ].join('\n');
  MailApp.sendEmail(notify,
    `New order ${r['Order ref']}: ${r['Product']} ${r['Size']} × ${r['Quantity']} (${rupees_(r['Total (INR)'])})`,
    text, { name: `${CONFIG.BRAND} orders`, replyTo: r['Email'] });
}

function deliveryWindow_() {
  const n = CONFIG.DELIVERY_DAYS;
  return n % 7 === 0 ? `${n / 7} week${n === 7 ? '' : 's'}` : `${n} days`;
}

function deliveryAddress_(r) {
  return [
    r['Delivery address 1'], r['Delivery address 2'], r['Delivery city'],
    `${r['Delivery state']} ${r['Delivery PIN']}`,
  ].filter(Boolean).join('\n');
}

// ============================================================================
// Sheet helpers — rows are addressed by header name
// ============================================================================

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, COLUMNS.length).setValues([COLUMNS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Adds, at the right of the header row, any column of COLUMNS an older sheet lacks. */
function ensureColumns_(sh) {
  const header = header_(sh);
  const missing = COLUMNS.filter((name) => header.indexOf(name) === -1);
  if (!missing.length) return;
  sh.getRange(1, header.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
}

function header_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
}

function appendRow_(record) {
  const sh = sheet_();
  sh.appendRow(header_(sh).map((h) => (h in record ? cell_(record[h]) : '')));
}

function findRow_(sh, column, value) {
  const data = sh.getDataRange().getValues();
  const header = data[0];
  const c = header.indexOf(column);
  for (let r = data.length - 1; r >= 1; r--) {
    if (data[r][c] === value) return { rowNumber: r + 1, header: header, record: toRecord_(header, data[r]) };
  }
  return null;
}

function setCells_(sh, found, values) {
  Object.keys(values).forEach((k) => {
    const c = found.header.indexOf(k);
    if (c === -1) throw new Error(`Sheet is missing the "${k}" column`);
    sh.getRange(found.rowNumber, c + 1).setValue(cell_(values[k]));
  });
}

function toRecord_(header, row) {
  const rec = {};
  header.forEach((h, i) => (rec[h] = row[i]));
  return rec;
}

/** Store customer text as text: no formulas, keeps "+91…" and PIN codes intact. */
function cell_(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\d]/.test(v) ? `'${v}` : v;
}

// ============================================================================
// Razorpay + small utilities
// ============================================================================

function razorpay_(method, path, payload) {
  const auth = Utilities.base64Encode(`${prop_('RAZORPAY_KEY_ID')}:${prop_('RAZORPAY_KEY_SECRET')}`);
  const options = { method: method, headers: { Authorization: `Basic ${auth}` }, muteHttpExceptions: true };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  const res = UrlFetchApp.fetch(`https://api.razorpay.com/v1${path}`, options);
  const code = res.getResponseCode();
  const text = res.getContentText();
  let body = {};
  try { body = JSON.parse(text || '{}'); } catch (_) { /* non-JSON error page */ }
  if (code === 401) {
    throw new Error('Razorpay rejected the API keys (401). Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Script Properties: same test/live mode, no extra characters.');
  }
  if (code >= 300) {
    const reason = (body.error && body.error.description) || text.slice(0, 200);
    throw new Error(`Razorpay ${method.toUpperCase()} ${path} → ${code}: ${reason}`);
  }
  return body;
}

function hmacHex_(message, secret) {
  return Utilities.computeHmacSha256Signature(message, secret)
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2))
    .join('');
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function prop_(key) {
  const v = (PropertiesService.getScriptProperties().getProperty(key) || '').trim();
  if (!v) throw new Error(`Script Property ${key} is not set (Project Settings → Script Properties).`);
  return v;
}

function required_(v, label, max) {
  const s = str_(v);
  if (!s) throw new UserError(`Please enter ${label}.`);
  if (s.length > max) throw new UserError(`That is too long for ${label}.`);
  return s;
}

function str_(v) {
  return v == null ? '' : String(v).trim();
}

function rupees_(n) {
  return '₹' + Number(n).toLocaleString('en-IN');
}

function formatDate_(d) {
  return d ? Utilities.formatDate(new Date(d), CONFIG.TIMEZONE, 'EEEE, d MMMM yyyy') : '';
}

function escape_(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
