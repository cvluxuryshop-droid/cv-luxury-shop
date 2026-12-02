/* ========================================
   CV LUXURY SHOP - Backend (Railway)
   Serves the static site + a small JSON API
   backed by PostgreSQL (Railway Postgres).
   ======================================== */

const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const zlib = require('zlib');

const app = express();
app.set('trust proxy', true); // real client IP behind Railway's proxy (for Meta CAPI)
const PORT = process.env.PORT || 3000;

// ── Config (set these in Railway → Variables) ──
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@cvluxury.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-railway-variables';
const META_CAPI_TOKEN = process.env.META_CAPI_TOKEN || '';          // Meta Conversions API access token
const META_TEST_EVENT_CODE = process.env.META_TEST_EVENT_CODE || ''; // optional, for Events Manager → Test Events

// ── Database ──
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id             BIGINT PRIMARY KEY,
      name           TEXT NOT NULL,
      code           TEXT,
      price          NUMERIC NOT NULL,
      original_price NUMERIC,
      image          TEXT,
      category       TEXT,
      badge          TEXT,
      colors         JSONB DEFAULT '[]',
      sizes          JSONB DEFAULT '[]',
      description    TEXT,
      highlights     JSONB DEFAULT '[]',
      created_at     TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id          TEXT PRIMARY KEY,
      created_at  TIMESTAMPTZ DEFAULT now(),
      customer    JSONB NOT NULL,
      payment     TEXT,
      items       JSONB NOT NULL,
      subtotal    NUMERIC,
      shipping    NUMERIC,
      discount    NUMERIC,
      total       NUMERIC,
      status      TEXT DEFAULT 'pending'
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  console.log('DB ready');
}

// ── Middleware ──
app.use(express.json({ limit: '15mb' })); // base64 images can be large

function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    res.status(401).json({ error: 'Invalid or expired session' });
  }
}

// ── Auth ──
app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  if (password === ADMIN_PASSWORD && (!ADMIN_EMAIL || email === ADMIN_EMAIL || !email)) {
    const token = jwt.sign({ role: 'admin', email: email || ADMIN_EMAIL }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({ token, user: { email: email || ADMIN_EMAIL } });
  }
  res.status(401).json({ error: 'Invalid email or password' });
});

app.get('/api/me', requireAdmin, (req, res) => res.json({ ok: true }));

// ── Products ──
const LIST_COLS = 'id,name,code,price,original_price,image,category,badge,sizes';

// Photos are stored as base64 data URLs in the DB. For the storefront (?pub=1) we replace them with
// small, long-cached image URLs so the JSON stays tiny and each photo is downloaded only once.
const isDataUrl = (s) => typeof s === 'string' && s.startsWith('data:');
const imgVer = (s) => crypto.createHash('md5').update(s).digest('hex').slice(0, 10);

function publicImages(row) {
  const out = { ...row };
  if (isDataUrl(out.image)) out.image = `/api/products/${out.id}/img/main?v=${imgVer(out.image)}`;
  if (Array.isArray(out.colors)) {
    out.colors = out.colors.map((c, i) =>
      c && isDataUrl(c.image) ? { ...c, image: `/api/products/${out.id}/img/c${i}?v=${imgVer(c.image)}` } : c);
  }
  return out;
}

// gzip JSON replies (Express has no compression by default)
function sendJsonGzip(req, res, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.type('application/json');
  if (body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.set('Content-Encoding', 'gzip').set('Vary', 'Accept-Encoding');
    return res.send(zlib.gzipSync(body));
  }
  res.send(body);
}

app.get('/api/products', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT ${LIST_COLS} FROM products ORDER BY id`);
    if (req.query.pub) return sendJsonGzip(req, res, rows.map(publicImages));
    sendJsonGzip(req, res, rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load products' }); }
});

app.get('/api/products/:id/img/:slot', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT image, colors FROM products WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.sendStatus(404);
    const m = req.params.slot.match(/^(main|c(\d+))$/);
    if (!m) return res.sendStatus(404);
    const src = m[1] === 'main' ? rows[0].image : (rows[0].colors || [])[Number(m[2])]?.image;
    const d = isDataUrl(src) && src.match(/^data:([^;,]+);base64,(.*)$/s);
    if (!d) return res.sendStatus(404);
    res.set('Content-Type', d[1]).set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(d[2], 'base64'));
  } catch (e) { console.error(e); res.sendStatus(500); }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    sendJsonGzip(req, res, req.query.pub ? publicImages(rows[0]) : rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load product' }); }
});

app.post('/api/products', requireAdmin, async (req, res) => {
  const p = req.body || {};
  try {
    await pool.query(`
      INSERT INTO products (id,name,code,price,original_price,image,category,badge,colors,sizes,description,highlights)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (id) DO UPDATE SET
        name=$2, code=$3, price=$4, original_price=$5, image=$6, category=$7, badge=$8,
        colors=$9, sizes=$10, description=$11, highlights=$12
    `, [p.id, p.name, p.code, p.price, p.originalPrice, p.image, p.category, p.badge,
        JSON.stringify(p.colors || []), JSON.stringify(p.sizes || []), p.description, JSON.stringify(p.highlights || [])]);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to save product' }); }
});

app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to delete product' }); }
});

// ── Meta Conversions API (server-side tracking) ──
const sha = (v) => v ? crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex') : undefined;
const bdPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.startsWith('0') ? '88' + d : d; };

// Tracking config: set in admin → Settings → Conversion Tracking (Railway variables still work and win).
// These keys are private: never returned by the public /api/settings.
const PRIVATE_TRACKING_KEYS = ['capiToken', 'testEventCode', 'ga4Id', 'ga4Secret'];
let _trackCfg = null, _trackCfgAt = 0;
async function trackingConfig(force) {
  if (!force && _trackCfg && Date.now() - _trackCfgAt < 60000) return _trackCfg;
  const { rows } = await pool.query("SELECT key, value FROM settings WHERE key = ANY($1)", [['pixelId', ...PRIVATE_TRACKING_KEYS]]);
  const s = Object.fromEntries(rows.map(r => [r.key, r.value || '']));
  // A value saved in admin wins; the Railway variable is the fallback
  _trackCfg = {
    pixelId: s.pixelId || '',
    capiToken: s.capiToken || META_CAPI_TOKEN || '',
    testEventCode: s.testEventCode || META_TEST_EVENT_CODE || '',
    ga4Id: s.ga4Id || process.env.GA4_MEASUREMENT_ID || '',
    ga4Secret: s.ga4Secret || process.env.GA4_API_SECRET || '',
    saved: s // raw admin values, for the settings form
  };
  _trackCfgAt = Date.now();
  return _trackCfg;
}

// last result per destination, shown in admin so problems are visible without reading server logs
const trackLog = { meta: null, ga4: null };
const logResult = (dest, event, ok, error) => { trackLog[dest] = { event, ok, error: error || '', at: new Date().toISOString() }; };

// events: [{ event_name, event_id, event_source_url, user_data, custom_data }]
async function sendCapi(req, events, opts = {}) {
  const cfg = await trackingConfig();
  if (!cfg.capiToken || !cfg.pixelId) return { ok: false, error: !cfg.pixelId ? 'Pixel ID not set' : 'CAPI token not set' };
  const ip = req.ip;
  const ua = req.headers['user-agent'];
  const payload = {
    data: events.map(e => ({
      event_name: e.event_name,
      event_time: Math.floor(Date.now() / 1000),
      event_id: e.event_id,
      event_source_url: e.event_source_url,
      action_source: 'website',
      user_data: { client_ip_address: ip, client_user_agent: ua, ...e.user_data },
      custom_data: e.custom_data
    }))
  };
  const testCode = opts.testEventCode || cfg.testEventCode;
  if (testCode) payload.test_event_code = testCode;
  const r = await fetch(`https://graph.facebook.com/v21.0/${cfg.pixelId}/events?access_token=${encodeURIComponent(cfg.capiToken)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const body = await r.text();
  let error = '';
  if (!r.ok) { try { error = JSON.parse(body).error.message; } catch (e) { error = body.slice(0, 300); } console.error('Meta CAPI error', r.status, body); }
  logResult('meta', events[0].event_name, r.ok, error);
  return { ok: r.ok, error };
}

// ── GA4 Measurement Protocol (server-side GA4 events, not blocked by ad blockers) ──
// client_id comes from the visitor's _ga cookie (GA1.1.<id>.<ts> → "<id>.<ts>") so events join their session.
function ga4Ids(req) {
  const c = parseCookies(req.headers.cookie);
  const ga = c._ga || c._cvk_ga || '';
  const m = ga.match(/^GA\d\.\d\.(\d+\.\d+)$/);
  const client_id = m ? m[1] : `${crypto.randomInt(1e8, 2147483647)}.${Math.floor(Date.now() / 1000)}`;
  let session_id;
  for (const [k, v] of Object.entries(c)) {
    if (!/^_ga_[A-Z0-9]+$/.test(k)) continue;
    const s = v.match(/^GS2\.\d\.s(\d+)/) || v.match(/^GS1\.\d\.(\d+)\./); // new and old cookie formats
    if (s) { session_id = s[1]; break; }
  }
  return { client_id, session_id };
}

const GA4_NAMES = { PageView: 'page_view', ViewContent: 'view_item', AddToCart: 'add_to_cart', InitiateCheckout: 'begin_checkout', Purchase: 'purchase' };

async function sendGa4(req, name, data, opts = {}) {
  const cfg = await trackingConfig();
  if (!cfg.ga4Id || !cfg.ga4Secret) return { ok: false, error: 'GA4 Measurement ID / API secret not set' };
  const ev = GA4_NAMES[name];
  if (!ev || ev === 'page_view') return { ok: true }; // page views already come from GA4 in the browser
  const { client_id, session_id } = ga4Ids(req);
  const items = (data.items || []).map(i => ({ item_id: String(i.id), item_name: i.name || undefined, price: Number(i.price) || 0, quantity: Number(i.qty) || 1 }));
  const params = { currency: 'BDT', value: Number(data.value) || 0, items, engagement_time_msec: 1 };
  if (session_id) params.session_id = session_id;
  if (ev === 'purchase') { params.transaction_id = String(data.transaction_id); params.shipping = Number(data.shipping) || 0; }
  if (data.page_location) params.page_location = data.page_location;
  const host = opts.debug ? 'https://www.google-analytics.com/debug/mp/collect' : 'https://www.google-analytics.com/mp/collect';
  const r = await fetch(`${host}?measurement_id=${encodeURIComponent(cfg.ga4Id)}&api_secret=${encodeURIComponent(cfg.ga4Secret)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id, user_id: data.user_id || undefined, events: [{ name: ev, params }] })
  });
  let error = r.ok ? '' : `HTTP ${r.status}`;
  if (opts.debug && r.ok) {
    const j = await r.json().catch(() => ({}));
    const msgs = (j.validationMessages || []).map(m => m.description);
    if (msgs.length) error = msgs.join('; ');
  }
  if (!opts.debug) logResult('ga4', ev, r.ok, error);
  return { ok: r.ok && !error, error };
}

// Browser events relayed here so they are also sent server-side (deduplicated by event_id)
const TRACK_EVENTS = ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout'];
app.post('/api/track', (req, res) => {
  res.json({ ok: true }); // never make the page wait on tracking
  const b = req.body || {};
  if (!TRACK_EVENTS.includes(b.event_name) || !b.event_id) return;
  const c = b.custom_data || {};
  // hashed details of a returning customer (saved in their browser at checkout); only SHA-256 hex accepted
  const ud = {};
  for (const k of ['ph', 'fn', 'ln', 'ct', 'country', 'external_id']) {
    const v = b.ud && b.ud[k];
    if (typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ud[k] = [v];
  }
  sendCapi(req, [{
    event_name: b.event_name,
    event_id: String(b.event_id).slice(0, 64),
    event_source_url: String(b.event_source_url || '').slice(0, 500),
    user_data: { ...ud, fbp: b.fbp || undefined, fbc: b.fbc || undefined },
    custom_data: {
      content_ids: Array.isArray(c.content_ids) ? c.content_ids.slice(0, 50).map(String) : undefined,
      content_name: c.content_name ? String(c.content_name).slice(0, 200) : undefined,
      content_type: c.content_type ? 'product' : undefined,
      num_items: Number.isFinite(Number(c.num_items)) ? Number(c.num_items) : undefined,
      value: Number.isFinite(Number(c.value)) ? Number(c.value) : undefined,
      currency: 'BDT'
    }
  }]).catch(e => console.error('Track failed:', e.message));
  // same event to GA4 server-side
  const ids = Array.isArray(c.content_ids) ? c.content_ids.slice(0, 50).map(String) : [];
  const value = Number.isFinite(Number(c.value)) ? Number(c.value) : 0;
  sendGa4(req, b.event_name, {
    value,
    items: ids.map(id => ({ id, name: ids.length === 1 && c.content_name ? String(c.content_name).slice(0, 100) : undefined,
                             price: ids.length === 1 ? value : 0, qty: 1 })),
    page_location: String(b.event_source_url || '').slice(0, 500) || undefined
  }).catch(e => console.error('GA4 track failed:', e.message));
});

// ── Orders ──
// Anti-fake-order settings (keep in sync with checkout.js)
const FREE_SHIP_THRESHOLD = 5000, SHIP_INSIDE = 60, SHIP_OUTSIDE = 120, COUPON_CODE = 'CVLUXURY', COUPON_RATE = 0.10;
const ORDER_LIMIT_PER_IP = 5, ORDER_LIMIT_WINDOW_MS = 60 * 60 * 1000;   // 5 orders / hour / IP
const DUPLICATE_PHONE_MINUTES = 30;                                      // same phone: wait before next order
const BLOCKED_PHONES = new Set((process.env.BLOCKED_PHONES || '').split(',').map(s => bdPhone(s.trim())).filter(Boolean));

const orderHits = new Map(); // ip -> [timestamps]
function overIpLimit(ip) {
  const now = Date.now();
  const hits = (orderHits.get(ip) || []).filter(t => now - t < ORDER_LIMIT_WINDOW_MS);
  hits.push(now);
  orderHits.set(ip, hits);
  return hits.length > ORDER_LIMIT_PER_IP;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of orderHits) if (!hits.some(t => now - t < ORDER_LIMIT_WINDOW_MS)) orderHits.delete(ip);
}, 10 * 60 * 1000).unref();

app.post('/api/orders', async (req, res) => {
  const o = req.body || {};
  const fail = (code, msg) => res.status(code).json({ error: msg });
  try {
    // 1. Bots fill the hidden honeypot field: pretend success, save nothing
    if (o.website) return res.json({ ok: true });

    // 2. Per-IP rate limit
    if (overIpLimit(req.ip)) return fail(429, 'অনেকবার অর্ডার করার চেষ্টা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।');

    // 3. Validate customer details
    const c = o.customer || {};
    const name = String(c.name || '').trim().slice(0, 100);
    const address = String(c.address || '').trim().slice(0, 500);
    const area = c.area === 'outside' ? 'outside' : 'inside';
    const phone = String(c.phone || '').replace(/[\s-]/g, '');
    if (!name || !address) return fail(400, 'নাম ও ঠিকানা দিন।');
    if (!/^01[3-9]\d{8}$/.test(phone)) return fail(400, 'সঠিক ১১ ডিজিটের মোবাইল নাম্বার দিন।');
    if (!/^CV\d{8}$/.test(String(o.id || ''))) return fail(400, 'Invalid order');
    if (BLOCKED_PHONES.has(bdPhone(phone))) return fail(403, 'এই নাম্বার থেকে অর্ডার নেওয়া যাচ্ছে না। আমাদের সাথে যোগাযোগ করুন।');

    // 4. Same phone ordering again too soon
    const dup = await pool.query(
      "SELECT 1 FROM orders WHERE customer->>'phone' = $1 AND created_at > now() - ($2 || ' minutes')::interval LIMIT 1",
      [phone, String(DUPLICATE_PHONE_MINUTES)]);
    if (dup.rows.length) return fail(429, 'এই নাম্বার থেকে একটু আগেই অর্ডার করা হয়েছে। আমরা শীঘ্রই যোগাযোগ করব।');

    // 5. Prices come from the database, never from the browser
    const req_items = Array.isArray(o.items) ? o.items.slice(0, 50) : [];
    const ids = [...new Set(req_items.map(i => String(i && i.id)))];
    if (!req_items.length || ids.some(id => !/^\d{1,18}$/.test(id))) return fail(400, 'Invalid cart');
    const { rows: prods } = await pool.query('SELECT id,name,price,image FROM products WHERE id = ANY($1::bigint[])', [ids]);
    const byId = new Map(prods.map(p => [String(p.id), p]));
    const items = [];
    for (const i of req_items) {
      const p = byId.get(String(i.id));
      const qty = Math.floor(Number(i.qty));
      if (!p || !(qty >= 1 && qty <= 20)) return fail(400, 'কার্টের কোনো পণ্য পাওয়া যায়নি। কার্ট রিফ্রেশ করুন।');
      items.push({ id: i.id, name: p.name, qty, size: i.size ? String(i.size).slice(0, 30) : null,
                   color: i.color ? String(i.color).slice(0, 30) : null, price: Number(p.price), image: p.image });
    }
    const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
    const shipping = subtotal >= FREE_SHIP_THRESHOLD ? 0 : (area === 'outside' ? SHIP_OUTSIDE : SHIP_INSIDE);
    const discount = String(o.coupon || '').toUpperCase() === COUPON_CODE ? Math.round(subtotal * COUPON_RATE) : 0;
    const total = subtotal + shipping - discount;

    await pool.query(`
      INSERT INTO orders (id,customer,payment,items,subtotal,shipping,discount,total,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    `, [o.id, JSON.stringify({ name, phone, address, area }), 'cod', JSON.stringify(items),
        subtotal, shipping, discount, total, 'pending']);
    res.json({ ok: true });

    // Server-side Purchase (same event_id as the browser Purchase → Meta deduplicates)
    const cu = { name, phone, address, area };
    const t = o.tracking || {};
    const [fn, ...rest] = name.split(/\s+/);
    sendCapi(req, [{
      event_name: 'Purchase',
      event_id: String(o.id),
      event_source_url: String(t.url || '').slice(0, 500),
      user_data: {
        ph: sha(bdPhone(cu.phone)) ? [sha(bdPhone(cu.phone))] : undefined,
        fn: sha(fn) ? [sha(fn)] : undefined,
        ln: sha(rest.join(' ')) ? [sha(rest.join(' '))] : undefined,
        ct: cu.area === 'inside' ? [sha('dhaka')] : undefined, // checkout only asks inside/outside Dhaka
        external_id: sha(bdPhone(cu.phone)) ? [sha(bdPhone(cu.phone))] : undefined,
        country: [sha('bd')],
        fbp: t.fbp || undefined,
        fbc: t.fbc || undefined
      },
      custom_data: {
        content_ids: items.map(i => String(i.id)),
        content_type: 'product',
        contents: items.map(i => ({ id: String(i.id), quantity: Number(i.qty) || 1, item_price: Number(i.price) || 0 })),
        num_items: items.reduce((s, i) => s + (Number(i.qty) || 0), 0),
        value: total,
        currency: 'BDT'
      }
    }]).catch(e => console.error('Purchase CAPI failed:', e.message));
    sendGa4(req, 'Purchase', {
      transaction_id: o.id, value: total, shipping, items, page_location: String(t.url || '').slice(0, 500) || undefined
    }).catch(e => console.error('Purchase GA4 failed:', e.message));
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to place order' }); }
});

app.get('/api/orders', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM orders ORDER BY created_at DESC');
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load orders' }); }
});

app.patch('/api/orders/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [req.body.status, req.params.id]);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to update order' }); }
});

app.delete('/api/orders/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to delete order' }); }
});

// ── Site settings (contact info, social links) ──
const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'address', 'facebook', 'instagram', 'youtube', 'tiktok', 'pixelId'];

app.get('/api/settings', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT key, value FROM settings');
    const out = {};
    rows.forEach(r => { if (SETTING_KEYS.includes(r.key)) out[r.key] = r.value; });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load settings' }); }
});

app.put('/api/settings', requireAdmin, async (req, res) => {
  const body = req.body || {};
  try {
    for (const k of SETTING_KEYS) {
      if (typeof body[k] !== 'string') continue;
      await pool.query(`
        INSERT INTO settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = $2
      `, [k, k === 'pixelId' ? body[k].replace(/\D/g, '').slice(0, 20) : body[k].trim().slice(0, 300)]);
    }
    _trackCfg = null; // pixel id may have changed
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to save settings' }); }
});

// ── Conversion tracking config (admin only; secrets are never sent back in full) ──
const mask = (s) => s ? '••••' + s.slice(-4) : '';
app.get('/api/tracking', requireAdmin, async (req, res) => {
  try {
    const cfg = await trackingConfig(true);
    const s = cfg.saved || {};
    res.json({
      // only what was saved in admin; Railway values are reported via fromEnv
      pixelId: cfg.pixelId, ga4Id: s.ga4Id || '', testEventCode: s.testEventCode || '',
      capiToken: mask(s.capiToken), ga4Secret: mask(s.ga4Secret),
      fromEnv: { capiToken: !!META_CAPI_TOKEN, ga4Id: !!process.env.GA4_MEASUREMENT_ID, ga4Secret: !!process.env.GA4_API_SECRET, testEventCode: !!META_TEST_EVENT_CODE },
      last: trackLog
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to load tracking settings' }); }
});

app.put('/api/tracking', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const clean = {
    capiToken: v => v.replace(/\s/g, '').slice(0, 500),
    testEventCode: v => v.replace(/[^\w]/g, '').slice(0, 40),
    ga4Id: v => v.trim().toUpperCase().slice(0, 20),
    ga4Secret: v => v.trim().slice(0, 100)
  };
  try {
    if (b.ga4Id && !/^G-[A-Z0-9]{4,15}$/.test(clean.ga4Id(b.ga4Id))) return res.status(400).json({ error: 'GA4 Measurement ID looks like G-XXXXXXXXXX' });
    for (const k of PRIVATE_TRACKING_KEYS) {
      if (typeof b[k] !== 'string' || b[k].startsWith('••••')) continue; // masked value = unchanged
      await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [k, clean[k](b[k])]);
    }
    _trackCfg = null;
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to save tracking settings' }); }
});

// Sends one test event to each destination and reports what came back
app.post('/api/tracking/test', requireAdmin, async (req, res) => {
  const cfg = await trackingConfig(true).catch(() => null);
  if (!cfg) return res.status(500).json({ error: 'Could not read settings' });
  const id = 'test-' + Date.now();
  const meta = await sendCapi(req, [{
    event_name: 'PageView', event_id: id, event_source_url: `${req.protocol}://${req.get('host')}/`, user_data: {}, custom_data: {}
  }], { testEventCode: cfg.testEventCode }).catch(e => ({ ok: false, error: e.message }));
  const ga4 = await sendGa4(req, 'ViewContent', { value: 1, items: [{ id: 'test', name: 'Test', price: 1, qty: 1 }] }, { debug: true })
    .catch(e => ({ ok: false, error: e.message }));
  res.json({ meta, ga4, testEventCode: cfg.testEventCode });
});

// ── Durable tracking cookies ──
// Safari/iOS deletes cookies written by JavaScript after 7 days, so returning visitors look new to
// Meta/GA. Re-issuing _fbp / _fbc / _ga from the server (HTTP cookies) keeps them for ~13 months.
const TRACK_COOKIE_MAX_AGE = 395 * 24 * 60 * 60; // seconds
function parseCookies(h) {
  const out = {};
  String(h || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i <= 0) return;
    const v = p.slice(i + 1).trim();
    try { out[p.slice(0, i).trim()] = decodeURIComponent(v); } catch (e) { out[p.slice(0, i).trim()] = v; } // malformed cookie must not break the page
  });
  return out;
}
app.use((req, res, next) => {
  const isPage = req.method === 'GET' && (req.path === '/' || /\.html$/.test(req.path) || !/\.[a-z0-9]+$/i.test(req.path)) && !req.path.startsWith('/api/');
  if (!isPage || /admin/i.test(req.path)) return next();
  const c = parseCookies(req.headers.cookie);
  const opts = `; Max-Age=${TRACK_COOKIE_MAX_AGE}; Path=/; SameSite=Lax${req.secure ? '; Secure' : ''}`;
  const set = [];
  // Cookie keeper: Meta/GA scripts rewrite _fbp/_ga from JavaScript on every page, and Safari caps
  // any JS-written cookie at 7 days. We also keep an HttpOnly copy (_cvk_*) that scripts can't touch,
  // so if Safari drops the original we restore the same id instead of the visitor looking new.
  const keep = `; Max-Age=${TRACK_COOKIE_MAX_AGE}; Path=/; SameSite=Lax; HttpOnly${req.secure ? '; Secure' : ''}`;
  const FBP_RE = /^fb\.\d\.\d+\.\d+$/, FBC_RE = /^fb\.\d\.\d+\.[\w-]+$/, GA_RE = /^GA\d\.\d\.\d+\.\d+$/;
  const pick = (name, backup, re) => re.test(c[name] || '') ? c[name] : (re.test(c[backup] || '') ? c[backup] : '');

  const fbp = pick('_fbp', '_cvk_fbp', FBP_RE)
    || `fb.1.${Date.now()}.${crypto.randomInt(1e9, 1e10 - 1)}${crypto.randomInt(0, 10)}`; // same format Meta's pixel uses
  set.push(`_fbp=${fbp}${opts}`, `_cvk_fbp=${fbp}${keep}`);

  const fbclid = typeof req.query.fbclid === 'string' ? req.query.fbclid.slice(0, 500) : '';
  const fbc = (fbclid && /^[\w-]+$/.test(fbclid)) ? `fb.1.${Date.now()}.${fbclid}` : pick('_fbc', '_cvk_fbc', FBC_RE);
  if (fbc) set.push(`_fbc=${fbc}${opts}`, `_cvk_fbc=${fbc}${keep}`);

  // GA4 client id: create it on the first visit too (gtag reuses an existing _ga), and keep the
  // per-property session cookies (_ga_XXXXXXX) alive as well
  const ga = pick('_ga', '_cvk_ga', GA_RE)
    || `GA1.1.${crypto.randomInt(1e8, 2147483647)}.${Math.floor(Date.now() / 1000)}`;
  set.push(`_ga=${ga}${opts}`, `_cvk_ga=${ga}${keep}`);
  for (const [k, v] of Object.entries(c)) {
    if (/^_ga_[A-Z0-9]{4,20}$/.test(k) && /^[\w.$-]{1,200}$/.test(v)) set.push(`${k}=${v}${opts}`);
  }
  res.append('Set-Cookie', set);
  next();
});

// ── Static site ──
// The site is served from the project folder, so keep the backend's own files private
app.use((req, res, next) => {
  if (/^\/(server\.js|package(-lock)?\.json|node_modules(\/|$))/i.test(req.path)) return res.sendStatus(404);
  next();
});
// `extensions: ['html']` lets /admin, /checkout, /product resolve to the .html files.
// Browser caching: pages always revalidate (a new deploy shows at once); files the pages link
// with ?v=N are kept 30 days (bump N whenever such a file changes); anything else for a day.
app.use(express.static(__dirname, {
  extensions: ['html'],
  cacheControl: false,
  setHeaders(res, file) {
    if (/\.html$/i.test(file)) res.set('Cache-Control', 'no-cache');
    else if (res.req && res.req.query.v) res.set('Cache-Control', 'public, max-age=2592000');
    else res.set('Cache-Control', 'public, max-age=86400');
  }
}));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ── Start ──
initDb()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log('CV Luxury server running on ' + PORT)))
  .catch(err => { console.error('DB init failed:', err); app.listen(PORT, '0.0.0.0', () => console.log('Server up (DB error) on ' + PORT)); });
