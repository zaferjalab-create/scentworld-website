require('dotenv').config();
const express = require('express');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const compression = require('compression');
const db = require('./database');
// STRIPE_API_URL lets the test suite point the SDK at a local fake Stripe
// that records exactly what checkout sends (unset in production).
const stripeApi = process.env.STRIPE_API_URL ? new URL(process.env.STRIPE_API_URL) : null;
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY, stripeApi
  ? { host: stripeApi.hostname, port: stripeApi.port, protocol: stripeApi.protocol.replace(':', '') }
  : undefined);
const { resendEmail, escapeHtml, sendNotification, sendConfirmation } = require('./lib/email');
const { scheduleDailyBackup } = require('./lib/backup');
const { scheduleReviewRequests } = require('./lib/review-requests');
const { scheduleShipmentRefresh } = require('./lib/carriers');
const { scheduleCampaignEmails } = require('./lib/campaign-emails');
const { stripeShippingOption, shippingRules } = require('./lib/shipping');
const { syncStripeCatalogue, saleSettings } = require('./lib/stripe-catalog');
const { notifyOwnerOfOrder, customerOrderDetails } = require('./lib/order-emails');
const { notifyBooking, notifyQuote, bookingThread } = require('./lib/lead-emails');
const bookings = require('./lib/bookings');
const calendar = require('./lib/outlook-calendar');
const { parseSizes, inStock, withStock } = require('./lib/sizes');
const { activeCampaign, promoProduct } = require('./lib/promo');
const { unsubscribe } = require('./lib/campaign-emails');
const { SqliteSessionStore } = require('./lib/session-store');
const orderSource = require('./lib/order-source');

const crypto = require('crypto');
const app = express();
const PORT = process.env.PORT || 3000;

// A real session secret should be set in the environment. The old hardcoded
// fallback let anyone who read the public repo forge an admin session cookie.
// If none is set we generate a random one at startup rather than crashing —
// the site stays up, but sessions reset on every restart until SESSION_SECRET
// is configured, so admins get logged out on redeploy. Set it in Railway.
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  console.warn('⚠ SESSION_SECRET not set — using a random ephemeral secret. ' +
    'Set SESSION_SECRET in the environment so admin sessions survive restarts.');
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
}

// The admin panel + login page live under a configurable, secret path segment
// so they aren't sitting at the obvious /admin/ for bots to find. Set ADMIN_PATH
// to a random string in the environment (NOT in this public repo). Falls back to
// 'admin' if unset. Only URL-safe characters are allowed.
let ADMIN_PATH = process.env.ADMIN_PATH || 'admin';
if (!/^[a-zA-Z0-9_-]+$/.test(ADMIN_PATH)) {
  console.warn(`⚠ ADMIN_PATH "${ADMIN_PATH}" has invalid characters — falling back to 'admin'.`);
  ADMIN_PATH = 'admin';
}
if (ADMIN_PATH === 'admin') {
  console.warn('⚠ ADMIN_PATH not set — admin panel is at the default /admin/. Set ADMIN_PATH to a secret string to hide it.');
}
const ADMIN_BASE = '/' + ADMIN_PATH;

// Product images shipped in the repo live in public/images/products. Images
// uploaded through the admin panel go to data/uploads instead: data/ is the
// Railway volume, while public/ is rebuilt from git on every deploy, so
// uploads saved there were wiped by the next push. Both folders are served
// under the same /images/products/ URL.
const REPO_IMG_DIR = path.join(__dirname, 'public', 'images', 'products');
const UPLOAD_IMG_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'uploads');
if (!fs.existsSync(UPLOAD_IMG_DIR)) fs.mkdirSync(UPLOAD_IMG_DIR, { recursive: true });

// Railway terminates TLS at its proxy; trust it so secure cookies work and
// rate limiting sees the real client IP (via X-Forwarded-For) instead of the proxy.
app.set('trust proxy', 1);

// EJS server-side templating (shared header/footer partials)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Every view can check productVideos[slug] (lib/videos.js).
app.locals.productVideos = require('./lib/videos').productVideos;
// Fragrance-oil collections: products.collection key -> display name.
app.locals.COLLECTIONS = require('./lib/collections').COLLECTIONS;

// Content-Security-Policy. The site relies on inline scripts/styles (GTM,
// Facebook Pixel, Stripe.js, inline handlers) so 'unsafe-inline' is required
// until those are externalized — but the high-value directives below still
// harden the page: no plugins (object-src none), can't be reframed
// (frame-ancestors self), forms can only post to us (form-action self), and
// <base> can't be hijacked (base-uri self). Third-party origins are whitelisted.
// Google origins follow Google's published CSP guidance for GA4 + Google Ads
// (gtag posts hits to *.google-analytics.com, analytics.google.com,
// www.google.<ccTLD> and several doubleclick hosts — missing any of them
// silently drops analytics / conversion pings).
const GOOGLE_CONNECT = 'https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://*.googletagmanager.com https://www.google.com https://www.google.ca https://www.googleadservices.com https://googleads.g.doubleclick.net https://*.g.doubleclick.net https://ad.doubleclick.net https://pagead2.googlesyndication.com';
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://*.googletagmanager.com https://connect.facebook.net https://js.stripe.com https://*.google-analytics.com https://cdnjs.cloudflare.com https://www.googleadservices.com https://googleads.g.doubleclick.net https://www.google.com https://www.google.ca",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: https:",
  `connect-src 'self' ${GOOGLE_CONNECT} https://connect.facebook.net https://www.facebook.com https://api.stripe.com`,
  "frame-src https://js.stripe.com https://hooks.stripe.com https://td.doubleclick.net https://*.googletagmanager.com https://www.facebook.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://www.facebook.com",
  "frame-ancestors 'self'",
].join('; ');

// Security headers middleware
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
  next();
});

// Refuse compressed request BODIES (Content-Encoding on the request). No
// browser form, fetch() call or Stripe webhook sends them, and decompressing
// attacker-supplied Brotli is the Node.js remote-code-execution bug fixed on
// 2026-10-21 (CVE-2026-111497) — Express 5's body parser would otherwise
// inflate such bodies. With this, untrusted input never reaches zlib whatever
// Node version is running. (Compressed RESPONSES below are unaffected.)
app.use((req, res, next) => {
  const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (enc && enc !== 'identity') {
    return res.status(415).json({ success: false, error: 'Compressed request bodies are not accepted.' });
  }
  next();
});

// The running holiday campaign, if any, for the announcement bar and popup.
app.use((req, res, next) => { res.locals.promo = activeCampaign(); next(); });

// gzip/deflate responses — HTML pages are 100-170KB uncompressed.
app.use(compression());

// Minimum patched Node.js release per line (Node security release 2026-10-21).
// Update when Node publishes a new security release.
const NODE_PATCHED = { 22: [22, 23, 4], 24: [24, 22, 1], 26: [26, 12, 1] };
function nodeIsPatched(v = process.versions.node) {
  const cur = v.split('.').map(Number);
  const min = NODE_PATCHED[cur[0]];
  if (!min) return false;
  for (let i = 0; i < 3; i++) if (cur[i] !== min[i]) return cur[i] > min[i];
  return true;
}

// Health check for Railway (railway.toml healthcheckPath) and uptime monitors:
// a deploy only goes live once this answers, and it proves the DB is readable.
app.get('/healthz', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    // version = deployed git commit (Railway sets RAILWAY_GIT_COMMIT_SHA), so a
    // deploy can be confirmed from outside.
    const version = (process.env.RAILWAY_GIT_COMMIT_SHA || 'local').slice(0, 7);
    // runtime_patched: is Node at or above the latest security release for its
    // line? A yes/no only, so the exact version isn't advertised.
    res.set('Cache-Control', 'no-store').json({ ok: true, version, runtime_patched: nodeIsPatched() });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

// ── Stripe webhook ──
// MUST be registered before express.json(): signature verification needs the
// raw, unparsed request body. This is the authoritative order-creation path —
// Stripe calls it server-to-server on checkout.session.completed, so an order
// is recorded even if the customer closes the tab and never loads the success
// page. Requires STRIPE_WEBHOOK_SECRET (from the Stripe dashboard endpoint).
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('⚠ Stripe webhook received but STRIPE_WEBHOOK_SECRET is not set — ignoring.');
    return res.status(500).send('Webhook not configured');
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  try {
    if (event.type === 'checkout.session.completed') {
      const orderNumber = recordOrderFromSession(event.data.object);
      if (orderNumber) console.log(`✅ Order recorded via webhook: ${orderNumber}`);
    }
  } catch (err) {
    console.error('Stripe webhook handler error:', err.message);
    // 500 tells Stripe to retry later rather than dropping the order.
    return res.status(500).send('Handler error');
  }
  res.json({ received: true });
});

// Body parsers. The global limit is deliberately small so ordinary endpoints
// can't be fed huge payloads. Only the base64 image-upload route needs a large
// body, and it sets its own 20mb express.json() inline, so we skip the global
// parser for that path.
const jsonSmall = express.json({ limit: '100kb' });
app.use((req, res, next) => {
  if (req.path === '/api/admin/upload-image') return next();
  jsonSmall(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
// Express 5 leaves req.body undefined when a request has no body (Express 4
// gave {}); keep the old behaviour so `const { x } = req.body` never throws.
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });
// Images/fonts/videos are cached for 30 days: uploads never overwrite an existing
// filename, so a URL's content doesn't change (give a replaced repo image a
// new filename). Everything else (CSS/JS) revalidates hourly.
const STATIC_OPTS = {
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (/\.(png|jpe?g|webp|gif|ico|woff2?|mp4)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000');
    }
  },
};
// Remember which site/ad/post brought the visitor (lib/order-source.js) so orders can say where they came from.
app.use(orderSource.trackSource(ADMIN_BASE));
app.use(express.static(path.join(__dirname, 'public'), STATIC_OPTS));
app.use('/images/products', express.static(UPLOAD_IMG_DIR, STATIC_OPTS));
app.use(session({
  store: new SqliteSessionStore(db),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: 'auto',         // HTTPS-only when the connection is HTTPS (works via trust proxy)
    httpOnly: true,         // not readable by JS (blocks cookie theft via XSS)
    sameSite: 'strict',     // admin-only cookie; never sent on cross-site requests (CSRF)
    maxAge: 30 * 24 * 60 * 60 * 1000 // stay signed in for 30 days of inactivity
  },
  rolling: true // each visit restarts the 30 days
}));

// CSRF defence for the admin API — the only cookie-authenticated area. The
// session cookie is SameSite=Strict, and state-changing requests must come from
// our own origin: browsers always send Origin (or Referer) on a cross-site
// POST/PUT/DELETE, so a request forged from another site is rejected here.
// Requests with neither header are non-browser clients, which carry no session
// cookie, so the normal admin auth check still stops them.
app.use('/api/admin', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const source = req.get('origin') || req.get('referer');
  if (!source) return next();
  let host = null;
  try { host = new URL(source).host; } catch (e) { /* malformed -> blocked */ }
  if (host && host === req.get('host')) return next();
  return res.status(403).json({ success: false, error: 'Cross-site request blocked' });
});

// ═══════════════════════════════════════
// RATE LIMITERS
// ═══════════════════════════════════════

// Strict limiter for the admin login — blunts credential brute-forcing.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,                  // 10 attempts per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // only failed attempts count
  message: { success: false, error: 'Too many login attempts. Please try again in 15 minutes.' },
});

// Looser limiter for public form submissions — stops spam floods.
const formLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30,                  // 30 submissions per IP per hour
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many submissions. Please try again later.' },
});

// ═══════════════════════════════════════
// PUBLIC API ROUTES
// ═══════════════════════════════════════

// Contact / Quote Form
app.post('/api/contact', formLimiter, (req, res) => {
  try {
    const { first_name, last_name, email, phone, customer_type, product_interest, message } = req.body;
    if (!first_name || !last_name || !email) {
      return res.status(400).json({ success: false, error: 'Name and email are required' });
    }
    const stmt = db.prepare(`INSERT INTO contacts (first_name, last_name, email, phone, customer_type, product_interest, message) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    stmt.run(first_name, last_name, email, phone || null, customer_type || null, product_interest || null, message || null);
    notifyQuote({ first_name, last_name, email, phone, customer_type, product_interest, message })
      .catch(err => console.error('Quote notification failed:', err.message));
    sendConfirmation(email, first_name, 'quote', `Interest: ${product_interest || 'General'}\nType: ${customer_type || 'N/A'}`);
    res.json({ success: true, message: 'Quote request received. We\'ll be in touch within 24 hours.' });
  } catch (err) {
    console.error('Contact error:', err);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

// Booking / Consultation
// Times already taken on a day (website requests + the Outlook calendar), so the form can grey them out.
app.get('/api/booking/taken', async (req, res) => {
  res.json({ success: true, taken: await bookings.takenSlots(db, req.query.date) });
});

app.post('/api/booking', formLimiter, async (req, res) => {
  try {
    const { first_name, last_name, email, phone, business_name, preferred_date, preferred_time, topic, message, space_type, space_size } = req.body;
    // A consultation is a call: a phone number is required (the form says so too).
    if (!first_name || !last_name || !email || !String(phone || '').trim() || !preferred_date || !preferred_time) {
      return res.status(400).json({ success: false, error: 'Please fill in all required fields, including a phone number.' });
    }
    const meeting_type = req.body.meeting_type === 'in_person' ? 'in_person' : 'teams';
    const meeting_address = meeting_type === 'in_person' ? String(req.body.meeting_address || '').trim().slice(0, 200) || null : null;
    if ((await bookings.takenSlots(db, preferred_date)).includes(preferred_time)) {
      return res.status(409).json({ success: false, error: `Sorry, ${preferred_time} on that day is already taken. Please choose another time.` });
    }
    const id = db.prepare(`INSERT INTO bookings (first_name, last_name, email, phone, business_name, preferred_date, preferred_time, topic, message, space_type, space_size, meeting_type, meeting_address) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(first_name, last_name, email, phone || null, business_name || null, preferred_date, preferred_time, topic || null, message || null, space_type || null, space_size || null, meeting_type, meeting_address).lastInsertRowid;
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    // Block the calendar first so the alert can say whether it worked. The visitor does not wait.
    bookings.putOnCalendar(db, id)
      .then(cal => notifyBooking(booking, cal))
      .catch(err => console.error('Booking notification failed:', err.message));
    sendConfirmation(email, first_name, 'booking',
      `${preferred_date} at ${preferred_time} (Halifax time)\n${meeting_type === 'teams' ? 'Online on Microsoft Teams' : 'In person' + (meeting_address ? ' at ' + meeting_address : ' at ' + calendar.OFFICE)}\nTopic: ${topic || 'General Consultation'}`,
      bookingThread(booking));
    res.json({ success: true, message: 'Consultation booked! We\'ll confirm your time slot within 24 hours.' });
  } catch (err) {
    console.error('Booking error:', err);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

// Newsletter Subscribe
app.post('/api/subscribe', formLimiter, (req, res) => {
  try {
    const { email, first_name } = req.body;
    if (!email) return res.status(400).json({ success: false, error: 'Email is required' });
    const existing = db.prepare('SELECT id, status FROM subscribers WHERE email = ?').get(email);
    if (existing) {
      if (existing.status === 'unsubscribed') {
        db.prepare('UPDATE subscribers SET status = ?, first_name = COALESCE(?, first_name) WHERE id = ?').run('active', first_name || null, existing.id);
        return res.json({ success: true, message: 'Welcome back! You\'ve been re-subscribed.' });
      }
      return res.json({ success: true, message: 'You\'re already subscribed!' });
    }
    db.prepare('INSERT INTO subscribers (email, first_name) VALUES (?, ?)').run(email, first_name || null);
    res.json({ success: true, message: 'Welcome to the Scent World inner circle!' });
  } catch (err) {
    console.error('Subscribe error:', err);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

// Newsletter unsubscribe. The link in every campaign email (lib/campaign-emails.js)
// lands here; mail apps with a built-in "Unsubscribe" button POST to the same URL.
function unsubscribePage(ok) {
  const msg = ok
    ? ['You are unsubscribed', 'You will not receive any more marketing emails from Scent World Canada. Order confirmations for purchases are still sent.']
    : ['This unsubscribe link is not valid', 'Please use the link in your most recent email, or write to hello@scentworld.ca and we will remove you by hand.'];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${msg[0]} | Scent World Canada</title></head>
<body style="margin:0;background:#0b0908;color:#f5f0e6;font-family:Georgia,serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">
<div style="max-width:440px;padding:2rem"><div style="color:#c9a55c;letter-spacing:.2em;font-size:1.3rem;margin-bottom:1.6rem">SCENT WORLD CANADA</div>
<h1 style="font-weight:normal;font-size:1.6rem;margin:0 0 1rem">${msg[0]}</h1>
<p style="font-family:Arial,sans-serif;color:#cdc5b8;line-height:1.7;font-size:1rem">${msg[1]}</p>
<p style="margin-top:2rem"><a href="/" style="color:#c9a55c;font-family:Arial,sans-serif;font-size:.9rem">Back to scentworld.ca</a></p></div></body></html>`;
}
app.all('/unsubscribe', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();
  const ok = unsubscribe(db, req.query.s, req.query.t);
  res.status(ok ? 200 : 400).send(unsubscribePage(ok));
});

// Get products (public)
app.get('/api/products', (req, res) => {
  const { category } = req.query;
  let products;
  if (category) {
    products = db.prepare('SELECT * FROM products WHERE active = 1 AND category = ? ORDER BY sort_order').all(category);
  } else {
    products = db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY sort_order').all();
  }
  res.json({ success: true, products: products.map(p => promoProduct(p)) });
});

// Submit a product review (held for admin approval)
app.post('/api/reviews', formLimiter, (req, res) => {
  try {
    const { product_id, name, rating, text } = req.body;
    const pid = parseInt(product_id, 10);
    const stars = parseInt(rating, 10);
    const cleanName = String(name || '').trim().slice(0, 60);
    const cleanText = String(text || '').trim().slice(0, 2000);
    if (!pid || !cleanName || !stars || stars < 1 || stars > 5) {
      return res.status(400).json({ success: false, error: 'Name and a 1–5 star rating are required' });
    }
    const product = db.prepare('SELECT id, name FROM products WHERE id = ? AND active = 1').get(pid);
    if (!product) return res.status(400).json({ success: false, error: 'Product not found' });
    db.prepare('INSERT INTO reviews (product_id, name, rating, text) VALUES (?, ?, ?, ?)').run(pid, cleanName, stars, cleanText || null);
    sendNotification('New Product Review (pending approval)', `Product: ${product.name}\nFrom: ${cleanName}\nRating: ${stars}/5\n\n${cleanText || '(no text)'}\n\nApprove it in the admin dashboard → Reviews.`);
    res.json({ success: true, message: 'Thank you! Your review will appear once approved.' });
  } catch (err) {
    console.error('Review error:', err);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

app.get('/api/products/:slug', (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE slug = ? AND active = 1').get(req.params.slug);
  if (!product) return res.status(404).json({ success: false, error: 'Product not found' });
  res.json({ success: true, product: promoProduct(product) });
});

// ═══════════════════════════════════════
// STRIPE CHECKOUT
// ═══════════════════════════════════════

// Estimated delivery range: 1–2 business days processing + 3–8 business days transit
function addBusinessDays(from, n) {
  const d = new Date(from);
  while (n > 0) { d.setDate(d.getDate() + 1); const w = d.getDay(); if (w !== 0 && w !== 6) n--; }
  return d;
}
function deliveryEstimate() {
  const now = new Date();
  const f = d => d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'America/Halifax' });
  return `${f(addBusinessDays(now, 4))} – ${f(addBusinessDays(now, 10))}`;
}

// Stripe caps a metadata value at 500 characters, so a longer item list is cut across
// the keys items, items_2, items_3... and joined again when the order is recorded.
function itemsToMetadata(items) {
  const parts = JSON.stringify(items).match(/.{1,500}/gs);
  return Object.fromEntries(parts.map((part, i) => [i ? `items_${i + 1}` : 'items', part]));
}
function itemsFromMetadata(metadata) {
  let json = metadata.items;
  for (let i = 2; metadata[`items_${i}`]; i++) json += metadata[`items_${i}`];
  return JSON.parse(json);
}

app.post('/api/checkout', async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ success: false, error: 'No items in cart' });
    if (items.length > 50) return res.status(400).json({ success: false, error: 'Too many items in cart' });

    const lineItems = [];
    const metaItems = [];
    let subtotal = 0;
    for (const item of items) {
      // Campaign prices are applied here, on the server (lib/promo.js).
      const product = promoProduct(db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(item.id));
      if (!product) return res.status(400).json({ success: false, error: `Product ${item.id} not available` });
      // Clamp quantity to a sane positive integer so a tampered cart can't send
      // Stripe a huge, zero, negative, or non-numeric quantity.
      const qty = Math.floor(Number(item.quantity));
      if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
        return res.status(400).json({ success: false, error: 'Invalid quantity' });
      }
      item.quantity = qty;
      // Products sold in sizes are priced by size; a cart line with no size
      // (an old cart) gets the cheapest size in stock. Sold-out sizes are refused.
      let unitPrice = product.price;
      let productName = product.name;
      const sizes = parseSizes(product.sizes);
      if (sizes) {
        const match = item.size
          ? sizes.find(s => s.label === item.size)
          : inStock(sizes).sort((a, b) => a.price - b.price)[0];
        if (!match) return res.status(400).json({ success: false, error: `${product.name} is sold out` });
        if (match.sold_out) {
          return res.status(400).json({ success: false, error: `${product.name} (${match.label}) is sold out. Please choose another size.` });
        }
        unitPrice = match.price;
        productName = `${product.name} — ${match.label}`;
        item.size = match.label;
      }
      if (!unitPrice) return res.status(400).json({ success: false, error: `No price for product ${item.id}` });
      lineItems.push({
        price_data: {
          currency: 'cad',
          product_data: { name: productName, description: product.short_desc || undefined },
          unit_amount: Math.round(unitPrice * 100),
          tax_behavior: 'exclusive',   // prices are before tax; GST/HST is added on top
        },
        quantity: item.quantity,
      });
      metaItems.push({ id: item.id, qty: item.quantity, s: sizes ? item.size : undefined, p: unitPrice });
      subtotal += unitPrice * item.quantity;
    }

    // Success/cancel URLs must point at the site the customer is actually on.
    // The old fallback was http://localhost:3000 — if BASE_URL wasn't set in
    // the environment, Stripe sent customers to localhost after paying or
    // cancelling (dead page, and a different origin so the cart looked wiped).
    // Deriving from the request works in dev and prod with no env var needed
    // (trust proxy is set, so req.protocol is correct behind Railway).
    const base = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const session = await createCheckoutSession({
      // No payment_method_types: hosted Checkout then offers every method
      // enabled in the Stripe dashboard (card, Apple Pay, Google Pay…).
      // NOTE: do not add automatic_payment_methods here — that is a
      // PaymentIntents option, not a Checkout Session one, and Stripe rejects
      // the whole request ("unknown parameter"), which broke checkout.
      line_items: lineItems,
      mode: 'payment',
      shipping_address_collection: { allowed_countries: ['CA', 'US'] },
      phone_number_collection: { enabled: true },   // for the courier and delivery questions
      // Free at/above the admin threshold, flat rate below it (lib/shipping.js).
      shipping_options: [stripeShippingOption(subtotal)],
      // Promo codes (WELCOME10...) only between campaigns: offers can't be combined.
      allow_promotion_codes: !activeCampaign(),
      success_url: `${base}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/#products`,
      metadata: { ...itemsToMetadata(metaItems), ...orderSource.sourceForCheckout(req) },
    });

    res.json({ success: true, url: session.url });
  } catch (err) {
    console.error('Checkout error:', err.message);
    // A failing checkout means no sales at all — alert the owner right away.
    alertError('checkout', err);
    res.status(500).json({ success: false, error: 'Could not start checkout. Please try again.' });
  }
});

// Creates the Checkout Session with Stripe Tax: GST/HST is calculated from the
// customer's shipping address (14% in NS, 13% ON, 5% AB...) under the Canada
// registration in the Stripe dashboard. If Stripe Tax is ever switched off or
// mis-configured, Stripe rejects the request - sell without tax rather than
// not at all, and email the owner so it gets fixed.
async function createCheckoutSession(params) {
  try {
    return await stripe.checkout.sessions.create({ ...params, automatic_tax: { enabled: true } });
  } catch (err) {
    if (err.type !== 'StripeInvalidRequestError' || !/tax/i.test(err.message || '')) throw err;
    console.error('Checkout tax error, retrying without tax:', err.message);
    alertError('checkout-tax', err);
    return stripe.checkout.sessions.create(params);
  }
}

// Records the order + line items and sends confirmation emails for a PAID
// Stripe session. Idempotent and safe to call from BOTH the browser success
// page and the Stripe webhook — the UNIQUE(stripe_session_id) constraint is the
// gate, so an order (and its emails) is created exactly once even if both fire.
// Returns the order_number, or null if the session isn't paid yet.
function recordOrderFromSession(session) {
  if (session.payment_status !== 'paid') return null;

  const existing = db.prepare('SELECT order_number FROM orders WHERE stripe_session_id = ?').get(session.id);
  if (existing) return existing.order_number;

  const orderNumber = 'SW-' + Date.now().toString().slice(-8);
  const c = orderContact(session);

  const tax = (session.total_details?.amount_tax || 0) / 100;
  const shippingCost = (session.total_details?.amount_shipping || 0) / 100;
  let orderId;
  try {
    const result = db.prepare(`
      INSERT INTO orders (order_number, customer_name, customer_email, customer_phone, shipping_line1, shipping_line2,
        shipping_city, shipping_province, shipping_postal, shipping_country, subtotal, tax, shipping_cost, total,
        stripe_session_id, stripe_payment_intent, payment_status, status, source, source_detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', 'confirmed', ?, ?)
    `).run(
      orderNumber, c.name, c.email, c.phone, c.line1, c.line2, c.city, c.province, c.postal, c.country,
      session.amount_subtotal / 100, tax, shippingCost, session.amount_total / 100,
      session.id, c.paymentIntent,
      orderSource.LABELS[session.metadata?.source] ? session.metadata.source : 'website', session.metadata?.source_detail || null
    );
    orderId = result.lastInsertRowid;
  } catch (e) {
    // A concurrent verify/webhook call already inserted this session — reuse it.
    const row = db.prepare('SELECT order_number FROM orders WHERE stripe_session_id = ?').get(session.id);
    if (row) return row.order_number;
    throw e;
  }

  if (session.metadata?.items) {
    for (const item of itemsFromMetadata(session.metadata)) {
      const p = db.prepare('SELECT * FROM products WHERE id = ?').get(item.id);
      if (!p) continue;
      const unitPrice = item.p || p.price;
      const itemName = item.s ? `${p.name} — ${item.s}` : p.name;
      db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, product_category, quantity, unit_price, total_price)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(orderId, p.id, itemName, p.category, item.qty, unitPrice, unitPrice * item.qty);
    }
  }

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
  notifyOwnerOfOrder(order, items).catch(err => console.error('Order notification failed:', err.message));
  sendConfirmation(c.email, (c.name || 'there').split(' ')[0], 'order', customerOrderDetails(order, items, deliveryEstimate()));
  return orderNumber;
}

// Customer + delivery details from a Checkout Session. Newer Stripe API
// versions (2025-03-31+, this site runs 2026-08-26) moved the shipping address
// from session.shipping_details to session.collected_information.shipping_details;
// both are read so neither shape loses the address.
function orderContact(session) {
  const ship = session.collected_information?.shipping_details || session.shipping_details || {};
  const a = ship.address || {};
  return {
    name: ship.name || session.customer_details?.name || 'Customer',
    email: session.customer_details?.email || '',
    phone: session.customer_details?.phone || ship.phone || null,
    line1: a.line1 || null, line2: a.line2 || null, city: a.city || null,
    province: a.state || null, postal: a.postal_code || null, country: a.country || 'CA',
    paymentIntent: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null,
  };
}

// Orders saved before the address fix (Oct 2026) have no address in the admin
// panel. Fill them in once from Stripe; runs on the live site at startup.
async function backfillOrderDetails() {
  const missing = db.prepare("SELECT id, stripe_session_id FROM orders WHERE shipping_line1 IS NULL AND stripe_session_id LIKE 'cs_%'").all();
  for (const o of missing) {
    try {
      const c = orderContact(await stripe.checkout.sessions.retrieve(o.stripe_session_id));
      db.prepare(`UPDATE orders SET customer_phone = COALESCE(customer_phone, ?), shipping_line1 = ?, shipping_line2 = ?,
        shipping_city = ?, shipping_province = ?, shipping_postal = ?, shipping_country = ?,
        stripe_payment_intent = COALESCE(stripe_payment_intent, ?) WHERE id = ?`)
        .run(c.phone, c.line1, c.line2, c.city, c.province, c.postal, c.country, c.paymentIntent, o.id);
      console.log(`✅ Filled in delivery details for order ${o.id} from Stripe`);
    } catch (err) {
      console.error(`Order ${o.id} backfill failed:`, err.message);
    }
  }
}

app.get('/api/checkout/verify', async (req, res) => {
  try {
    const { session_id } = req.query;
    if (!session_id) return res.status(400).json({ success: false, error: 'Missing session_id' });

    const existing = db.prepare('SELECT order_number, total FROM orders WHERE stripe_session_id = ?').get(session_id);
    if (existing) return res.json({ success: true, paid: true, order_number: existing.order_number, total: existing.total });

    const session = await stripe.checkout.sessions.retrieve(session_id);
    const orderNumber = recordOrderFromSession(session);
    if (!orderNumber) return res.json({ success: true, paid: false });
    res.json({ success: true, paid: true, order_number: orderNumber, total: session.amount_total / 100 });
  } catch (err) {
    console.error('Verify error:', err.message);
    res.status(500).json({ success: false, error: 'Could not verify payment. Please contact us if you were charged.' });
  }
});

// Order status lookup — customer enters order number + the email on the order.
// Requiring both (and rate limiting) prevents order-number enumeration.
app.post('/api/order-lookup', formLimiter, (req, res) => {
  const orderNumber = String(req.body.order_number || '').trim().toUpperCase();
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!orderNumber || !email) {
    return res.status(400).json({ success: false, error: 'Please enter your order number and email.' });
  }
  const order = db.prepare('SELECT * FROM orders WHERE order_number = ? AND lower(customer_email) = ?').get(orderNumber, email);
  if (!order) {
    return res.status(404).json({ success: false, error: 'No order found with that number and email. Double-check both, or contact us.' });
  }
  const items = db.prepare('SELECT product_name, quantity, total_price FROM order_items WHERE order_id = ?').all(order.id);
  res.json({
    success: true,
    order: {
      order_number: order.order_number,
      status: order.status,
      payment_status: order.payment_status,
      created_at: order.created_at,
      total: order.total,
      city: order.shipping_city || null,
      province: order.shipping_province || null,
      items: items.map(i => ({ name: i.product_name, qty: i.quantity, total: i.total_price })),
      carrier: order.carrier || null,
      tracking_number: order.tracking_number || null,
      tracking_url: /^https:\/\//.test(order.tracking_url || '') ? order.tracking_url : null,
    },
  });
});

// Product feed + admin panel/API (see routes/). Mounted here so route order
// relative to the public API above and the pages below is unchanged.
app.use(require('./routes/catalog'));
app.use(require('./routes/admin')({ ADMIN_BASE, loginLimiter, REPO_IMG_DIR, UPLOAD_IMG_DIR, syncStripeCatalog, importInPerson: () => importInPerson() }));


// ═══════════════════════════════════════
// SERVER-RENDERED PAGES (shared EJS partials)
// ═══════════════════════════════════════

// ── Product helpers ──
function getActiveProducts() {
  return db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY sort_order').all().map(p => withStock(promoProduct(p)));
}
function parseCoverageSqft(p) {
  // Bucket on whichever field carries a sq-ft figure. spec_coverage may hold a
  // metric value (e.g. "400–800 m³"), so fall through to the sq-ft coverage.
  for (const src of [p.coverage, p.spec_coverage]) {
    const m = String(src || '').replace(/,/g, '').match(/([\d.]+)\s*sq\s*ft/i);
    if (m) return parseFloat(m[1]);
  }
  return null;
}
function coverageBucket(p) {
  // Name-only HVAC check — descriptions now mention "HVAC-ready/compatible" for
  // mid-size units, which shouldn't force them into the whole-building bucket.
  if (/hvac/i.test(p.name)) return 'hvac';
  const sq = parseCoverageSqft(p);
  if (sq == null) return '';
  // Grouped by the top of the device's range, matching the finder labels:
  // up to 500 / 500–3,000 / 3,000–5,000 / 5,000+ sq ft. (S20 300–500 -> small,
  // S30 & S100 -> large, S200 / L200 / S300 -> commercial.)
  if (sq > 5000) return 'hvac';
  if (sq > 3000) return 'commercial';
  if (sq > 500) return 'large';
  return 'small';
}
// Size groups that currently have at least one active product. The homepage
// finder and the shop size filter hide the others instead of leading shoppers
// to an empty results page (e.g. while the 3,000–5,000 sq ft units are hidden).
function sizeBuckets() {
  return [...new Set(getActiveProducts().map(coverageBucket).filter(Boolean))];
}
function getSalesCounts() {
  try {
    const rows = db.prepare('SELECT product_id, SUM(quantity) AS sold FROM order_items GROUP BY product_id').all();
    return Object.fromEntries(rows.map(r => [r.product_id, r.sold]));
  } catch (e) { return {}; }
}
function getRatings() {
  try {
    const rows = db.prepare('SELECT product_id, ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count FROM reviews WHERE approved = 1 GROUP BY product_id').all();
    return Object.fromEntries(rows.map(r => [r.product_id, { avg: r.avg, count: r.count }]));
  } catch (e) { return {}; }
}
function withRatings(products) {
  const ratings = getRatings();
  return products.map(p => ({ ...p, rating_avg: ratings[p.id]?.avg || null, rating_count: ratings[p.id]?.count || 0 }));
}
function shopLocals(products) {
  const sales = getSalesCounts();
  return withRatings(products).map(p => ({ ...p, _bucket: coverageBucket(p), _sold: sales[p.id] || 0 }));
}
// Curated homepage grid: show every non-oil product plus a taste of the oils
// (the full oil range lives on /shop) so the homepage stays a highlights
// reel, not an endless scroll.
function homepageProducts() {
  const all = getActiveProducts();
  const oils = all.filter(p => p.category === 'oils').slice(0, 8);
  const oilIds = new Set(oils.map(p => p.id));
  return all.filter(p => p.category !== 'oils' || oilIds.has(p.id));
}
function getTestimonials() {
  try {
    return db.prepare('SELECT * FROM testimonials WHERE active = 1 ORDER BY sort_order, id').all();
  } catch (e) { return []; }
}

// Homepage — products rendered server-side
// ?cart=open is legacy; redirect to / so Google doesn't flag it as a redirect page
// Last date the homepage's own copy changed. Bump it when the homepage text is
// edited; product edits (prices, names, descriptions) count on their own.
const HOMEPAGE_COPY_UPDATED = '2026-11-16';
app.get('/', (req, res) => {
  if (req.query.cart === 'open') return res.redirect(301, '/');
  const products = withRatings(homepageProducts());
  // dateModified = the newest of the homepage copy and any product it shows
  const pageModified = products.reduce((d, p) => {
    const u = String(p.updated_at || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(u) && u > d ? u : d;
  }, HOMEPAGE_COPY_UPDATED);
  const oilCount = getActiveProducts().filter(p => p.category === 'oils').length;
  res.render('index', { products, testimonials: getTestimonials(), buckets: sizeBuckets(), pageModified,
    oilCount, shipping: shippingRules() });
});

// Clean product detail URLs: /products/:slug (SSR)
app.get('/products/:slug', (req, res, next) => {
  const product = promoProduct(db.prepare('SELECT * FROM products WHERE slug = ? AND active = 1').get(req.params.slug));
  if (!product) {
    // A hidden (inactive) product answers 410 Gone so Google drops it from Search
    // and Merchant Center (a redirect to the price-less shop list got it flagged
    // "missing price"). Visitors get a "no longer available" page linking to the
    // category; re-activating the product in the admin brings the page back.
    const hidden = db.prepare('SELECT name, category FROM products WHERE slug = ? AND active = 0').get(req.params.slug);
    if (hidden) {
      const live = db.prepare('SELECT 1 FROM products WHERE category = ? AND active = 1').get(hidden.category);
      const shopUrl = live ? `/shop?filter=${encodeURIComponent(hidden.category)}` : '/shop';
      return res.status(410).render('404', { retired: { name: hidden.name, shopUrl } });
    }
    return next(); // unknown slug -> 404
  }
  const all = getActiveProducts();
  const related = all.filter(p => p.category === product.category && p.id !== product.id).slice(0, 4);
  const oils = all.filter(p => p.category === 'oils');
  const reviews = db.prepare('SELECT name, rating, text, created_at FROM reviews WHERE product_id = ? AND approved = 1 ORDER BY created_at DESC').all(product.id);
  const ratingAvg = reviews.length ? Math.round(reviews.reduce((s, r) => s + r.rating, 0) / reviews.length * 10) / 10 : null;
  res.render('product-detail', { product, related, oils, all, reviews, ratingAvg, shipping: shippingRules(),
    video: app.locals.productVideos[product.slug] || null });
});

// Legacy product page → 301 to clean URL
app.get(['/product', '/product.html'], (req, res) => {
  const slug = (req.query.slug || '').replace(/[^a-z0-9-]/gi, '');
  res.redirect(301, slug ? `/products/${slug}` : '/shop');
});

// /shop — all products with filters & sort
app.get(['/shop', '/shop.html'], (req, res) => {
  res.render('shop', { products: shopLocals(getActiveProducts()), q: null, buckets: sizeBuckets() });
});

// /wishlist — client-rendered saved items (from localStorage)
app.get('/wishlist', (req, res) => res.render('wishlist'));

// /track — order status lookup
app.get(['/track', '/track-order'], (req, res) => res.render('track'));

// /compare — side-by-side diffuser comparison
app.get('/compare', (req, res) => {
  const diffusers = withRatings(getActiveProducts().filter(p => p.category === 'diffusers'))
    .map(p => ({ ...p, _bucket: coverageBucket(p) }));
  res.render('compare', { products: diffusers });
});

// /commercial-scent-diffusers — landing page for "commercial diffuser" searches.
// Rendered from the live catalogue so prices and promos stay current: every
// active diffuser covering more than 500 sq ft, smallest coverage first.
app.get(['/commercial-scent-diffusers', '/commercial-scent-diffusers.html'], (req, res) => {
  const all = getActiveProducts();
  const diffusers = all.filter(p => p.category === 'diffusers');
  const bySize = (a, b) => (parseCoverageSqft(a) || 0) - (parseCoverageSqft(b) || 0);
  const models = diffusers
    .filter(p => ['large', 'commercial', 'hvac'].includes(coverageBucket(p)))
    .sort(bySize)
    .map(p => ({ ...p, _hvac: /hvac/i.test(`${p.name} ${p.short_desc || ''} ${p.full_desc || ''}`) }));
  const small = diffusers.filter(p => coverageBucket(p) === 'small').sort(bySize);
  const oilCount = all.filter(p => p.category === 'oils').length;
  res.render('commercial-diffusers', { models, small, oilCount, shipping: shippingRules() });
});

// /search — name + description search
app.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  let products = [];
  if (q) {
    const like = `%${q}%`;
    products = db.prepare(
      `SELECT * FROM products WHERE active = 1 AND (name LIKE ? OR short_desc LIKE ? OR full_desc LIKE ?) ORDER BY sort_order`
    ).all(like, like, like).map(p => withStock(promoProduct(p)));
  }
  res.render('shop', { products: shopLocals(products), q, buckets: sizeBuckets() });
});

// Live search suggestions (JSON) for the header type-ahead. Returns a few
// matching products with just what the dropdown needs.
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.json({ success: true, results: [] });
  const like = `%${q}%`;
  const rows = db.prepare(
    `SELECT slug, name, price, sizes, image_url, category FROM products
     WHERE active = 1 AND (name LIKE ? OR short_desc LIKE ?)
     ORDER BY sort_order LIMIT 6`
  ).all(like, like).map(p => withStock(promoProduct(p)));
  const CAT = { diffusers: 'Diffuser', oils: 'Fragrance Oil', home_car: 'Home & Car', aerosol: 'Aerosol' };
  res.json({
    success: true,
    results: rows.map(p => ({
      slug: p.slug, name: p.name,
      price: p.price != null ? Number(p.price) : null,
      image_url: p.image_url || '/images/placeholder.svg',
      category: CAT[p.category] || p.category,
    })),
  });
});

// Blog RSS feed (lib/blog-feed.js reads the posts in views/blog/)
const blogFeed = require('./lib/blog-feed');
app.get('/blog/feed.xml', (req, res) => {
  res.type('application/rss+xml').send(blogFeed.feedXml());
});

// Dynamic sitemap.xml (DB-driven)
app.get('/sitemap.xml', (req, res) => {
  const BASE = 'https://www.scentworld.ca';
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    ['/', '1.0', 'weekly'], ['/shop', '0.9', 'weekly'], ['/about.html', '0.8', 'monthly'],
    ['/commercial-scent-diffusers', '0.9', 'weekly'], ['/compare', '0.6', 'weekly'],
    ['/blog.html', '0.9', 'weekly'], ['/industries/', '0.9', 'monthly'],
    ['/industries/hotels.html', '0.8', 'monthly'], ['/industries/spas.html', '0.8', 'monthly'],
    ['/industries/restaurants.html', '0.8', 'monthly'],
    ['/blog/hotel-lobby-signature-scent.html', '0.7', 'monthly'],
    ['/blog/science-of-scent-marketing.html', '0.7', 'monthly'],
    ['/blog/choosing-spa-diffuser.html', '0.7', 'monthly'],
    ['/blog/restaurant-scent-marketing.html', '0.7', 'monthly'],
    ['/blog/office-workplace-fragrance.html', '0.7', 'monthly'],
    ['/blog/custom-signature-scent-guide.html', '0.7', 'monthly'],
    ['/shipping.html', '0.5', 'monthly'], ['/refund.html', '0.5', 'monthly'],
    ['/terms.html', '0.4', 'yearly'], ['/privacy-policy.html', '0.4', 'yearly'],
  ];
  for (const p of getActiveProducts()) urls.push([`/products/${p.slug}`, '0.8', 'weekly']);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(([loc, pri, freq]) =>
      `  <url><loc>${BASE}${loc}</loc><lastmod>${today}</lastmod><changefreq>${freq}</changefreq><priority>${pri}</priority></url>`
    ).join('\n') + '\n</urlset>';
  res.type('application/xml').send(xml);
});

const PAGE_VIEWS = {
  '/about': 'about',
  '/blog': 'blog',
  '/success': 'success',
  '/terms': 'terms',
  '/privacy-policy': 'privacy-policy',
  '/shipping': 'shipping',
  '/refund': 'refund',
  '/industries': 'industries/index',
  '/industries/hotels': 'industries/hotels',
  '/industries/spas': 'industries/spas',
  '/industries/restaurants': 'industries/restaurants',
  '/blog/hotel-lobby-signature-scent': 'blog/hotel-lobby-signature-scent',
  '/blog/science-of-scent-marketing': 'blog/science-of-scent-marketing',
  '/blog/choosing-spa-diffuser': 'blog/choosing-spa-diffuser',
  '/blog/restaurant-scent-marketing': 'blog/restaurant-scent-marketing',
  '/blog/office-workplace-fragrance': 'blog/office-workplace-fragrance',
  '/blog/custom-signature-scent-guide': 'blog/custom-signature-scent-guide',
};
for (const [route, view] of Object.entries(PAGE_VIEWS)) {
  const paths = route === '/' ? ['/'] : [route, route + '.html'];
  if (route === '/industries') paths.push('/industries/');
  if (route === '/blog') paths.push('/blog/');
  app.get(paths, (req, res) => res.render(view, { shipping: shippingRules() }));
}
app.get('/index.html', (req, res) => res.redirect(301, '/'));

// ═══════════════════════════════════════
// 404 HANDLER (must be last)
// ═══════════════════════════════════════
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, error: 'Not found' });
  }
  res.status(404).render('404');
});

// ═══════════════════════════════════════
// ERROR HANDLING + ALERTS
// ═══════════════════════════════════════
// Unexpected errors are logged and emailed to the ops inbox (ALERT_EMAIL, else
// BACKUP_EMAIL, else NOTIFY_EMAIL) — kept off the order/quote inbox. At most one
// email per distinct error per hour, so a crash loop can't flood the inbox.
const alertLastSent = new Map();
function alertError(where, err) {
  const detail = (err && err.stack) || String(err);
  console.error(`✖ ${where}:`, detail);
  const key = where + '|' + String((err && err.message) || err).slice(0, 200);
  const now = Date.now();
  if (alertLastSent.get(key) > now - 60 * 60 * 1000) return;
  alertLastSent.set(key, now);
  const to = process.env.ALERT_EMAIL || process.env.BACKUP_EMAIL || process.env.NOTIFY_EMAIL || 'hello@scentworld.ca';
  resendEmail(to, `[Scent World] Site error: ${where}`,
    `<pre style="font-family:monospace;white-space:pre-wrap">${escapeHtml(detail)}</pre>`, detail).catch(() => {});
}

// Last-resort Express error handler. Client errors (bad JSON, oversized body)
// keep their 4xx status and don't alert; anything else is a real fault.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) alertError(`${req.method} ${req.path}`, err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) {
    return res.status(status).json({ success: false, error: status >= 500 ? 'Something went wrong' : 'Bad request' });
  }
  res.status(status).send(status >= 500 ? 'Something went wrong on our side — please try again in a moment.' : 'Bad request');
});

process.on('unhandledRejection', err => alertError('unhandledRejection', err));
// After an uncaught exception the process state is unreliable: alert, give the
// email a moment to send, then exit so Railway restarts a clean instance.
process.on('uncaughtException', err => {
  alertError('uncaughtException', err);
  setTimeout(() => process.exit(1), 3000).unref();
});

// ═══════════════════════════════════════
// START SERVER
// ═══════════════════════════════════════

// Bind the port unless running under the test suite (NODE_ENV=test), which
// imports the app and listens on an ephemeral port itself. (A require.main
// check is not reliable: some launchers start node through a wrapper.)
// A short list of quick-sale items (one per oil bottle size + the gift set) is
// kept in the Stripe product catalogue for the in-person point-of-sale app
// (lib/stripe-catalog.js). It runs once per
// catalogue version when the live site starts, and on demand from the admin
// panel (Settings -> Stripe catalogue). A failure is logged + emailed and
// retried on the next start; it never affects the website itself.
// "State" = catalogue layout version + whether the scheduled sale is on. Stripe
// is re-synced whenever the saved state differs from the wanted one: after a
// deploy that changes the layout, when the sale starts, and when it ends.
const STRIPE_STATE_KEY = 'stripe_catalogue_state';
const stripeCatalogueState = () => 'v3|' + saleSettings(db).state;
function syncStripeCatalog() {
  const base = process.env.BASE_URL || 'https://www.scentworld.ca';
  const state = stripeCatalogueState();
  return syncStripeCatalogue(stripe, db, base).then(result => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(STRIPE_STATE_KEY, state);
    return result;
  });
}
const importInPerson = () => orderSource.importInPersonSales(stripe, db);
let stripeSyncRunning = false;
function syncStripeCatalogIfDue() {
  if (process.env.NODE_ENV !== 'production' || stripeSyncRunning) return;
  const saved = (db.prepare('SELECT value FROM settings WHERE key = ?').get(STRIPE_STATE_KEY) || {}).value;
  if (saved === stripeCatalogueState()) return;
  stripeSyncRunning = true;
  syncStripeCatalog()
    .then(r => {
      console.log('✅ Stripe catalogue synced:', JSON.stringify(r));
      // Tell the owner when sale prices switch on or off, or anything was skipped.
      if (r.saleApplied || r.saleRemoved || r.skipped.length || (saved && saved.split('|')[1] !== stripeCatalogueState().split('|')[1])) {
        sendNotification('Stripe prices updated',
          `Sale: ${r.sale}\nPrices now in Stripe: ${r.items.join(', ')}\n` +
          `Other products put on sale: ${r.saleApplied}; returned to regular price: ${r.saleRemoved}` +
          (r.skipped.length ? `\nNOT changed (check these in Stripe): ${r.skipped.join(', ')}` : ''));
      }
    })
    .catch(err => alertError('stripe-catalog', err))
    .finally(() => { stripeSyncRunning = false; });
}

if (process.env.NODE_ENV !== 'test') app.listen(PORT, () => {
  if (process.env.NODE_ENV === 'production' && !nodeIsPatched()) {
    alertError('node-runtime', new Error(`Node.js ${process.version} is older than the latest security release for its line — update .node-version / package.json engines.`));
  }
  console.log(`\n🌿 Scent World Canada`);
  console.log(`   Website:  http://localhost:${PORT}`);
  console.log(`   Admin:    http://localhost:${PORT}/admin/login.html`);
  console.log(`   API:      http://localhost:${PORT}/api/products\n`);
  scheduleDailyBackup();
  scheduleReviewRequests();
  scheduleShipmentRefresh(db);
  scheduleCampaignEmails(db);
  bookings.syncUpcoming(db).catch(e => console.error('Calendar sync failed:', e.message));
  if (process.env.NODE_ENV === 'production') backfillOrderDetails();
  syncStripeCatalogIfDue();
  setInterval(syncStripeCatalogIfDue, 15 * 60 * 1000).unref(); // picks up the sale start/end
  if (process.env.NODE_ENV === 'production') {
    // In-person card-reader sales taken in the Stripe app show up as orders ("In person (Stripe)").
    const pullInPerson = () => importInPerson().catch(e => console.error('In-person sales import failed:', e.message));
    pullInPerson();
    setInterval(pullInPerson, 15 * 60 * 1000).unref();
  }
});

module.exports = app;
module.exports.nodeIsPatched = nodeIsPatched;
