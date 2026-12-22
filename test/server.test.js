// End-to-end tests for the storefront. Run with: npm test
//
// Each run uses a throwaway data folder (fresh SQLite DB + uploads) and a
// throwaway admin account, so it never touches ./data or real credentials.
// Env is set BEFORE requiring the app; dotenv never overrides existing vars,
// and RESEND_API_KEY='' keeps the order/notification emails from sending.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Fake Stripe API: records checkout-session requests and answers like Stripe.
const http = require('http');
const stripeCalls = [];
// In-memory Stripe product catalogue for the oil sync (lib/stripe-catalog.js).
const fakeProducts = new Map(), fakePrices = new Map();
function fakeCatalogue(method, url, params) {
  const u = new URL(url, 'http://x');
  // flat fields + metadata[key] -> { metadata: { key } }
  const obj = () => {
    const o = {};
    for (const [k, v] of params) {
      const m = /^metadata\[(.+)\]$/.exec(k);
      if (m) (o.metadata = o.metadata || {})[m[1]] = v;
      else if (!k.includes('[')) o[k] = v;
    }
    return o;
  };
  const patch = target => {
    const o = obj();
    if ('active' in o) o.active = o.active === 'true';
    return Object.assign(target, o);
  };
  let m;
  if ((m = /^\/v1\/products\/([^/]+)$/.exec(u.pathname))) {
    const p = fakeProducts.get(m[1]);
    if (!p) return { status: 404, body: { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such product' } } };
    if (method === 'POST') patch(p);
    return { body: p };
  }
  if (u.pathname === '/v1/products') {
    if (method === 'POST') {
      const p = { object: 'product', active: true, default_price: null, ...obj() };
      fakeProducts.set(p.id, p);
      return { body: p };
    }
    return { body: { object: 'list', has_more: false, data: [...fakeProducts.values()].filter(p => p.active) } };
  }
  if ((m = /^\/v1\/prices\/([^/]+)$/.exec(u.pathname))) {
    const pr = fakePrices.get(m[1]);
    if (method === 'POST') {
      // like Stripe: a product's default price cannot be archived
      if (params.get('active') === 'false' && fakeProducts.get(pr.product)?.default_price === pr.id) {
        return { status: 400, body: { error: { type: 'invalid_request_error', message: 'This price cannot be archived because it is the default price of its product.' } } };
      }
      patch(pr);
    }
    return { body: pr };
  }
  if (u.pathname === '/v1/prices') {
    if (method === 'POST') {
      const pr = { object: 'price', id: 'price_' + (fakePrices.size + 1), type: 'one_time', active: true, metadata: {}, ...obj(), unit_amount: Number(params.get('unit_amount')) };
      fakePrices.set(pr.id, pr);
      return { body: pr };
    }
    const product = u.searchParams.get('product'), onlyActive = u.searchParams.get('active') === 'true';
    return { body: { object: 'list', has_more: false, data: [...fakePrices.values()].filter(x => x.product === product && (!onlyActive || x.active)) } };
  }
  return null;
}
let stripeTaxOff = false; // simulate Stripe Tax being deactivated on the account
const fakeStripe = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const params = new URLSearchParams(body);
    stripeCalls.push({ path: req.url, params });
    res.setHeader('Content-Type', 'application/json');
    if (stripeTaxOff && params.get('automatic_tax[enabled]') === 'true') {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Stripe Tax has not been activated on your account.' } }));
    }
    // Stripe's metadata limits: 50 keys, 40-character names, 500-character values.
    const meta = [...params].map(([k, v]) => [/^metadata\[(.*)\]$/.exec(k)?.[1], v]).filter(([k]) => k !== undefined);
    if (meta.length > 50 || meta.some(([k, v]) => k.length > 40 || v.length > 500)) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Metadata values can have up to 500 characters.' } }));
    }
    const catalogue = fakeCatalogue(req.method, req.url, params);
    if (catalogue) { res.statusCode = catalogue.status || 200; return res.end(JSON.stringify(catalogue.body)); }
    res.end(JSON.stringify({ id: 'cs_test_fake', object: 'checkout.session', url: 'https://checkout.stripe.com/c/pay/cs_test_fake' }));
  });
}).listen(0);
const STRIPE_API_URL = 'http://127.0.0.1:' + fakeStripe.address().port;

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-test-'));
const ADMIN_EMAIL = 'test-admin@example.com';
const ADMIN_PASSWORD = 'test-only-password-123';
const WEBHOOK_SECRET = 'whsec_test_secret';
Object.assign(process.env, {
  DATA_DIR,
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ADMIN_PATH: 'admin',
  SESSION_SECRET: 'test-session-secret',
  STRIPE_SECRET_KEY: 'sk_test_dummy',
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_API_URL,
  RESEND_API_KEY: '',
  NODE_ENV: 'test',
  PROMO_NOW: '2026-10-20T12:00:00-03:00', // regular prices (lib/promo.js); campaign tests move it
});

const quiet = console.log;
console.log = () => {}; // setup/seed chatter
require('../setup');      // seeds products + creates the throwaway admin
const app = require('../server');
console.log = quiet;
const db = require('../database');
const stripe = require('stripe')('sk_test_dummy');

let server, BASE;
before(async () => {
  await new Promise(r => { server = app.listen(0, r); });
  BASE = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fakeStripe.close();
  db.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const get = (p, opts = {}) => fetch(BASE + p, opts);
const postJson = (p, body, headers = {}) => fetch(BASE + p, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
});

// ── Pages ──────────────────────────────────────────────
test('main pages render', async () => {
  for (const p of ['/', '/shop', '/products/s20', '/compare', '/track', '/wishlist', '/about', '/sitemap.xml', '/catalog.csv']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
  }
  assert.equal((await get('/products/does-not-exist')).status, 404);
});

test('SEO: commercial diffusers page, llms.txt, honest homepage schema', async () => {
  const jsonLd = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map(m => JSON.parse(m[1]));

  // Commercial page: live diffusers over 500 sq ft, smallest first, valid FAQ + list data
  const r = await get('/commercial-scent-diffusers');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
  assert.ok(html.includes('<link rel="canonical" href="https://www.scentworld.ca/commercial-scent-diffusers">'));
  assert.ok(html.includes('href="/products/s200"') && html.includes('href="/products/s300"'));
  assert.ok(!html.includes('href="/products/l100"'), 'hidden products stay off the page');
  assert.ok(html.indexOf('href="/products/s30"') < html.indexOf('href="/products/s300"'), 'smallest first');
  const data = jsonLd(html);
  const list = data.find(d => d['@type'] === 'CollectionPage').mainEntity.itemListElement;
  assert.ok(list.length >= 3 && list.every(i => i.url.startsWith('https://www.scentworld.ca/products/')));
  const faq = data.find(d => d['@type'] === 'FAQPage').mainEntity;
  for (const q of faq) assert.ok(html.includes(q.name.replace(/'/g, '&#39;')), 'FAQ markup matches visible text: ' + q.name);
  assert.ok(faq.some(q => q.name.includes('HVAC')));

  // Linked from the nav and listed in the sitemap
  assert.ok((await (await get('/shop')).text()).includes('href="/commercial-scent-diffusers"'));
  const sitemap = await (await get('/sitemap.xml')).text();
  assert.ok(sitemap.includes('/commercial-scent-diffusers</loc>') && sitemap.includes('/compare</loc>'));

  // llms.txt
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get('content-type'), /text\/plain/);
  assert.ok((await llms.text()).startsWith('# Scent World Canada'));

  // Homepage: no hidden rating/review markup, no retired search box, one h1
  const home = await (await get('/')).text();
  const homeData = jsonLd(home);
  const biz = homeData.find(d => d['@type'] === 'LocalBusiness');
  assert.ok(biz && !('aggregateRating' in biz) && !('review' in biz));
  assert.ok(!homeData.some(d => d.potentialAction));
  assert.equal((home.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
  assert.ok(home.includes('<title>Scent Diffusers &amp; Fragrance Oils | Scent World Canada</title>'));
  assert.ok(biz.alternateName.includes('ScentWorld'));
});

test('SEO quick wins: per-product search title/description, admin edits win, blank falls back', async () => {
  const titleOf = html => (html.match(/<title>([^<]*)<\/title>/) || [])[1];
  const descOf = html => (html.match(/<meta name="description" content="([^"]*)"/) || [])[1];

  const s200 = await (await get('/products/s200')).text();
  assert.equal(titleOf(s200), 'S200 Commercial Scent Diffuser | Scent World Canada');
  assert.ok(descOf(s200).startsWith('S200 commercial scent diffuser for 3,000-4,000 sq ft'));
  assert.ok(s200.includes('href="/commercial-scent-diffusers"'), 'links to the commercial page');
  assert.equal(titleOf(await (await get('/products/oud')).text()), 'Oud Oil Canada: Diffuser Fragrance Oil | Scent World Canada');
  assert.equal(titleOf(await (await get('/products/white-tea')).text()), 'White Tea Oil: Diffuser Fragrance Oil | Scent World Canada');
  // Products without one keep the old pattern
  const vienna = await (await get('/products/vienna')).text();
  assert.equal(titleOf(vienna), 'Vienna Oil | Scent World Canada');
  assert.ok(descOf(vienna).endsWith('Ships from Halifax. Free shipping over $150 CAD across Canada.'));

  // Admin: an update without the SEO fields leaves them alone; sending them changes them
  const row = db.prepare("SELECT * FROM products WHERE slug = 'vienna'").get();
  const cookie = await login();
  const put = body => fetch(BASE + `/api/admin/products/${row.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE }, body: JSON.stringify(body) });
  const base = { ...row, gallery_images: JSON.parse(row.gallery_images || '[]'), featured: !!row.featured, active: !!row.active };
  delete base.seo_title; delete base.seo_description;
  assert.equal((await put({ ...base, seo_title: 'Vienna Diffuser Oil | Scent World Canada', seo_description: '  ' })).status, 200);
  assert.equal(titleOf(await (await get('/products/vienna')).text()), 'Vienna Diffuser Oil | Scent World Canada');
  assert.equal((await put(base)).status, 200);
  assert.equal(db.prepare('SELECT seo_title FROM products WHERE id = ?').get(row.id).seo_title, 'Vienna Diffuser Oil | Scent World Canada');
  assert.equal(db.prepare('SELECT seo_description FROM products WHERE id = ?').get(row.id).seo_description, null, 'blank saves as empty');
  await put({ ...base, seo_title: '', seo_description: '' });
  assert.equal(titleOf(await (await get('/products/vienna')).text()), 'Vienna Oil | Scent World Canada');
});

test('SEO technical: headings never skip a level, snippets fit, /shop lists its products', async () => {
  const titleOf = html => (html.match(/<title>([^<]*)<\/title>/) || [])[1];
  const descOf = html => (html.match(/<meta name="description" content="([^"]*)"/) || [])[1];
  // Heading levels must step down one at a time (h2 -> h4 is a skip), across
  // every sitemap page plus /shop variants.
  const sitemap = await (await get('/sitemap.xml')).text();
  const paths = [...sitemap.matchAll(/<loc>https:\/\/www\.scentworld\.ca([^<]*)<\/loc>/g)].map(m => m[1]);
  assert.ok(paths.length > 40);
  for (const p of [...paths, '/shop?filter=oils', '/track', '/wishlist']) {
    const html = (await (await get(p)).text()).replace(/<script[\s\S]*?<\/script>/g, '');
    let prev = 0;
    for (const m of html.matchAll(/<h([1-6])[\s>]/g)) {
      const lvl = +m[1];
      assert.ok(prev === 0 || lvl <= prev + 1, `${p}: h${prev} -> h${lvl}`);
      prev = lvl;
    }
    const t = titleOf(html), d = descOf(html);
    assert.ok(t && t.replace(/&amp;/g, '&').length <= 60, `${p} title ${t && t.length}: ${t}`);
    if (!p.startsWith('/track') && !p.startsWith('/wishlist')) assert.ok(d && d.length <= 160, `${p} description ${d && d.length}`);
  }
  const shop = await (await get('/shop')).text();
  const list = [...shop.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]))
    .find(d => d['@type'] === 'CollectionPage').mainEntity;
  assert.ok(list.numberOfItems > 30 && list.itemListElement.every(i => i.url.includes('/products/')));
  assert.ok(!(await (await get('/search?q=oud')).text()).includes('"CollectionPage"'), 'search results stay unmarked');
});

test('GEO: llms.txt uses markdown links, homepage dateModified + video data, blog RSS feed', async () => {
  const llms = await (await get('/llms.txt')).text();
  const links = [...llms.matchAll(/\[[^\]]+\]\((https:\/\/www\.scentworld\.ca[^)]*)\)/g)].map(m => m[1]);
  assert.ok(links.length >= 15, `llms.txt markdown links: ${links.length}`);
  assert.ok(!/^- [^[]*: https?:\/\//m.test(llms), 'no bare-URL list items left');

  const home = await (await get('/')).text();
  const data = [...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  const page = data.find(d => d['@type'] === 'WebPage');
  assert.match(page.dateModified, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(page.dateModified >= '2026-11-16');
  assert.ok(home.includes(`<meta property="article:modified_time" content="${page.dateModified}">`));
  // One top-level VideoObject per reel video (not nested in a list)
  const videos = data.filter(d => d['@type'] === 'VideoObject');
  const reelCount = (home.match(/class="reel-card/g) || []).length;
  assert.ok(reelCount > 0 && videos.length === reelCount, `videos ${videos.length} vs reel cards ${reelCount}`);
  for (const item of videos) {
    assert.equal(item['@context'], 'https://schema.org');
    assert.ok(item.name && item.description && item.uploadDate && item.thumbnailUrl.startsWith('https://') && item.contentUrl.endsWith('.mp4'));
    assert.equal((await get(item.contentUrl.replace('https://www.scentworld.ca', ''), { method: 'HEAD' })).status, 200, item.contentUrl);
  }
  assert.ok(home.includes('type="application/rss+xml"'));

  const r = await get('/blog/feed.xml');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /rss\+xml/);
  const feed = await r.text();
  const items = [...feed.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>[\s\S]*?<\/item>/g)].map(m => m[1]);
  assert.equal(items.length, 6);
  for (const u of items) assert.equal((await get(u.replace('https://www.scentworld.ca', ''))).status, 200, u);
  assert.ok(!feed.includes('&amp;amp;'), 'no double escaping');
});

test('homepage copy: plain-facts opening, FAQ data matches the visible answers, prices match the catalogue', async () => {
  const home = await (await get('/')).text();
  const visible = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
  // Opening paragraph says what the business is, where, and the live price floor
  const hp = visible((home.match(/<p class="hp">([\s\S]*?)<\/p>/) || [])[1] || '');
  assert.match(hp, /^Scent World Canada sells scent diffusers and fragrance oils from Halifax, Nova Scotia/);
  const diffusers = db.prepare("SELECT * FROM products WHERE active = 1 AND category = 'diffusers'").all();
  const cheapest = Math.min(...diffusers.map(d => d.price));
  assert.ok(hp.includes(`$${cheapest.toLocaleString('en-CA')} CAD`), hp);

  const faq = [...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]))
    .find(d => d['@type'] === 'FAQPage').mainEntity;
  const answers = [...home.matchAll(/<div class="faq-a-inner">([\s\S]*?)<\/div><\/div>/g)].map(m => visible(m[1]));
  assert.equal(faq.length, answers.length);
  faq.forEach((q, i) => assert.equal(q.acceptedAnswer.text, answers[i], q.name));
  const cost = faq.find(q => q.name === 'How much does a commercial scent diffuser cost?').acceptedAnswer.text;
  for (const d of diffusers) if (/sq\s*ft/.test(d.spec_coverage || d.coverage || '')) {
    const short = d.name.replace(/\s+(Commercial|Nano)?\s*Diffuser$/i, '');
    assert.ok(cost.includes(`The ${short} is $${Number(d.price).toLocaleString('en-CA')}`), d.name);
  }
  // Keep "diffuser" under 2.5% of the page's words (GEO Optimizer's keyword-stuffing line)
  const words = visible(home.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/g, ' ')).toLowerCase().match(/\b\p{L}{4,}\b/gu);
  const share = words.filter(w => w === 'diffuser').length / words.length;
  assert.ok(share < 0.025, `"diffuser" is ${(share * 100).toFixed(2)}% of words`);
  assert.ok(faq.some(q => q.name.includes('HVAC')));
  // Fragrance count is the live number of oils (owner: 29 now, more later), not a fixed "150+"
  const oils = db.prepare("SELECT COUNT(*) AS n FROM products WHERE active = 1 AND category = 'oils'").get().n;
  assert.ok(home.includes(`<div class="an">${oils}</div><div class="al">Fragrances</div>`));
  assert.ok(!home.includes('150+'));
  // Bottle life: about one month per device, with each device's own bottle size
  const bottle = faq.find(q => q.name === 'How long does a bottle of fragrance oil last?').acceptedAnswer.text;
  assert.match(bottle, /^About one month\./);
  assert.ok(bottle.includes('the S20 holds 100 ml') && bottle.includes('the S300 holds 800 ml') && !bottle.includes('30 to 60'), bottle);
});

test('product structured data: one priced variant per size (ids match the feed) + shipping that matches checkout', async () => {
  const ld = async slug => {
    const html = await (await get('/products/' + slug)).text();
    const blocks = html.split('<script type="application/ld+json">').slice(1).map(b => JSON.parse(b.split('</script>')[0]));
    return blocks.find(b => b['@type'] === 'Product' || b['@type'] === 'ProductGroup');
  };
  const oil = db.prepare("SELECT slug FROM products WHERE category = 'oils' AND active = 1 AND sizes IS NOT NULL LIMIT 1").get();
  const group = await ld(oil.slug);
  assert.equal(group['@type'], 'ProductGroup');
  assert.equal(group.productGroupID, oil.slug, 'group id = feed item_group_id');
  assert.ok(!group.offers && group.hasVariant.length > 1, 'no price-less top-level product');
  const feed = await (await get('/catalog.csv')).text();
  for (const v of group.hasVariant) {
    assert.equal(v['@type'], 'Product');
    assert.ok(feed.includes(`"${v.sku}",`), `variant sku ${v.sku} is a feed id`);
    assert.equal(v.offers['@type'], 'Offer');
    assert.ok(Number(v.offers.price) > 0);
    const expected = Number(v.offers.price) < 150 ? '12.99' : '0.00';
    assert.equal(v.offers.shippingDetails.shippingRate.value, expected, `shipping for ${v.offers.price}`);
  }
  const s200 = await ld('s200'); // single price, $899 -> ships free
  assert.equal(s200['@type'], 'Product');
  assert.equal(s200.sku, 's200');
  assert.equal(s200.offers.shippingDetails.shippingRate.value, '0.00');
});

test('product videos: gallery video + VideoObject, homepage reel, cached range-served files', async () => {
  const { productVideos } = require('../lib/videos');
  assert.ok(productVideos.s20 && productVideos.s20.loop === '/videos/s20-loop.mp4', 'videos found by filename');

  const s20 = await (await get('/products/s20')).text();
  assert.ok(s20.includes('id="mainVideo" src="/videos/s20.mp4"'), 'gallery video');
  assert.ok(s20.includes('"@type":"VideoObject"'), 'video structured data');
  const oil = db.prepare("SELECT slug FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
  assert.ok(!(await (await get('/products/' + oil.slug)).text()).includes('id="mainVideo"'), 'no video, no player');

  const home = await (await get('/')).text();
  assert.ok(home.includes('id="in-action"') && home.includes('data-src="/videos/s20-loop.mp4"'), 'homepage reel');
  assert.ok(home.includes('/js/video-fx.js'), 'card hover script');

  const r = await get('/videos/s20-loop.mp4', { headers: { Range: 'bytes=0-99' } });
  assert.equal(r.status, 206, 'range requests (needed by Safari/iOS)');
  assert.equal(r.headers.get('content-type'), 'video/mp4');
  assert.match(r.headers.get('cache-control'), /max-age=2592000/);
});

test('hidden products answer 410 Gone with a link to their category; robots skips the API', async () => {
  // l100 is a hidden (not deleted) diffuser. 410 makes Google drop it instead
  // of flagging a redirect to the price-less shop list as "missing price".
  const r = await get('/products/l100', { redirect: 'manual' });
  assert.equal(r.status, 410);
  const html = await r.text();
  assert.ok(html.includes('is no longer available') && html.includes('href="/shop?filter=diffusers"'));
  assert.ok(html.includes('noindex') && !html.includes('application/ld+json'), 'no product data for Google');
  // aerosols have no live products left, so the link is the whole shop
  assert.ok((await (await get('/products/aerosol-gold')).text()).includes('href="/shop" class="btn btn-primary"'));
  assert.equal((await get('/products/no-such-thing')).status, 404);
  assert.ok((await (await get('/robots.txt')).text()).includes('Disallow: /api/'));
});

test('security headers and a CSP that allows GA4 + Google Ads collection', async () => {
  const r = await get('/');
  const csp = r.headers.get('content-security-policy');
  for (const host of ['https://analytics.google.com', 'https://*.google-analytics.com', 'https://www.google.com', 'https://ad.doubleclick.net']) {
    assert.ok(csp.includes(host), `connect-src should allow ${host}`);
  }
  assert.ok(!csp.includes('unsafe-eval'), 'no eval allowed in scripts');
  assert.match(r.headers.get('strict-transport-security'), /max-age=/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('HTML is gzip-compressed; images get a long cache header', async () => {
  const http = require('http');
  const { port } = server.address();
  const enc = await new Promise((resolve, reject) => {
    http.get({ port, path: '/', headers: { 'Accept-Encoding': 'gzip' } }, res => {
      res.resume(); resolve(res.headers['content-encoding']);
    }).on('error', reject);
  });
  assert.equal(enc, 'gzip');
  const img = await get('/images/products/oil-main.webp');
  assert.equal(img.status, 200);
  assert.match(img.headers.get('cache-control'), /max-age=2592000/);
});

test('product images are WebP and all resolve', async () => {
  const { products } = await (await get('/api/products')).json();
  assert.ok(products.length > 10);
  for (const p of products) {
    if (!p.image_url) continue;
    assert.equal((await get(p.image_url, { method: 'HEAD' })).status, 200, p.image_url);
  }
  const oil = products.find(p => p.category === 'oils');
  assert.match(oil.image_url, /\.webp$/);
});

test('size finder shows a size group only when it has active products', async () => {
  // 3,000-5,000 sq ft units: s200 (3,000–4,000), s300 and l200 (4,000–5,000)
  const commercial = ['s200', 's300', 'l200'];
  const setActive = v => commercial.forEach(slug => db.prepare('UPDATE products SET active = ? WHERE slug = ?').run(v, slug));
  const tile = async () => (await (await get('/')).text()).includes('/shop?size=commercial');
  try {
    setActive(0);
    assert.equal(await tile(), false, 'no commercial products -> no empty tile');
    assert.ok(!(await (await get('/shop')).text()).includes('value="commercial"'), 'shop filter option hidden too');
    setActive(1);
    assert.equal(await tile(), true, 'tile comes back when re-activated');
  } finally {
    setActive(0);
    db.prepare("UPDATE products SET active = 1 WHERE slug IN ('s200', 's300')").run();
  }
  assert.ok((await (await get('/')).text()).includes('/shop?size=small'));
});

test('October 2026 catalogue: 29 oils in five collections, S100 + S300 on sale', async () => {
  const { COLLECTIONS, OIL_LINEUP } = require('../lib/collections');
  const oils = db.prepare("SELECT slug, collection FROM products WHERE category = 'oils' AND active = 1 ORDER BY sort_order").all();
  assert.equal(oils.length, 29);
  assert.deepEqual(oils.map(o => o.slug), Object.values(OIL_LINEUP).flat(), 'sheet order, grouped by collection');
  assert.ok(oils.every(o => COLLECTIONS[o.collection]), 'every oil has a collection');
  assert.equal(db.prepare("SELECT count(*) c FROM products WHERE category = 'oils' AND active = 1 AND (full_desc IS NULL OR full_desc = '')").get().c, 0, 'no oil without a description');

  const shop = await (await get('/shop')).text();
  assert.ok(shop.includes('id="collBar"') && shop.includes('data-collection="hotel"'), 'collection filter');
  assert.ok(shop.includes('Hotel Collection') && shop.includes('The Business Collection'));
  assert.ok(!shop.includes('/products/juniper'), 'retired oils are not listed');
  assert.equal((await get('/products/juniper', { redirect: 'manual' })).status, 410, 'retired oil pages are gone');
  assert.ok((await (await get('/products/white-tea')).text()).includes('/shop?collection=hotel'));

  const diffusers = db.prepare("SELECT slug, price FROM products WHERE category = 'diffusers' AND active = 1 ORDER BY sort_order").all();
  assert.deepEqual(diffusers.map(d => d.slug), ['s20', 's30', 's100', 's200', 's300']);
  assert.equal(diffusers.find(d => d.slug === 's100').price, 699);
  assert.equal(diffusers.find(d => d.slug === 's300').price, 1199);
  const s300 = await (await get('/products/s300')).text();
  assert.ok(s300.includes('800 ml') && s300.includes('4,000–5,000 sq ft'));
});

test('product feed has variant grouping and well-formed rows', async () => {
  const lines = (await (await get('/catalog.csv')).text()).trim().split('\n');
  const cols = l => { let n = 1, q = false; for (const c of l) { if (c === '"') q = !q; else if (c === ',' && !q) n++; } return n; };
  assert.ok(lines[0].includes('item_group_id'));
  const width = cols(lines[0]);
  for (const l of lines.slice(1)) assert.equal(cols(l), width, l.slice(0, 60));
});

// ── Stripe webhook → order recording ───────────────────
function signedWebhook(session) {
  const payload = JSON.stringify({ id: 'evt_test', type: 'checkout.session.completed', data: { object: session } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return fetch(BASE + '/api/stripe/webhook', {
    method: 'POST', body: payload,
    headers: { 'Content-Type': 'application/json', 'stripe-signature': header },
  });
}
const paidSession = id => ({
  id, payment_status: 'paid', amount_subtotal: 19900, amount_total: 22686,
  total_details: { amount_tax: 2786, amount_shipping: 0, amount_discount: 0 },
  payment_intent: 'pi_test_123',
  customer_details: { email: 'buyer@example.com', name: 'Test Buyer', phone: '+19025550123' },
  // Stripe API 2025-03-31+ shape (the site's version): address under collected_information
  collected_information: { shipping_details: { name: 'Test Buyer', address: { line1: '1 Test St', line2: 'Unit 4', city: 'Halifax', state: 'NS', postal_code: 'B3H 0A1', country: 'CA' } } },
  metadata: { items: JSON.stringify([{ id: 1, qty: 1 }]) },
});

test('health check answers and bad JSON gets a clean 400 (no crash, no alert)', async () => {
  const h = await get('/healthz');
  assert.equal(h.status, 200);
  assert.equal((await h.json()).ok, true);
  const r = await fetch(BASE + '/api/subscribe', { method: 'POST', body: '{not json', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).success, false);
  assert.equal((await get('/healthz')).status, 200, 'server still up');
});

test('checkout sends Stripe a valid session: real prices, shipping option, no invalid params', async () => {
  const oil = db.prepare("SELECT id, sizes FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
  const ml500 = JSON.parse(oil.sizes).find(s => s.label === '500ml');
  const r = await postJson('/api/checkout', { items: [{ id: oil.id, quantity: 2, size: '500ml' }] });
  const data = await r.json();
  assert.equal(r.status, 200, JSON.stringify(data));
  assert.ok(data.url.startsWith('https://checkout.stripe.com/'), data.url);
  const call = stripeCalls.find(c => c.path === '/v1/checkout/sessions');
  assert.ok(call, 'a checkout session was requested');
  const p = call.params;
  const keys = [...p.keys()];
  // automatic_payment_methods is a PaymentIntents option; Checkout rejects it.
  assert.ok(!keys.some(k => k.startsWith('automatic_payment_methods')), 'no invalid params');
  assert.equal(p.get('mode'), 'payment');
  assert.equal(p.get('line_items[0][price_data][currency]'), 'cad');
  assert.equal(p.get('line_items[0][price_data][unit_amount]'), String(ml500.price * 100), 'price comes from the server, not the cart');
  assert.equal(p.get('line_items[0][quantity]'), '2');
  assert.equal(p.get('shipping_options[0][shipping_rate_data][type]'), 'fixed_amount');
  assert.equal(p.get('allow_promotion_codes'), 'true');
  assert.equal(p.get('phone_number_collection[enabled]'), 'true', 'checkout asks for a phone number');
  assert.ok(p.get('success_url').includes('/success.html?session_id={CHECKOUT_SESSION_ID}'));
  // GST/HST: Stripe Tax on, prices and shipping are tax-exclusive
  assert.equal(p.get('automatic_tax[enabled]'), 'true');
  assert.equal(p.get('line_items[0][price_data][tax_behavior]'), 'exclusive');
  assert.equal(p.get('shipping_options[0][shipping_rate_data][tax_behavior]'), 'exclusive');
});

test('checkout still works (without tax) if Stripe Tax is switched off', async () => {
  const oil = db.prepare("SELECT id FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
  const before = stripeCalls.length;
  stripeTaxOff = true;
  try {
    const r = await postJson('/api/checkout', { items: [{ id: oil.id, quantity: 1, size: '500ml' }] });
    assert.equal(r.status, 200, 'customer can still check out');
    const calls = stripeCalls.slice(before);
    assert.equal(calls.length, 2, 'one rejected attempt, one retry');
    assert.equal(calls[1].params.get('automatic_tax[enabled]'), null, 'retry has no tax');
  } finally {
    stripeTaxOff = false;
  }
});

test('100 ml + 200 ml oils are sold out everywhere; 500 ml still sells', async () => {
  const oils = db.prepare("SELECT id, slug, sizes FROM products WHERE category = 'oils' AND active = 1").all();
  assert.ok(oils.length >= 29);
  for (const o of oils) {
    const by = Object.fromEntries(JSON.parse(o.sizes).map(s => [s.label, s]));
    assert.ok(by['100ml'].sold_out && by['200ml'].sold_out && !by['500ml'].sold_out, o.slug);
  }
  const oil = oils[0];
  // checkout refuses sold-out sizes; a size-less (old) cart line gets the 500 ml
  const no = await postJson('/api/checkout', { items: [{ id: oil.id, quantity: 1, size: '100ml' }] });
  assert.equal(no.status, 400);
  assert.match((await no.json()).error, /sold out/);
  const before = stripeCalls.length;
  assert.equal((await postJson('/api/checkout', { items: [{ id: oil.id, quantity: 1 }] })).status, 200);
  const call = stripeCalls.slice(before).find(c => c.path === '/v1/checkout/sessions');
  assert.match(call.params.get('line_items[0][price_data][product_data][name]'), /500ml$/);

  // product page: sizes marked sold out and disabled, 500 ml preselected
  const html = await (await get('/products/' + oil.slug)).text();
  assert.ok(/data-label="100ml"[^>]*disabled/.test(html) && /data-label="200ml"[^>]*disabled/.test(html));
  assert.ok(!/data-label="500ml"[^>]*disabled/.test(html));
  assert.ok(html.includes('id="sizeLabel">500ml<'));
  assert.ok(html.includes('"availability":"https://schema.org/OutOfStock"'));
  // shop + homepage one-click add the 500 ml
  assert.ok((await (await get('/shop')).text()).includes('"size":"500ml"'));
  assert.ok((await (await get('/')).text()).includes('"size":"500ml"'));
  // header search shows the in-stock price, not the sold-out 100 ml one
  const { results } = await (await get('/api/search?q=' + encodeURIComponent('oud'))).json();
  const oud = results.find(r => r.slug === 'oud');
  const oudPrice = JSON.parse(db.prepare("SELECT sizes FROM products WHERE slug = 'oud'").get().sizes).find(s => s.label === '500ml').price;
  assert.equal(oud.price, oudPrice);
  // Google feed: small sizes out of stock
  const feed = (await (await get('/catalog.csv')).text()).split('\n');
  assert.ok(feed.find(l => l.startsWith(`"${oil.slug}-100ml"`)).includes(',out of stock,'));
  assert.ok(feed.find(l => l.startsWith(`"${oil.slug}-500ml"`)).includes(',in stock,'));
});

test('webhook rejects unsigned requests', async () => {
  const r = await fetch(BASE + '/api/stripe/webhook', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
});

test('paid checkout webhook records exactly one order, even when replayed', async () => {
  const sid = 'cs_test_' + Date.now();
  assert.equal((await signedWebhook(paidSession(sid))).status, 200);
  assert.equal((await signedWebhook(paidSession(sid))).status, 200); // Stripe retries
  const rows = db.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').all(sid);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total, 226.86);
  assert.equal(rows[0].subtotal, 199);
  assert.equal(rows[0].tax, 27.86, 'HST recorded on the order');
  // everything needed to pack and ship
  assert.deepEqual(
    [rows[0].customer_phone, rows[0].shipping_line1, rows[0].shipping_line2, rows[0].shipping_city, rows[0].shipping_province, rows[0].shipping_postal, rows[0].stripe_payment_intent],
    ['+19025550123', '1 Test St', 'Unit 4', 'Halifax', 'NS', 'B3H 0A1', 'pi_test_123']);
  const { ownerOrderText } = require('../lib/order-emails');
  const mail = ownerOrderText(rows[0], db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(rows[0].id));
  for (const part of ['TO PACK', '1 × S20 Nano Diffuser', 'SHIP TO', '1 Test St', 'Unit 4', 'Halifax NS B3H 0A1', 'Phone: +19025550123', 'buyer@example.com', 'Total $226.86 CAD', 'dashboard.stripe.com/payments/pi_test_123']) {
    assert.ok(mail.includes(part), 'owner email has: ' + part);
  }
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(rows[0].id);
  assert.equal(items.length, 1);

  // verify endpoint (success page) returns the order + total for the Ads conversion
  const v = await (await get('/api/checkout/verify?session_id=' + sid)).json();
  assert.equal(v.paid, true);
  assert.equal(v.order_number, rows[0].order_number);
  assert.equal(v.total, 226.86);

  // order lookup needs number + matching email
  const ok = await postJson('/api/order-lookup', { order_number: rows[0].order_number, email: 'buyer@example.com' });
  assert.equal(ok.status, 200);
  const wrong = await postJson('/api/order-lookup', { order_number: rows[0].order_number, email: 'someone@else.com' });
  assert.equal(wrong.status, 404);
});

test('large carts check out and become complete orders (items split across metadata keys)', async () => {
  // One line per product, oils (500 ml) first, repeated if needed to reach the 50-line maximum.
  const products = db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY category = 'oils' DESC, id").all();
  const lines = Array.from({ length: 50 }, (_, i) => {
    const p = products[i % products.length];
    const size = p.sizes ? JSON.parse(p.sizes).filter(s => !s.sold_out).pop().label : undefined;
    // A product without sizes ignores whatever size the browser sends.
    return { id: p.id, quantity: (i % 3) + 1, size: size || 'x'.repeat(2000) };
  });

  for (const count of [20, 50]) {
    const before = stripeCalls.length;
    const r = await postJson('/api/checkout', { items: lines.slice(0, count) });
    assert.equal(r.status, 200, `${count} lines: ${await r.text()}`);
    const params = stripeCalls.slice(before).find(c => c.path === '/v1/checkout/sessions').params;
    const metadata = {};
    for (const [k, v] of params) {
      const m = /^metadata\[(.+)\]$/.exec(k);
      if (m) metadata[m[1]] = v;
    }
    assert.ok(metadata.items_2, 'items are split');

    // Pay it: every line must reach the order.
    const sid = `cs_test_big_${count}`;
    assert.equal((await signedWebhook({ ...paidSession(sid), metadata })).status, 200);
    const order = db.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').get(sid);
    const saved = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(order.id);
    assert.deepEqual(saved.map(i => [i.product_id, i.quantity, Math.round(i.unit_price * 100)]),
      lines.slice(0, count).map((l, i) => [l.id, l.quantity, Number(params.get(`line_items[${i}][price_data][unit_amount]`))]));
    assert.deepEqual(saved.map(i => i.product_name),
      saved.map((_, i) => params.get(`line_items[${i}][price_data][product_data][name]`)));
  }
});

test('sessions created before the split (single items key) still record their lines', async () => {
  const old = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, qty: i + 1 }));
  const sid = 'cs_test_old_format';
  await signedWebhook({ ...paidSession(sid), metadata: { items: JSON.stringify(old) } });
  const order = db.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').get(sid);
  const saved = db.prepare('SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY id').all(order.id);
  assert.deepEqual(saved.map(i => ({ id: i.product_id, qty: i.quantity })), old);
});

test('unpaid session does not create an order', async () => {
  const sid = 'cs_test_unpaid_' + Date.now();
  await signedWebhook({ ...paidSession(sid), payment_status: 'unpaid' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE stripe_session_id = ?').get(sid).n, 0);
});

test('verify endpoint requires a session id', async () => {
  assert.equal((await get('/api/checkout/verify')).status, 400);
});

// ── Admin image uploads (persist on the data volume) ───
async function login() {
  const r = await postJson('/api/admin/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  assert.equal(r.status, 200);
  return r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
}

test('admin routes reject anonymous requests', async () => {
  const r = await postJson('/api/admin/upload-image', { filename: 'x.png', data: 'AAAA' });
  assert.equal(r.status, 401);
  const bad = await postJson('/api/admin/login', { email: ADMIN_EMAIL, password: 'wrong' });
  assert.equal(bad.status, 401);
});

test('admin upload lands in the data volume, is served, listed and deletable', async () => {
  const cookie = await login();
  const png = fs.readFileSync(path.join(__dirname, '..', 'public', 'images', 'logo.png'));
  const up = await (await postJson('/api/admin/upload-image',
    { filename: 'Test Upload.png', mimetype: 'image/png', data: png.toString('base64') }, { Cookie: cookie })).json();
  assert.equal(up.success, true);
  assert.equal(up.filename, 'Test_Upload.png');
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'uploads', 'Test_Upload.png')), 'saved to DATA_DIR/uploads');
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'public', 'images', 'products', 'Test_Upload.png')), 'not in public/');
  assert.equal((await get(up.url)).status, 200);

  // name clash with a repo image gets a new name instead of shadowing it
  const clash = await (await postJson('/api/admin/upload-image',
    { filename: 'oil-main.webp', mimetype: 'image/png', data: png.toString('base64') }, { Cookie: cookie })).json();
  assert.equal(clash.filename, 'oil-main_1.webp');

  const list = await (await get('/api/admin/product-images', { headers: { Cookie: cookie } })).json();
  const names = list.images.map(i => i.name);
  assert.ok(names.includes('Test_Upload.png') && names.includes('oil-main.webp'), 'lists uploads + repo images');

  const del = await fetch(BASE + '/api/admin/product-images/Test_Upload.png', { method: 'DELETE', headers: { Cookie: cookie } });
  assert.equal(del.status, 200);
  assert.equal((await get(up.url)).status, 404);
  const delRepo = await fetch(BASE + '/api/admin/product-images/oil-main.webp', { method: 'DELETE', headers: { Cookie: cookie } });
  assert.equal(delRepo.status, 400, 'built-in images cannot be deleted from the panel');
});

test('admin API blocks cross-site requests but allows same-origin', async () => {
  const cookie = await login();
  const evil = await postJson('/api/admin/upload-image', { filename: 'x.png', data: 'AAAA' },
    { Cookie: cookie, Origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  const own = await fetch(BASE + '/api/admin/product-images/nope.png',
    { method: 'DELETE', headers: { Cookie: cookie, Origin: BASE } });
  assert.equal(own.status, 404, 'same-origin request passes the CSRF check');
  const login2 = await postJson('/api/admin/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }, { Origin: BASE });
  assert.equal(login2.status, 200, 'login from our own page still works');
  assert.match(login2.headers.getSetCookie().join(';'), /SameSite=Strict/i);
});

test('upload rejects non-images disguised with an image extension', async () => {
  const cookie = await login();
  const r = await postJson('/api/admin/upload-image',
    { filename: 'evil.png', data: Buffer.from('<script>alert(1)</script> padding').toString('base64') }, { Cookie: cookie });
  assert.equal(r.status, 400);
});


test('Stripe catalogue sync: Oil 100/200/500 ml + Gift Oil Set, idempotent, older layout archived', async () => {
  const { syncStripeCatalogue } = require('../lib/stripe-catalog');
  const api = new URL(STRIPE_API_URL);
  const fake = require('stripe')('sk_test_dummy', { host: api.hostname, port: api.port, protocol: 'http' });
  const run = () => syncStripeCatalogue(fake, db, 'https://www.scentworld.ca');
  const priceOf = id => [...fakePrices.values()].filter(x => x.product === id && x.active).map(x => x.unit_amount);

  // leftovers: an older one-product-per-oil item of ours, and a product the owner made by hand
  fakeProducts.set('sw-oil-white-tea', { id: 'sw-oil-white-tea', object: 'product', active: true, name: 'White Tea Oil' });
  fakeProducts.set('prod_handmade', { id: 'prod_handmade', object: 'product', active: true, name: 'S20' });

  const first = await run();
  assert.deepEqual(first.items, ['Oil 100 ml $49.00', 'Oil 200 ml $89.00', 'Oil 500 ml $189.00', 'Gift Oil Set $99.00']);
  assert.deepEqual([first.productsCreated, first.pricesCreated, first.productsArchived], [4, 4, 1]);
  assert.deepEqual(['sw-oil-100ml', 'sw-oil-200ml', 'sw-oil-500ml', 'sw-gift-oil-set'].map(priceOf), [[4900], [8900], [18900], [9900]]);
  const p100 = fakeProducts.get('sw-oil-100ml');
  assert.equal(p100.name, 'Oil 100 ml');
  assert.ok(!p100.description, 'no description');
  assert.ok([...fakePrices.values()].every(x => x.currency === 'cad' && x.tax_behavior === 'exclusive'));
  assert.equal(fakeProducts.get('sw-oil-white-tea').active, false, 'old per-oil product archived');
  assert.equal(fakeProducts.get('prod_handmade').active, true, 'hand-made Stripe products are never touched');
  // created last-to-first, so Stripe's newest-first list reads 100, 200, 500, gift set
  assert.deepEqual([...fakeProducts.keys()].slice(-4), ['sw-gift-oil-set', 'sw-oil-500ml', 'sw-oil-200ml', 'sw-oil-100ml']);

  const again = await run();
  assert.deepEqual([again.productsCreated, again.pricesCreated, again.pricesArchived, again.productsArchived], [0, 0, 0, 0], 'second run changes nothing');

  // a site-wide price change (most oils now $55 for 100 ml) makes a new price and archives the old
  const saved = db.prepare("SELECT id, sizes FROM products WHERE category = 'oils' AND active = 1").all();
  try {
    for (const r of saved) db.prepare('UPDATE products SET sizes = ? WHERE id = ?').run(r.sizes.replace('"100ml","price":49', '"100ml","price":55'), r.id);
    const third = await run();
    assert.deepEqual([third.pricesCreated, third.pricesArchived], [1, 1]);
    assert.deepEqual(priceOf('sw-oil-100ml'), [5500]);
  } finally {
    for (const r of saved) db.prepare('UPDATE products SET sizes = ? WHERE id = ?').run(r.sizes, r.id);
  }
});

test('in-person Stripe sale follows the campaign calendar: 25% off Nov 4-9 (Halifax time), then back to regular', async () => {
  const { syncStripeCatalogue, saleSettings } = require('../lib/stripe-catalog');
  const api = new URL(STRIPE_API_URL);
  const fake = require('stripe')('sk_test_dummy', { host: api.hostname, port: api.port, protocol: 'http' });
  const at = iso => new Date(iso);
  const run = iso => syncStripeCatalogue(fake, db, 'https://www.scentworld.ca', at(iso));
  const active = id => [...fakePrices.values()].filter(x => x.product === id && x.active).map(x => x.unit_amount);

  // November sale: 25%, 2026-11-04 .. 2026-11-09 inclusive, Halifax time (UTC-4 after Nov 1)
  assert.deepEqual([saleSettings(db, at('2026-11-03T23:59:00-04:00')).active, saleSettings(db, at('2026-11-04T00:01:00-04:00')).active], [false, true]);
  assert.deepEqual([saleSettings(db, at('2026-11-09T23:59:00-04:00')).active, saleSettings(db, at('2026-11-10T00:01:00-04:00')).active], [true, false]);
  assert.equal(saleSettings(db, at('2026-11-08T12:00:00-04:00')).active, true, 'the old Nov 7 end date no longer cuts the sale short');
  assert.equal(saleSettings(db, at('2026-11-05T12:00:00-04:00')).state, 'campaign:november:2026-11-04:2026-11-09');

  // a product the owner made by hand: S300 at $1,199.00
  fakeProducts.clear(); fakePrices.clear();
  fakePrices.set('price_s300', { id: 'price_s300', object: 'price', type: 'one_time', product: 'prod_s300', active: true, currency: 'cad', unit_amount: 119900, tax_behavior: 'exclusive', metadata: {} });
  fakeProducts.set('prod_s300', { id: 'prod_s300', object: 'product', active: true, name: 'S300', default_price: 'price_s300' });

  const before = await run('2026-10-20T12:00:00-03:00');
  assert.equal(before.sale, 'off');
  assert.deepEqual([active('sw-oil-100ml'), active('prod_s300')], [[4900], [119900]], 'regular prices before the sale');

  const during = await run('2026-11-05T12:00:00-04:00');
  assert.equal(during.sale, 'november until 2026-11-09');
  assert.deepEqual(during.items, ['Oil 100 ml $36.75', 'Oil 200 ml $66.75', 'Oil 500 ml $141.75', 'Gift Oil Set $74.25']);
  assert.deepEqual([active('sw-oil-100ml'), active('sw-gift-oil-set'), active('prod_s300')], [[3675], [7425], [89925]], 'exactly one (discounted) active price per product');
  assert.equal(during.saleApplied, 1);
  assert.equal(fakeProducts.get('prod_s300').default_price !== 'price_s300', true);
  assert.equal(fakePrices.get('price_s300').active, false, 'regular price is parked, not deleted');

  const again = await run('2026-11-06T09:00:00-04:00');
  assert.deepEqual([again.pricesCreated, again.pricesArchived, again.saleApplied, again.saleRemoved], [0, 0, 0, 0], 'no churn while the sale runs');

  const after = await run('2026-11-10T08:00:00-04:00');
  assert.equal(after.sale, 'off');
  assert.equal(after.saleRemoved, 1);
  assert.deepEqual([active('sw-oil-100ml'), active('sw-gift-oil-set'), active('prod_s300')], [[4900], [9900], [119900]], 'regular prices are back');
  assert.equal(fakeProducts.get('prod_s300').default_price, 'price_s300', 'the original price object is restored');
  assert.equal(after.pricesCreated, 0, 'old regular prices are re-used, not duplicated');

  // Christmas: 15% / 20% by product, straight after Black Friday's 25%
  fakePrices.set('price_s100', { id: 'price_s100', object: 'price', type: 'one_time', product: 'prod_s100', active: true, currency: 'cad', unit_amount: 69900, tax_behavior: 'exclusive', metadata: {} });
  fakeProducts.set('prod_s100', { id: 'prod_s100', object: 'product', active: true, name: 'S100', default_price: 'price_s100' });
  await run('2026-11-30T12:00:00-04:00');
  assert.deepEqual([active('prod_s300'), active('prod_s100'), active('sw-gift-oil-set')], [[89925], [52425], [7425]], 'Black Friday: 25% off');
  const xmas = await run('2026-12-01T00:20:00-04:00');
  assert.deepEqual(xmas.items, ['Oil 100 ml $39.20', 'Oil 200 ml $71.20', 'Oil 500 ml $151.20', 'Gift Oil Set $84.15']);
  assert.deepEqual([active('prod_s300'), active('prod_s100')], [[101915], [55920]], 'Christmas: S300 15%, S100 20%');
  await run('2026-12-25T09:00:00-04:00');
  assert.deepEqual([active('prod_s300'), active('prod_s100'), active('sw-gift-oil-set')], [[119900], [69900], [9900]], 'regular after Christmas');
  assert.equal(fakeProducts.get('prod_s100').default_price, 'price_s100');

  // between campaigns the manual sale from admin Settings still works, and an empty percentage cancels it
  const get = k => db.prepare('SELECT value FROM settings WHERE key = ?').get(k).value;
  const saved = ['sale_percent', 'sale_start', 'sale_end'].map(k => [k, get(k)]);
  const set = (k, v) => db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k);
  try {
    set('sale_percent', '10'); set('sale_start', '2026-11-15'); set('sale_end', '2026-11-16');
    assert.equal(saleSettings(db, at('2026-11-15T12:00:00-04:00')).state, 'sale:10:2026-11-15:2026-11-16');
    set('sale_percent', '');
    assert.equal(saleSettings(db, at('2026-11-15T12:00:00-04:00')).active, false);
  } finally {
    for (const [k, v] of saved) set(k, v);
  }
});

test('holiday campaigns on the website: sale prices everywhere, charged at checkout, no promo codes, poster replaces WELCOME10', async () => {
  const promo = require('../lib/promo');
  const at = iso => new Date(iso);
  assert.deepEqual(['2026-11-03T23:59:00-04:00', '2026-11-04T00:00:00-04:00', '2026-11-09T23:59:00-04:00', '2026-11-10T00:00:00-04:00',
    '2026-11-26T23:59:00-04:00', '2026-11-27T00:00:00-04:00', '2026-11-30T23:59:00-04:00', '2026-12-01T00:00:00-04:00',
    '2026-12-24T23:59:00-04:00', '2026-12-25T00:00:00-04:00'].map(t => (promo.activeCampaign(at(t)) || {}).id || null),
  [null, 'november', 'november', null, null, 'black-friday', 'black-friday', 'christmas', 'christmas', null]);
  const xmas = promo.CAMPAIGNS.find(c => c.id === 'christmas');
  const price = (slug, category, regular) => [promo.salePrice(regular, 25), promo.salePrice(regular, xmas.percent({ slug, category }))];
  assert.deepEqual(price('s20', 'diffusers', 199), [149.25, 169.15]);
  assert.deepEqual(price('s30', 'diffusers', 349), [261.75, 296.65]);
  assert.deepEqual(price('s100', 'diffusers', 699), [524.25, 559.2]);
  assert.deepEqual(price('s200', 'diffusers', 899), [674.25, 719.2]);
  assert.deepEqual(price('s300', 'diffusers', 1199), [899.25, 1019.15]);
  assert.deepEqual(price('car-diffuser', 'home_car', 149), [111.75, 126.65]);
  assert.deepEqual(price('car-gift-set', 'home_car', 249), [186.75, 199.2]);
  assert.deepEqual(price('vienna', 'oils', 189), [141.75, 151.2]);

  const s20 = db.prepare("SELECT id, price FROM products WHERE slug = 's20'").get();
  const oil = db.prepare("SELECT id, slug, sizes FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
  const ml500 = JSON.parse(oil.sizes).find(s => s.label === '500ml').price;
  const prev = process.env.PROMO_NOW;
  try {
    process.env.PROMO_NOW = '2026-11-05T12:00:00-04:00';
    const api = (await (await get('/api/products')).json()).products.find(p => p.id === s20.id);
    assert.deepEqual([api.price, api.regular_price, api.promo_pct], [promo.salePrice(s20.price, 25), s20.price, 25]);
    const page = await (await get('/products/s20')).text();
    assert.ok(page.includes('$' + promo.salePrice(s20.price, 25).toFixed(2)) && page.includes('$' + s20.price.toFixed(2)), 'sale + struck regular price');
    assert.ok(page.includes('"price":"' + promo.salePrice(s20.price, 25).toFixed(2) + '"'), 'structured data carries the price shown');
    const home = await (await get('/')).text();
    assert.ok(home.includes('class="promo-bar"') && home.includes('id="swPromo"') && home.includes('/images/promo/november-sale.jpg'));
    assert.ok(!home.includes('id="swPop"') && !home.includes('WELCOME10'), 'no WELCOME10 popup during a campaign');
    const shop = await (await get('/shop')).text();
    assert.ok(shop.includes('was-price'));

    stripeCalls.length = 0;
    const r = await postJson('/api/checkout', { items: [{ id: s20.id, quantity: 1 }, { id: oil.id, quantity: 1, size: '500ml' }] });
    assert.equal(r.status, 200);
    const p = stripeCalls.find(c => c.path === '/v1/checkout/sessions').params;
    assert.equal(p.get('line_items[0][price_data][unit_amount]'), String(Math.round(promo.salePrice(s20.price, 25) * 100)));
    assert.equal(p.get('line_items[1][price_data][unit_amount]'), String(Math.round(promo.salePrice(ml500, 25) * 100)));
    assert.equal(p.get('allow_promotion_codes'), 'false', 'codes off: offers cannot be combined');

    const feed = await (await get('/catalog.csv')).text();
    const row = feed.split('\n').find(l => l.startsWith(`"${oil.slug}-500ml"`));
    assert.ok(row.includes(`"${promo.salePrice(ml500, 25).toFixed(2)} CAD"`) && row.includes('"2026-11-04T00:00-04:00/2026-11-09T23:59-04:00"'), row);

    process.env.PROMO_NOW = '2026-12-10T12:00:00-04:00';
    const s100 = (await (await get('/api/products/s100')).json()).product;
    assert.equal(s100.promo_pct, 20);
    assert.equal((await (await get('/api/products/s20')).json()).product.promo_pct, 15);

    process.env.PROMO_NOW = '2026-11-10T00:01:00-04:00';
    const gap = await (await get('/')).text();
    assert.ok(!gap.includes('class="promo-bar"') && gap.includes('id="swPop"'), 'gap: no bar, WELCOME10 popup is back');
    assert.equal((await (await get('/api/products/s20')).json()).product.price, s20.price);
    stripeCalls.length = 0;
    await postJson('/api/checkout', { items: [{ id: s20.id, quantity: 1 }] });
    const g = stripeCalls.find(c => c.path === '/v1/checkout/sessions').params;
    assert.equal(g.get('allow_promotion_codes'), 'true');
    assert.equal(g.get('line_items[0][price_data][unit_amount]'), String(s20.price * 100));
  } finally {
    process.env.PROMO_NOW = prev;
  }
});

test('aerosol range is off sale: no products, no filter button, old pages are gone', async () => {
  assert.equal(db.prepare("SELECT count(*) c FROM products WHERE category = 'aerosol' AND active = 1").get().c, 0);
  for (const page of ['/', '/shop']) {
    const html = await (await get(page)).text();
    assert.ok(!html.includes('data-cat="aerosol"'), page + ' has no aerosol filter');
    assert.ok(!html.includes('/products/aerosol-'), page + ' links to no aerosol product');
  }
  const r = await get('/products/aerosol-gold', { redirect: 'manual' });
  assert.equal(r.status, 410);
  assert.ok(!(await (await get('/catalog.csv')).text()).includes('aerosol'), 'not in the product feed');
});

test('compressed request bodies are refused (Node CVE-2026-111497 Brotli RCE never reachable)', async () => {
  for (const enc of ['br', 'gzip', 'deflate', 'BR']) {
    const r = await fetch(BASE + '/api/subscribe', {
      method: 'POST', body: 'xxxx',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': enc },
    });
    assert.equal(r.status, 415, enc);
  }
  // ordinary requests still work
  const ok = await postJson('/api/subscribe', { email: 'not-an-email' });
  assert.notEqual(ok.status, 415);
  // health check reports whether the runtime is patched (yes/no only)
  const h = await (await get('/healthz')).json();
  assert.equal(typeof h.runtime_patched, 'boolean');
  const { nodeIsPatched } = require('../server');
  assert.deepEqual(['22.23.2', '22.23.4', '22.24.0', '24.22.0', '24.22.1', '26.12.1', '20.20.0'].map(v => nodeIsPatched(v)),
    [false, true, true, false, true, true, false]);
});

test('booking + quote notifications carry every detail; booking needs a phone', async () => {
  const base = { first_name: 'Lugard', last_name: 'Test', email: 'lugard@example.com', preferred_date: '2026-10-24', preferred_time: '2:00 PM',
    business_name: 'The Jagz', topic: 'Custom fragrance consultation', space_type: 'Retail store', space_size: '500–1,500 sq ft', message: 'Need a scent for our shop' };
  assert.equal((await postJson('/api/booking', base)).status, 400, 'no phone -> rejected');
  assert.equal((await postJson('/api/booking', { ...base, phone: '902-555-0199' })).status, 200);
  const row = db.prepare("SELECT * FROM bookings WHERE email = 'lugard@example.com'").get();
  assert.deepEqual([row.phone, row.space_type, row.space_size], ['902-555-0199', 'Retail store', '500–1,500 sq ft']);

  const { bookingEmail, quoteEmail } = require('../lib/lead-emails');
  const b = bookingEmail(row);
  for (const part of ['Phone: 902-555-0199', 'lugard@example.com', 'The Jagz', 'Saturday, October 24, 2026 at 2:00 PM', 'Retail store', '500–1,500 sq ft', 'Need a scent for our shop']) {
    assert.ok(b.text.includes(part), 'booking email has: ' + part);
  }
  assert.ok(b.subject.includes('The Jagz') && b.html.includes('tel:902-555-0199'));
  const q = quoteEmail({ first_name: 'A', last_name: 'B', email: 'a@b.co', phone: '902-555-0123', customer_type: 'Business', product_interest: 'diffusers', message: '' });
  assert.ok(q.text.includes('Phone: 902-555-0123') && q.text.includes('(no message)'));

  const home = await (await get('/')).text();
  assert.ok(/name="phone" class="f-input" required/.test(home) && home.includes('name="space_type"') && home.includes('name="space_size"'));
});

test('campaign emails: real prices, unsubscribe link that works, admin-only, sent once', async () => {
  const ce = require('../lib/campaign-emails');
  const promo = require('../lib/promo');
  db.prepare("INSERT OR IGNORE INTO subscribers (email, first_name) VALUES ('casl-test@example.test', 'Dana')").run();
  const sub = db.prepare("SELECT id, email, first_name FROM subscribers WHERE email = 'casl-test@example.test'").get();
  db.prepare("UPDATE subscribers SET status = 'active' WHERE id = ?").run(sub.id);

  // content: campaign prices from the product table, sender identity, unsubscribe
  const s20 = db.prepare("SELECT price FROM products WHERE slug = 's20'").get().price;
  const bf = ce.renderCampaignEmail(db, 'black-friday-launch', sub);
  const money = n => '$' + n.toLocaleString('en-CA', { minimumFractionDigits: 2 });
  assert.ok(bf.html.includes(money(promo.salePrice(s20, 25))) && bf.html.includes(money(s20)), 'sale + regular price');
  assert.ok(bf.html.includes('6156 Quinpool Road') && bf.html.includes('hello@scentworld.ca') && bf.html.includes('Hi Dana,'));
  assert.ok(bf.html.includes(bf.unsub) && bf.text.includes(bf.unsub) && /\/unsubscribe\?s=\d+&t=[\w-]{32}$/.test(bf.unsub));
  assert.ok(!/essential oil|\bpure\b|therap|hypoallergenic/i.test(bf.text), 'brand wording rules');
  const xmas = ce.renderCampaignEmail(db, 'christmas-launch', sub);
  assert.ok(xmas.html.includes(money(promo.salePrice(s20, 15))) && xmas.html.includes('/images/promo/christmas.jpg'));
  assert.equal(ce.renderCampaignEmail(db, 'nope', sub), null);
  for (const img of ['black-friday.jpg', 'christmas.jpg']) assert.equal((await get('/images/promo/' + img)).status, 200);

  // unsubscribe: a wrong token does nothing; the real link (GET or one-click POST) unsubscribes
  const path = bf.unsub.replace('https://www.scentworld.ca', '');
  assert.equal((await get(`/unsubscribe?s=${sub.id}&t=${'x'.repeat(32)}`)).status, 400);
  assert.equal(db.prepare('SELECT status FROM subscribers WHERE id = ?').get(sub.id).status, 'active');
  const ok = await get(path);
  assert.equal(ok.status, 200);
  assert.ok((await ok.text()).includes('You are unsubscribed'));
  assert.equal(db.prepare('SELECT status FROM subscribers WHERE id = ?').get(sub.id).status, 'unsubscribed');
  db.prepare("UPDATE subscribers SET status = 'active' WHERE id = ?").run(sub.id);
  assert.equal((await fetch(BASE + path, { method: 'POST' })).status, 200);
  assert.equal(db.prepare('SELECT status FROM subscribers WHERE id = ?').get(sub.id).status, 'unsubscribed');

  // admin only
  assert.equal((await get('/api/admin/campaign-emails', { headers: { Accept: 'application/json' } })).status, 401);
  assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/send', { confirm: 'black-friday-launch' }, { Accept: 'application/json', Origin: BASE })).status, 401);
  const cookie = await login();
  const list = await (await get('/api/admin/campaign-emails', { headers: { Cookie: cookie } })).json();
  assert.deepEqual(list.emails.map(e => e.id), ['black-friday-launch', 'cyber-monday-last-day', 'christmas-launch']);
  assert.ok(list.emails.every(e => e.status === null), 'nothing has been sent');
  const preview = await (await get('/api/admin/campaign-emails/cyber-monday-last-day/preview', { headers: { Cookie: cookie } })).text();
  assert.ok(preview.includes('25% off ends tonight'));
  // sending needs the explicit confirmation, and a campaign goes out once (unsubscribed people are skipped)
  assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/send', {}, { Cookie: cookie, Origin: BASE })).status, 400);
  const first = await ce.sendCampaign(db, 'black-friday-launch', { delayMs: 0 });
  assert.ok(first.finishedAt && first.sent === 0, 'RESEND_API_KEY is empty in tests: nothing really goes out');
  await assert.rejects(ce.sendCampaign(db, 'black-friday-launch', { delayMs: 0 }), /already been sent/);
  assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/send', { confirm: 'black-friday-launch' }, { Cookie: cookie, Origin: BASE })).status, 409);
  db.prepare("DELETE FROM settings WHERE key = 'campaign_email:black-friday-launch'").run();
  db.prepare('DELETE FROM subscribers WHERE id = ?').run(sub.id);

  // the campaign popup now carries the Black Friday and Christmas posters
  const prev = process.env.PROMO_NOW;
  try {
    process.env.PROMO_NOW = '2026-11-28T12:00:00-04:00';
    assert.ok((await (await get('/')).text()).includes('/images/promo/black-friday.jpg'));
    process.env.PROMO_NOW = '2026-12-10T12:00:00-04:00';
    assert.ok((await (await get('/')).text()).includes('/images/promo/christmas.jpg'));
  } finally { process.env.PROMO_NOW = prev; }
});

test('ShipTime: rates and labels only on the admin button, one label per order, tracking reaches the customer', async () => {
  const shiptime = require('../lib/shiptime');
  const { shippedEmail } = require('../lib/order-emails');
  const calls = [];
  let shipStatus = 'MANIFESTED';
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body });
      const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/oauth2/token') {
        const f = new URLSearchParams(body);
        return f.get('grant_type') === 'client_credentials' && f.get('client_id') === 'test-id' && f.get('client_secret') === 'test-secret'
          ? json({ access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 }) : json({ error: 'invalid_client' }, 401);
      }
      if (req.headers.authorization !== 'Bearer tok-1') return json({ message: 'unauthorized' }, 401);
      if (req.url === '/rest/rates') return json({ availableRates: [
        { quoteId: 'q2', serviceId: 's2', carrierId: 'c2', carrierName: 'Purolator', serviceName: 'Ground', totalCharge: { amount: 2150, currency: 'CAD' }, totalBeforeTaxes: { amount: 1870, currency: 'CAD' }, transitDays: 2, transitDaysMax: 3 },
        { quoteId: 'q1', serviceId: 's1', carrierId: 'c1', carrierName: 'Canada Post', serviceName: 'Regular', totalCharge: { amount: 1432, currency: 'CAD' }, totalBeforeTaxes: { amount: 1245, currency: 'CAD' }, transitDays: 3, transitDaysMax: 5 }] });
      if (req.url === '/rest/shipments' && req.method === 'POST') return json({ shipId: 9001, trackingNumbers: ['TRK123'], carrierTrackingUrl: 'https://track.example.test/TRK123', labelUrl: 'x' });
      if (req.url === '/rest/shipments/9001/label') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(Buffer.from('%PDF-1.4 test')); }
      if (req.url === '/rest/track/9001') return json({ trackingRecord: { currentStatus: shipStatus, history: [{ name: 'Picked up', status: 'IN_TRANSIT', location: 'Halifax', timestamp: '2026-11-12T10:00:00' }] } });
      json({ message: 'not found' }, 404);
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const prevEnv = { ...process.env };
  try {
    // box rules: oils are 10 x 5 x 7 in at 2 lb, one box per bottle; anything else needs a box typed in
    const oil = db.prepare("SELECT id, name FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
    const mk = (suffix, country, province) => {
      const n = 'SW-SHIP' + suffix;
      const r = db.prepare(`INSERT INTO orders (order_number, customer_name, customer_email, customer_phone, shipping_line1, shipping_city, shipping_province, shipping_postal, shipping_country, subtotal, tax, shipping_cost, total, status, payment_status)
        VALUES (?, 'Jo Tester', 'jo@example.test', '902-555-0100', '1 Test St', 'Moncton', ?, 'e1c 1a1', ?, 189, 28.35, 0, 217.35, 'confirmed', 'paid')`).run(n, province, country);
      db.prepare("INSERT INTO order_items (order_id, product_id, product_name, product_category, quantity, unit_price, total_price) VALUES (?, ?, 'Vienna Oil, 500ml', 'oils', 2, 189, 378)").run(r.lastInsertRowid, oil.id);
      return r.lastInsertRowid;
    };
    const id = mk('1', 'CA', 'New Brunswick');
    const cookie = await login();
    const H = { Cookie: cookie, Origin: BASE };
    const info0 = await (await get(`/api/admin/orders/${id}/shipping`, { headers: { Cookie: cookie } })).json();
    assert.equal(info0.connected, false, 'not connected until the credentials are set');
    assert.deepEqual(info0.packages.map(p => [p.length, p.width, p.height, p.weight]), [[10, 5, 7, 2], [10, 5, 7, 2]]);
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: info0.packages }, H)).status, 400, 'rates need credentials');
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/rates`, {}, { Accept: 'application/json', Origin: BASE })).status, 401, 'admin only');

    Object.assign(process.env, { SHIPTIME_API_URL: 'http://127.0.0.1:' + fake.address().port, SHIPTIME_CLIENT_ID: 'test-id', SHIPTIME_CLIENT_SECRET: 'test-secret' });
    delete process.env.SHIPTIME_BASIC_USER;
    assert.equal((await (await get(`/api/admin/orders/${id}/shipping`, { headers: { Cookie: cookie } })).json()).connected, true);

    const quote = await (await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: info0.packages, shipDate: '2026-11-12' }, H)).json();
    assert.deepEqual(quote.rates.map(r => [r.carrier, r.total]), [['Canada Post', 14.32], ['Purolator', 21.5]], 'cents become dollars, cheapest first');
    const rateCall = calls.find(c => c.url === '/rest/rates');
    const sent = JSON.parse(rateCall.body);
    assert.equal(sent.to.state, 'NB', 'province name becomes its code');
    assert.equal(sent.to.postalCode, 'E1C1A1');
    assert.equal(sent.from.streetAddress, '6254 Almon Street');
    assert.equal(sent.lineItems.length, 2);
    assert.equal(sent.shipDate, '2026-11-12');
    assert.equal(calls.filter(c => c.url === '/rest/shipments').length, 0, 'asking for rates never buys anything');
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: [] }, H)).status, 400, 'a box is required');
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: [{ length: 0, width: 5, height: 7, weight: 2 }] }, H)).status, 400);

    // buying: needs a chosen service; the order is claimed first so it can only be bought once
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/ship`, { packages: info0.packages }, H)).status, 400);
    const pick = quote.rates[0];
    const body = { quoteId: pick.quoteId, serviceId: pick.serviceId, carrierId: pick.carrierId, carrier: pick.carrier, cost: pick.total, packages: info0.packages, shipDate: '2026-11-12' };
    const bought = await postJson(`/api/admin/orders/${id}/shipping/ship`, body, H);
    assert.equal(bought.status, 200);
    const b = await bought.json();
    assert.deepEqual([b.shipId, b.tracking], [9001, 'TRK123']);
    const after = db.prepare('SELECT status, tracking_number, carrier, shipment_cost, tracking_url FROM orders WHERE id = ?').get(id);
    assert.deepEqual([after.status, after.tracking_number, after.carrier, after.shipment_cost], ['shipped', 'TRK123', 'Canada Post', 14.32]);
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/ship`, body, H)).status, 409, 'a second label for the same order is refused');
    assert.equal(calls.filter(c => c.url === '/rest/shipments' && c.method === 'POST').length, 1, 'exactly one purchase');

    // label PDF passes through; tracking refresh marks it delivered
    const pdf = await get(`/api/admin/orders/${id}/shipping/label`, { headers: { Cookie: cookie } });
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.ok((await pdf.text()).startsWith('%PDF'));
    shipStatus = 'DELIVERED';
    const ref = await (await postJson(`/api/admin/orders/${id}/shipping/refresh`, {}, H)).json();
    assert.equal(ref.status, 'DELIVERED');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'delivered');

    // the customer sees the tracking on /track (needs order number + email)
    const look = await (await postJson('/api/order-lookup', { order_number: 'SW-SHIP1', email: 'jo@example.test' })).json();
    assert.deepEqual([look.order.carrier, look.order.tracking_number, look.order.tracking_url], ['Canada Post', 'TRK123', 'https://track.example.test/TRK123']);

    // a failed purchase releases the claim so it can be retried
    const id2 = mk('2', 'CA', 'NS');
    const failing = await postJson(`/api/admin/orders/${id2}/shipping/ship`, { ...body, quoteId: 'q1', carrierId: 'c1', packages: [] }, H);
    assert.equal(failing.status, 502);
    assert.equal(db.prepare('SELECT shiptime_ship_id FROM orders WHERE id = ?').get(id2).shiptime_ship_id, null);

    // outside Canada: no automatic label (customs); tracking can be added by hand
    const id3 = mk('3', 'US', 'NY');
    assert.equal((await postJson(`/api/admin/orders/${id3}/shipping/rates`, { packages: info0.packages }, H)).status, 400);
    assert.equal((await postJson(`/api/admin/orders/${id3}/tracking`, { tracking_number: 'X', tracking_url: 'http://insecure.test' }, H)).status, 400, 'https links only');
    assert.equal((await postJson(`/api/admin/orders/${id3}/tracking`, {}, H)).status, 400);
    const manual = await postJson(`/api/admin/orders/${id3}/tracking`, { carrier: 'UPS', tracking_number: '1Z999', tracking_url: 'https://ups.example.test/1Z999' }, H);
    assert.equal(manual.status, 200);
    assert.deepEqual(Object.values(db.prepare('SELECT status, tracking_number, carrier FROM orders WHERE id = ?').get(id3)), ['shipped', '1Z999', 'UPS']);

    // the shipped email: tracking link only if it is https
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    const em = shippedEmail(o, 'Canada Post', 'TRK123', 'https://track.example.test/TRK123');
    assert.ok(em.subject.includes('SW-SHIP1') && em.html.includes('TRK123') && em.html.includes('href="https://track.example.test/TRK123"') && em.text.includes('Track your parcel'));
    assert.ok(!shippedEmail(o, 'X', 'T1', 'javascript:alert(1)').html.includes('javascript:'));

    // token is cached and reused (one sign-in for all of the above)
    assert.equal(calls.filter(c => c.url === '/oauth2/token').length, 1);
    assert.equal(shiptime.nextShipDate(new Date('2026-11-14T15:00:00Z')), '2026-11-16', 'a Saturday ships Monday');
  } finally {
    for (const k of ['SHIPTIME_API_URL', 'SHIPTIME_CLIENT_ID', 'SHIPTIME_CLIENT_SECRET', 'SHIPTIME_BASIC_USER']) { if (k in prevEnv) process.env[k] = prevEnv[k]; else delete process.env[k]; }
    db.prepare("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'SW-SHIP%')").run();
    db.prepare("DELETE FROM orders WHERE order_number LIKE 'SW-SHIP%'").run();
    fake.close();
  }
});

test('scheduled campaign emails: approved once, send themselves on their day, only while the campaign runs', async () => {
  const ce = require('../lib/campaign-emails');
  const at = iso => new Date(iso);
  const clean = () => { db.prepare("DELETE FROM settings WHERE key LIKE 'campaign_schedule:%' OR key LIKE 'campaign_email:%'").run(); };
  clean();
  db.prepare("INSERT OR IGNORE INTO subscribers (email, first_name) VALUES ('sched-test@example.test', 'Sam')").run();
  db.prepare("UPDATE subscribers SET status = 'active' WHERE email = 'sched-test@example.test'").run();
  const cookie = await login();
  const H = { Cookie: cookie, Origin: BASE };
  try {
    // approval needs the admin and an explicit confirm
    assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/schedule', { confirm: 'black-friday-launch' }, { Accept: 'application/json', Origin: BASE })).status, 401);
    assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/schedule', {}, H)).status, 400);
    assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/schedule', { confirm: 'black-friday-launch' }, H)).status, 200);
    const listed = (await (await get('/api/admin/campaign-emails', { headers: { Cookie: cookie } })).json()).emails.find(e => e.id === 'black-friday-launch');
    assert.equal(listed.schedule.state, 'scheduled');

    // before 8:00 a.m. on the day, and the days before: nothing happens
    assert.deepEqual(await ce.runDue(db, at('2026-11-26T12:00:00-04:00'), { delayMs: 0 }), []);
    assert.deepEqual(await ce.runDue(db, at('2026-11-27T07:59:00-04:00'), { delayMs: 0 }), []);
    assert.equal(ce.campaignStatus(db, 'black-friday-launch'), null);
    // at 8:00 on Nov 27 it goes out, exactly once
    const sent = await ce.runDue(db, at('2026-11-27T08:00:00-04:00'), { delayMs: 0 });
    assert.deepEqual(sent.map(x => [x.id, x.result]), [['black-friday-launch', 'sent']]);
    assert.ok(ce.campaignStatus(db, 'black-friday-launch').finishedAt);
    assert.equal(ce.getSchedule(db, 'black-friday-launch').state, 'sent');
    assert.deepEqual(await ce.runDue(db, at('2026-11-27T09:00:00-04:00'), { delayMs: 0 }), [], 'never twice');

    // an email whose day has long passed is not sent late; it is marked missed
    ce.schedule(db, 'cyber-monday-last-day');
    const missed = await ce.runDue(db, at('2026-12-03T10:00:00-04:00'), { delayMs: 0 });
    assert.deepEqual(missed.map(x => [x.id, x.result]), [['cyber-monday-last-day', 'missed']]);
    assert.equal(ce.campaignStatus(db, 'cyber-monday-last-day'), null);

    // the Christmas email goes out on Dec 1, inside its campaign
    clean();
    ce.schedule(db, 'christmas-launch');
    assert.deepEqual((await ce.runDue(db, at('2026-12-01T08:30:00-04:00'), { delayMs: 0 })).map(x => x.result), ['sent'], 'Dec 1 is inside Christmas');
    clean();

    // cancelling removes the schedule; an already-sent email cannot be scheduled again
    ce.schedule(db, 'black-friday-launch');
    assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/unschedule', {}, H)).status, 200);
    assert.equal(ce.getSchedule(db, 'black-friday-launch'), null);
    await ce.sendCampaign(db, 'black-friday-launch', { delayMs: 0 });
    assert.throws(() => ce.schedule(db, 'black-friday-launch'), /already been sent/);
    assert.equal((await postJson('/api/admin/campaign-emails/black-friday-launch/schedule', { confirm: 'black-friday-launch' }, H)).status, 409);
    assert.throws(() => ce.schedule(db, 'nope'), /Unknown/);
  } finally {
    clean();
    db.prepare("DELETE FROM subscribers WHERE email = 'sched-test@example.test'").run();
  }
});

test('ParcelHub as a second shipping service: one rate list across both, one label per order, wallet errors explained', async () => {
  const carriers = require('../lib/carriers');
  const ph = require('../lib/parcelhub');
  const phCalls = [];
  let tracking = [{ event_code: 'PICKED_UP', event_description: 'Picked up', location: 'Halifax', occurred_at: '2026-11-12T10:00:00Z', source: 'api' }];
  let phBase = '';
  const fakePh = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      phCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', idem: req.headers['idempotency-key'] || '', body });
      const out = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/files/label.pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(Buffer.from('%PDF-1.4 parcelhub')); }
      if (req.url === '/v1/api-clients/token') {
        const b = JSON.parse(body || '{}');
        return b.client_id === 'ph-id' && b.client_secret === 'ph-secret'
          ? out({ ok: true, data: { access_token: 'ph-tok', expires_at: new Date(Date.now() + 15 * 60000).toISOString(), kid: 'k1' } })
          : out({ ok: false, error: { code: 'unauthorized', message: 'invalid api key' } }, 401);
      }
      if (req.headers.authorization !== 'Bearer ph-tok') return out({ ok: false, error: { code: 'unauthorized', message: 'no token' } }, 401);
      if (req.url === '/v1/rates') return out({ ok: true, data: { quote_id: '11111111-1111-4111-8111-111111111111', items: [
        { carrier: 'ups', carrier_display_name: 'UPS', service_code: 'std', service_name: 'Standard', amount_cents: 1250, currency: 'CAD', estimated_days: 3, pickup_supported: true },
        { carrier: 'canada_post', carrier_display_name: 'Canada Post', service_code: 'reg', service_name: 'Regular Parcel', amount_cents: 1090, currency: 'CAD', estimated_days: 4, pickup_supported: false }],
        carriers_with_no_options: [{ carrier: 'fedex', carrier_display_name: 'FedEx', reason: 'Dangerous goods are not accepted on this service' }] } });
      if (req.url === '/v1/shipments' && req.method === 'POST') {
        const b = JSON.parse(body);
        if (b.service_code === 'broke') return out({ ok: false, error: { code: 'conflict', message: 'insufficient_funds' } }, 409);
        return out({ ok: true, data: { id: 'sh-1', tracking_number: null, final_rate_cents: 1231, status: 'paid' } });
      }
      if (req.url === '/v1/shipments/sh-1/label') return out({ ok: true, data: { url: phBase + '/files/label.pdf', tracking_number: '1Z999' } });
      if (req.url === '/v1/shipments/sh-1/tracking') return out({ ok: true, data: { items: tracking } });
      out({ ok: false, error: { code: 'not_found', message: 'no' } }, 404);
    });
  });
  await new Promise(r => fakePh.listen(0, '127.0.0.1', r));
  phBase = 'http://127.0.0.1:' + fakePh.address().port;
  const stCalls = [];
  const fakeSt = http.createServer((req, res) => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => {
      stCalls.push(req.url);
      const out = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/oauth2/token') return out({ access_token: 'st-tok', expires_in: 3600 });
      if (req.url === '/rest/rates') return out({ availableRates: [{ quoteId: 'sq', serviceId: 'ss', carrierId: 'sc', carrierName: 'Purolator', serviceName: 'Ground', totalCharge: { amount: 1469, currency: 'CAD' }, totalBeforeTaxes: { amount: 1300, currency: 'CAD' }, transitDays: 2, transitDaysMax: 3 }] });
      out({ message: 'down' }, 503);
    });
  });
  await new Promise(r => fakeSt.listen(0, '127.0.0.1', r));
  const prevEnv = { ...process.env };
  const clean = () => { for (const k of ['PARCELHUB_API_URL', 'PARCELHUB_CLIENT_ID', 'PARCELHUB_CLIENT_SECRET', 'SHIPTIME_API_URL', 'SHIPTIME_CLIENT_ID', 'SHIPTIME_CLIENT_SECRET', 'SHIPTIME_BASIC_USER']) { if (k in prevEnv) process.env[k] = prevEnv[k]; else delete process.env[k]; } };
  try {
    const oil = db.prepare("SELECT id FROM products WHERE category = 'oils' AND active = 1 LIMIT 1").get();
    const mk = (suffix, country = 'CA', province = 'Nova Scotia') => {
      const r = db.prepare(`INSERT INTO orders (order_number, customer_name, customer_email, customer_phone, shipping_line1, shipping_city, shipping_province, shipping_postal, shipping_country, subtotal, tax, shipping_cost, total, status, payment_status)
        VALUES (?, 'Pat Tester', 'pat@example.test', '902-555-0111', '2 Test Rd', 'Halifax', ?, 'b3l1a3', ?, 189, 28.35, 0, 217.35, 'confirmed', 'paid')`).run('SW-PH' + suffix, province, country);
      db.prepare("INSERT INTO order_items (order_id, product_id, product_name, product_category, quantity, unit_price, total_price) VALUES (?, ?, 'Vienna Oil, 500ml', 'oils', 1, 189, 189)").run(r.lastInsertRowid, oil.id);
      return r.lastInsertRowid;
    };
    const cookie = await login();
    const H = { Cookie: cookie, Origin: BASE };
    const boxes = [{ length: 10, width: 5, height: 7, weight: 2 }];
    const id = mk('1');

    // nothing connected yet
    const none = await (await get(`/api/admin/orders/${id}/shipping`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(none.providers.map(p => [p.id, p.connected]), [['shiptime', false], ['parcelhub', false]]);
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: boxes }, H)).status, 400);

    // a wrong key is explained, and the connection test never shows the values
    Object.assign(process.env, { PARCELHUB_API_URL: phBase, PARCELHUB_CLIENT_ID: 'wrong', PARCELHUB_CLIENT_SECRET: 'wrong' });
    const bad = await (await get('/api/admin/shipping/test/parcelhub', { headers: { Cookie: cookie } })).json();
    assert.equal(bad.ok, false);
    assert.ok(/invalid api key/.test(bad.error) && !JSON.stringify(bad).includes('wrong"'), 'reason shown, secret not echoed');
    assert.deepEqual([bad.clientIdLength, bad.secretLength], [5, 5]);
    assert.equal((await get('/api/admin/shipping/test/nope', { headers: { Cookie: cookie } })).status, 404);

    // ParcelHub alone
    Object.assign(process.env, { PARCELHUB_CLIENT_ID: ' ph-id\n', PARCELHUB_CLIENT_SECRET: 'ph-secret ' });
    assert.equal((await (await get('/api/admin/shipping/test/parcelhub', { headers: { Cookie: cookie } })).json()).ok, true, 'pasted whitespace is ignored');
    const solo = await (await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: boxes, shipDate: '2026-11-16' }, H)).json();
    assert.deepEqual(solo.rates.map(r => [r.providerName, r.carrier, r.total, r.taxExtra]), [['ParcelHub', 'Canada Post', 10.9, true], ['ParcelHub', 'UPS', 12.5, true]]);
    assert.ok(solo.messages.some(m => /FedEx/.test(m) && /Dangerous goods/.test(m)), 'a carrier that cannot take it says why');
    const rateCall = JSON.parse(phCalls.find(c => c.url === '/v1/rates').body);
    assert.deepEqual(rateCall.packages, [{ length: 10, width: 5, height: 7, weight: 2, dimension_unit: 'in', weight_unit: 'lb' }]);
    assert.deepEqual([rateCall.to.state, rateCall.to.postal_code, rateCall.to.country, rateCall.from.street, rateCall.from.postal_code], ['NS', 'B3L 1A3', 'CA', '6254 Almon Street', 'B3L 1V2']);
    assert.equal(rateCall.ship_date, '2026-11-16');
    assert.equal(phCalls.filter(c => c.url === '/v1/shipments').length, 0, 'quotes never buy');

    // both services: one list, cheapest first, labelled by service
    Object.assign(process.env, { SHIPTIME_API_URL: 'http://127.0.0.1:' + fakeSt.address().port, SHIPTIME_CLIENT_ID: 'a', SHIPTIME_CLIENT_SECRET: 'b' });
    const both = await (await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: boxes }, H)).json();
    assert.deepEqual(both.rates.map(r => [r.providerName, r.carrier]), [['ParcelHub', 'Canada Post'], ['ParcelHub', 'UPS'], ['ShipTime', 'Purolator']]);
    assert.equal(both.errors.length, 0);
    // one service down does not hide the other
    Object.assign(process.env, { SHIPTIME_API_URL: 'http://127.0.0.1:1' });
    const partial = await (await postJson(`/api/admin/orders/${id}/shipping/rates`, { packages: boxes }, H)).json();
    assert.equal(partial.rates.length, 2);
    assert.equal(partial.errors.length, 1);
    assert.equal(partial.errors[0].provider, 'shiptime');
    delete process.env.SHIPTIME_CLIENT_ID; delete process.env.SHIPTIME_CLIENT_SECRET; delete process.env.SHIPTIME_API_URL;

    // buying: the wallet being empty is explained and releases the order
    const pick = solo.rates[0];
    const buy = { provider: 'parcelhub', quoteId: pick.quoteId, serviceId: pick.serviceId, carrierId: pick.carrierId, carrier: pick.carrier, service: pick.service, cost: pick.total, packages: boxes, shipDate: '2026-11-16' };
    const broke = await postJson(`/api/admin/orders/${id}/shipping/ship`, { ...buy, serviceId: 'broke' }, H);
    assert.equal(broke.status, 502);
    assert.ok(/wallet does not cover/.test((await broke.json()).error));
    assert.equal(db.prepare('SELECT shipping_provider FROM orders WHERE id = ?').get(id).shipping_provider, null);

    const bought = await postJson(`/api/admin/orders/${id}/shipping/ship`, buy, H);
    assert.equal(bought.status, 200);
    const b = await bought.json();
    assert.deepEqual([b.provider, b.shipId, b.tracking], ['ParcelHub', 'sh-1', '1Z999']);
    const buyCall = phCalls.filter(c => c.url === '/v1/shipments' && c.method === 'POST').pop();
    const sent = JSON.parse(buyCall.body);
    assert.deepEqual([sent.carrier, sent.service_code, sent.service_name, sent.quote_id, sent.reference_number, sent.email_notifications], ['canada_post', 'reg', 'Regular Parcel', pick.quoteId, 'SW-PH1', false]);
    assert.ok(buyCall.idem.startsWith('sw-SW-PH1-'), 'an Idempotency-Key is sent so a retry cannot buy twice');
    const row = db.prepare('SELECT status, shipping_provider, shipment_ref, tracking_number, carrier, shipment_cost, tracking_url FROM orders WHERE id = ?').get(id);
    assert.deepEqual([row.status, row.shipping_provider, row.shipment_ref, row.tracking_number, row.carrier, row.shipment_cost], ['shipped', 'parcelhub', 'sh-1', '1Z999', 'Canada Post', 12.31]);
    assert.ok(/canadapost-postescanada\.ca.*1Z999/.test(row.tracking_url), 'customer tracking link');
    assert.equal((await postJson(`/api/admin/orders/${id}/shipping/ship`, buy, H)).status, 409, 'one label per order');
    assert.equal(phCalls.filter(c => c.url === '/v1/shipments' && c.method === 'POST' && JSON.parse(c.body).service_code === 'reg').length, 1);

    // label (short-lived link fetched for the admin) and tracking
    const pdf = await get(`/api/admin/orders/${id}/shipping/label`, { headers: { Cookie: cookie } });
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.ok((await pdf.text()).startsWith('%PDF'));
    const mid = await (await postJson(`/api/admin/orders/${id}/shipping/refresh`, {}, H)).json();
    assert.deepEqual([mid.status, mid.history[0].name], ['IN_TRANSIT', 'Picked up']);
    tracking = [...tracking, { event_code: 'DELIVERED', event_description: 'Delivered, left at front door', location: 'Halifax', occurred_at: '2026-11-17T15:00:00Z', source: 'api' }];
    const done = await carriers.refreshOpenShipments(db);
    assert.equal(done.delivered, 1);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'delivered');
    assert.equal(ph.normalizeTracking([{ event_code: 'X', event_description: 'Delivery attempted, not delivered', occurred_at: '2026-11-17T15:00:00Z' }]).currentStatus, 'IN_TRANSIT', 'a failed attempt is not delivered');
    const info = await (await get(`/api/admin/orders/${id}/shipping`, { headers: { Cookie: cookie } })).json();
    assert.equal(info.shipment.provider, 'ParcelHub');

    // outside Canada: customs needed, so no automatic label
    const us = mk('2', 'US', 'NY');
    const usRates = await postJson(`/api/admin/orders/${us}/shipping/rates`, { packages: boxes }, H);
    assert.equal(usRates.status, 400);
    assert.ok(/customs/i.test((await usRates.json()).error));

    // orders labelled with ShipTime before this change still count as ShipTime orders
    db.prepare("UPDATE orders SET shiptime_ship_id = 4242, shipping_provider = NULL, shipment_ref = NULL WHERE order_number = 'SW-PH2'").run();
    db.exec("UPDATE orders SET shipping_provider = 'shiptime', shipment_ref = CAST(shiptime_ship_id AS TEXT) WHERE shiptime_ship_id > 0 AND shipping_provider IS NULL");
    assert.deepEqual(Object.values(db.prepare("SELECT shipping_provider, shipment_ref FROM orders WHERE order_number = 'SW-PH2'").get()), ['shiptime', '4242']);
  } finally {
    clean();
    db.prepare("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'SW-PH%')").run();
    db.prepare("DELETE FROM orders WHERE order_number LIKE 'SW-PH%'").run();
    fakePh.close(); fakeSt.close();
  }
});

// ── Where an order came from (lib/order-source.js) ──────
test('order source: Facebook, Instagram, Google and other visits are told apart', () => {
  const { classify } = require('../lib/order-source');
  const src = a => (classify(a) || {}).source || null;
  assert.equal(src({ query: { utm_source: 'instagram' } }), 'instagram');
  assert.equal(src({ query: { utm_source: 'ig' } }), 'instagram');
  assert.equal(src({ query: { utm_source: 'facebook', utm_medium: 'paid' } }), 'facebook');
  assert.equal(src({ query: { utm_source: 'google', utm_medium: 'cpc' } }), 'google_ads');
  assert.equal(src({ query: { gclid: 'abc' } }), 'google_ads');
  assert.equal(src({ referer: 'https://www.google.ca/' }), 'google');
  assert.equal(src({ referer: 'https://l.instagram.com/?u=x' }), 'instagram');
  assert.equal(src({ referer: 'https://m.facebook.com/' }), 'facebook');
  assert.equal(src({ query: { fbclid: 'x' } }), 'facebook');
  assert.equal(src({ query: { fbclid: 'x' }, userAgent: 'Mozilla/5.0 Instagram 300.0' }), 'instagram', 'Instagram in-app browser');
  assert.equal(src({ userAgent: 'Mozilla/5.0 [FBAN/FBIOS;FBAV/450]' }), 'facebook', 'Facebook in-app browser');
  assert.equal(src({ referer: 'https://blog.example.org/post' }), 'other');
  assert.equal(src({}), null, 'typed address or bookmark: no clue, keeps any earlier source');
  assert.equal(src({ referer: 'https://www.scentworld.ca/shop', siteHost: 'www.scentworld.ca' }), null, 'our own pages do not count');
});

test('order source: cookie from the landing page reaches checkout and the order', async () => {
  const landing = await get('/?utm_source=instagram&utm_campaign=bf', { headers: { Accept: 'text/html' } });
  const cookie = landing.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith('sw_src='));
  assert.ok(cookie, 'landing page remembers the source');
  // a later direct visit must not erase it
  const again = await get('/shop', { headers: { Accept: 'text/html', Cookie: cookie } });
  assert.equal(again.headers.getSetCookie().filter(c => c.startsWith('sw_src=')).length, 0);
  const product = db.prepare('SELECT id FROM products WHERE active = 1 AND price > 0 ORDER BY id LIMIT 1').get();
  const before = stripeCalls.length;
  assert.equal((await postJson('/api/checkout', { items: [{ id: product.id, quantity: 1 }] }, { Cookie: cookie })).status, 200);
  const call = stripeCalls.slice(before).find(c => c.path === '/v1/checkout/sessions');
  assert.equal(call.params.get('metadata[source]'), 'instagram');

  const sid = 'cs_test_src_' + Date.now();
  await signedWebhook({ ...paidSession(sid), payment_intent: 'pi_src_1', metadata: { items: JSON.stringify([{ id: 1, qty: 1 }]), source: 'instagram', source_detail: ' / bf' } });
  assert.equal(db.prepare('SELECT source FROM orders WHERE stripe_session_id = ?').get(sid).source, 'instagram');
  const sid2 = 'cs_test_src2_' + Date.now();
  await signedWebhook({ ...paidSession(sid2), payment_intent: 'pi_src_2' });
  assert.equal(db.prepare('SELECT source FROM orders WHERE stripe_session_id = ?').get(sid2).source, 'website', 'no source = website');
});

test('order source: in-person Stripe card-reader sales are imported once; website payments are ignored', async () => {
  const { importInPersonSales } = require('../lib/order-source');
  const now = Math.floor(Date.now() / 1000);
  const pi = (id, type, extra = {}) => ({ id, status: 'succeeded', amount: 5000, amount_received: 5000, created: now - 60, description: null, latest_charge: { refunded: false, billing_details: {}, payment_method_details: { type } }, ...extra });
  const fake = { paymentIntents: { list: async () => ({ has_more: false, data: [pi('pi_inperson_AAAA1111', 'card_present'), pi('pi_web_BBBB2222', 'card'), pi('pi_inperson_CCCC3333', 'card_present', { status: 'requires_capture' })] }) } };
  const first = await importInPersonSales(fake, db);
  assert.equal(first.imported, 1);
  assert.equal((await importInPersonSales(fake, db)).imported, 0, 'second run adds nothing');
  const row = db.prepare("SELECT * FROM orders WHERE stripe_payment_intent = 'pi_inperson_AAAA1111'").get();
  assert.equal(row.source, 'in_person');
  assert.equal(row.total, 50);
  assert.equal(row.status, 'delivered', 'handed over in store: never shows as "to ship"');
  assert.equal(row.customer_email, null, 'no emails go out for in-person sales');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE stripe_payment_intent IN ('pi_web_BBBB2222','pi_inperson_CCCC3333')").get().n, 0);
});
