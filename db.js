/* ========================================
   CV LUXURY SHOP - API Data Layer (Railway)
   Talks to the Node/Express backend (/api/*)
   backed by PostgreSQL. Shared by all pages.
   ======================================== */

const API = ''; // same origin (server serves both site + API)
const TOKEN_KEY = 'cv_admin_token';

function getToken() { return localStorage.getItem(TOKEN_KEY); }
function setToken(t) { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); }

async function apiGet(path, auth) {
  const headers = {};
  if (auth) headers.Authorization = 'Bearer ' + getToken();
  const r = await fetch(API + path, { headers });
  if (!r.ok) throw new Error('GET ' + path + ' -> ' + r.status);
  return r.json();
}

async function apiSend(method, path, body, auth) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = 'Bearer ' + getToken();
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) {
    let msg = method + ' ' + path + ' -> ' + r.status;
    try { const j = await r.json(); if (j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  return r.json().catch(() => ({}));
}

// ── Normalizers (handle values typed with commas, spaces or newlines) ──
function normalizeSizes(arr) {
  const out = [];
  const add = (sz, stock) => {
    sz = String(sz).trim();
    if (!sz) return;
    let s = null;
    if (stock !== null && stock !== undefined && stock !== '') {
      s = Number(stock);
      if (isNaN(s) || s < 0) s = null;
    }
    out.push({ size: sz, stock: s });
  };
  (Array.isArray(arr) ? arr : []).forEach(raw => {
    if (raw && typeof raw === 'object' && raw.size != null) { add(raw.size, raw.stock); return; }
    String(raw).split(/[,\n]+/).forEach(part => {
      part = part.trim();
      if (!part) return;
      if (/^[\d\s.]+$/.test(part) && /\s/.test(part)) {
        part.split(/\s+/).forEach(t => { if (t) add(t, null); });
      } else { add(part, null); }
    });
  });
  return out.length ? out : [{ size: 'One Size', stock: null }];
}

function isColorToken(x) {
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(x) || /^[A-Za-z]{3,}$/.test(x);
}
function normalizeColors(arr) {
  const out = [];
  const add = (val, image) => {
    val = String(val).trim();
    if (!isColorToken(val)) return;
    out.push({ color: val, image: (image && String(image).trim()) ? String(image).trim() : null });
  };
  (Array.isArray(arr) ? arr : []).forEach(raw => {
    if (raw && typeof raw === 'object' && raw.color != null) { add(raw.color, raw.image); return; }
    String(raw).split(/[,\s\n/:]+/).forEach(x => add(x, null));
  });
  return out;
}

// ── Field mapping (DB snake_case -> app camelCase) ──
function mapProductRow(r) {
  return {
    id: Number(r.id), // Postgres BIGINT comes back as a string; normalise to number
    name: r.name,
    code: r.code || '',
    price: Number(r.price),
    originalPrice: r.original_price != null ? Number(r.original_price) : Number(r.price),
    image: r.image || '',
    category: r.category || 'accessories',
    badge: r.badge || 'in-stock',
    colors: normalizeColors(r.colors),
    sizes: normalizeSizes(r.sizes),
    description: r.description || '',
    highlights: Array.isArray(r.highlights) ? r.highlights : []
  };
}

// ── Products ──
async function dbGetProducts() {
  // pub=1: photos come back as small cacheable image URLs instead of base64 blobs
  const rows = await apiGet('/api/products?pub=1');
  return (rows || []).map(mapProductRow);
}

// pub=true for the storefront; the admin editor needs the raw stored images
async function dbGetProduct(id, pub) {
  const row = await apiGet('/api/products/' + encodeURIComponent(id) + (pub ? '?pub=1' : ''));
  return mapProductRow(row);
}

async function dbSaveProduct(p) {
  await apiSend('POST', '/api/products', p, true);
}

async function dbDeleteProduct(id) {
  await apiSend('DELETE', '/api/products/' + encodeURIComponent(id), null, true);
}

async function dbNextProductId() {
  const rows = await apiGet('/api/products');
  const max = (rows || []).reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
  return max + 1;
}

// ── Orders ──
async function dbInsertOrder(order) {
  await apiSend('POST', '/api/orders', order, false);
}

async function dbGetOrders() {
  const rows = await apiGet('/api/orders', true);
  // Postgres NUMERIC comes back as a string — coerce so sums add instead of concatenating
  return (rows || []).map(o => ({
    ...o,
    total: Number(o.total) || 0,
    items: (Array.isArray(o.items) ? o.items : []).map(i => ({ ...i, qty: Number(i.qty) || 0, price: Number(i.price) || 0 })),
    date: o.created_at
  }));
}

async function dbUpdateOrderStatus(id, status) {
  await apiSend('PATCH', '/api/orders/' + encodeURIComponent(id), { status }, true);
}

async function dbDeleteOrder(id) {
  await apiSend('DELETE', '/api/orders/' + encodeURIComponent(id), null, true);
}

// ── Site settings (contact info) ──
async function dbGetSettings() {
  return apiGet('/api/settings');
}

async function dbSaveSettings(s) {
  await apiSend('PUT', '/api/settings', s, true);
}

// ── Meta Pixel (ID is set in admin → Settings) ──
let _pixelResolve, _pixelId = '';
const pixelReady = new Promise(r => { _pixelResolve = r; });

// ── Manual advanced matching ──
// Customer details from checkout, kept ONLY as SHA-256 hashes in this browser so later visits match too.
// Normalised exactly like server.js (trim + lowercase, phone as 8801XXXXXXXXX) so browser and server agree.
const UD_KEY = 'cv_ud';
const UD_FIELDS = ['ph', 'fn', 'ln', 'ct', 'country', 'external_id'];
function savedUserData() {
  try {
    const u = JSON.parse(localStorage.getItem(UD_KEY) || '{}') || {};
    const out = {};
    UD_FIELDS.forEach(k => { if (/^[a-f0-9]{64}$/.test(u[k] || '')) out[k] = u[k]; });
    return out;
  } catch (e) { return {}; }
}
async function sha256(v) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(v).trim().toLowerCase()));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Call with { name, phone, area } when the customer places an order
async function setPixelUserData(c) {
  try {
    if (!(window.crypto && crypto.subtle)) return;
    const d = String(c.phone || '').replace(/\D/g, '');
    const phone = d.startsWith('0') ? '88' + d : d;
    const [first, ...rest] = String(c.name || '').trim().split(/\s+/);
    const ud = { country: await sha256('bd') };
    if (phone) ud.ph = ud.external_id = await sha256(phone);
    if (first) ud.fn = await sha256(first);
    if (rest.length) ud.ln = await sha256(rest.join(' '));
    if (c.area === 'inside') ud.ct = await sha256('dhaka');
    localStorage.setItem(UD_KEY, JSON.stringify(ud));
    if (await pixelReady && window.fbq && _pixelId) fbq('init', _pixelId, ud); // updates the data on later events
  } catch (e) { /* tracking must never break checkout */ }
}

function initPixel(id) {
  if (window.fbq) return;
  _pixelId = id;
  !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
  // Without this, Meta's automatic matching reads the shop's own email (footer/menu mailto link)
  // and sends it as EVERY visitor's email, which ruins event matching. Events here are all sent manually.
  fbq('set', 'autoConfig', false, id);
  fbq('init', id, savedUserData()); // returning customers: hashed details from their last order
  // Events Manager's Event Setup Tool has click rules ("Place Order" → Purchase, "Buy Now" → InitiateCheckout).
  // They send a second copy of events this code already sends, without event_id, so Meta counts them twice
  // (and the Purchase goes out even if the order fails). Meta's config re-adds the rules after it loads,
  // so clear them right before every click is handled (capture phase runs before the pixel's listener).
  window.addEventListener('click', () => { try { fbq('set', 'estRules', id, []); } catch (e) {} }, true);
  // PageView goes out right away so it always precedes ViewContent / AddToCart queued earlier
  sendPixelEvent('PageView', {}, newEventId(), true);
}

function getCookie(name) {
  const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}

// Meta browser id (_fbp) and click id (_fbc), used to match server events to the browser
function fbIdentifiers() {
  let fbc = getCookie('_fbc');
  const click = new URLSearchParams(location.search).get('fbclid');
  if (!fbc && click) fbc = 'fb.1.' + Date.now() + '.' + click;
  return { fbp: getCookie('_fbp'), fbc, url: location.href };
}

function newEventId() {
  return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2);
}

// Safe to call anywhere: does nothing when no Pixel ID is configured.
// Sends the event from the browser AND to our server (Conversions API) with a shared event_id.
// Purchase is sent from the server when the order is saved, so pass opts.eventID and serverToo=false.
function trackPixel(name, params, opts, serverToo = true) {
  const eventID = (opts && opts.eventID) || newEventId();
  pushGa4(name, params || {}, eventID); // GA4 via GTM works even without a Pixel ID
  pixelReady.then(ok => { if (ok) sendPixelEvent(name, params || {}, eventID, serverToo); });
}

function sendPixelEvent(name, params, eventID, serverToo) {
  if (window.fbq) fbq('track', name, params, { eventID });
  if (!serverToo) return;
  const relay = () => {
    const ids = fbIdentifiers();
    fetch('/api/track', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, // keepalive survives page navigation
      body: JSON.stringify({ event_name: name, event_id: eventID, event_source_url: ids.url, fbp: ids.fbp, fbc: ids.fbc, ud: savedUserData(), custom_data: params })
    }).catch(() => {});
  };
  // _fbp is normally set already (server sets it on page load); only wait for it on the very first hit
  if (getCookie('_fbp')) relay(); else setTimeout(relay, 400);
}

// Same events as GA4 ecommerce events in the GTM dataLayer (view_item, add_to_cart, begin_checkout, purchase)
const GA4_EVENT = { ViewContent: 'view_item', AddToCart: 'add_to_cart', InitiateCheckout: 'begin_checkout', Purchase: 'purchase' };
function pushGa4(name, p, eventID) {
  const ev = GA4_EVENT[name];
  if (!ev) return;
  const items = Array.isArray(p.contents) && p.contents.length
    ? p.contents.map(c => ({ item_id: String(c.id), price: Number(c.item_price) || 0, quantity: Number(c.quantity) || 1 }))
    : (p.content_ids || []).map(id => ({ item_id: String(id), item_name: p.content_name, price: Number(p.value) || 0, quantity: 1 }));
  const ecommerce = { currency: p.currency || 'BDT', value: Number(p.value) || 0, items };
  if (ev === 'purchase') ecommerce.transaction_id = eventID;
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ ecommerce: null }); // clear the previous ecommerce object (GTM recommendation)
  window.dataLayer.push({ event: ev, ecommerce });
}

// Fills elements marked data-s-text / data-s-href with saved settings.
// Blank or missing values leave the page's built-in default untouched.
async function applySiteSettings() {
  let s;
  try { s = await dbGetSettings(); } catch (e) { _pixelResolve(false); return; }
  if (s.pixelId && !/admin/i.test(location.pathname)) { initPixel(s.pixelId); _pixelResolve(true); } else { _pixelResolve(false); }
  // digits only; a local 01XXXXXXXXX number gets Bangladesh's 88 country code (wa.me / tel: need it)
  const digits = (v) => { const d = String(v || '').replace(/[^\d]/g, ''); return d.startsWith('0') ? '88' + d : d; };
  const vals = { ...s };
  if (s.phone) vals.phoneRaw = '+' + digits(s.phone);
  if (s.whatsapp || s.phone) vals.whatsappRaw = digits(s.whatsapp || s.phone);
  document.querySelectorAll('[data-s-text]').forEach(el => {
    const v = vals[el.dataset.sText];
    if (v) el.textContent = v;
  });
  document.querySelectorAll('[data-s-href]').forEach(el => {
    const tpl = el.dataset.sHref;
    const key = (tpl.match(/\{(\w+)\}/) || [])[1];
    if (tpl === '{' + key + '}' && !/^https?:\/\//i.test(vals[key] || '')) return; // social links must be http(s)
    if (key && vals[key]) el.href = tpl.replace('{' + key + '}', vals[key]);
  });
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applySiteSettings);
  else applySiteSettings();
}

// ── Auth (admin) ──
async function dbSignIn(email, password) {
  try {
    const res = await apiSend('POST', '/api/login', { email, password }, false);
    setToken(res.token);
    return { error: null };
  } catch (e) {
    return { error: { message: e.message || 'Invalid email or password' } };
  }
}

async function dbSignOut() {
  setToken(null);
}

async function dbGetUser() {
  if (!getToken()) return null;
  try { await apiGet('/api/me', true); return { email: 'admin' }; }
  catch (e) { setToken(null); return null; }
}

// ── Catalogue loader for storefront pages ──
const CATALOGUE_CACHE = 'cv_catalogue_cache';

async function loadCatalogue() {
  try {
    const list = await dbGetProducts();
    PRODUCTS.length = 0;
    list.forEach(p => PRODUCTS.push(p));
    try { sessionStorage.setItem(CATALOGUE_CACHE, JSON.stringify(list)); } catch (e) {}
  } catch (e) {
    console.error('Catalogue load failed:', e);
    let cached = null;
    try { cached = JSON.parse(sessionStorage.getItem(CATALOGUE_CACHE)); } catch (e2) {}
    if (Array.isArray(cached) && cached.length) {
      PRODUCTS.length = 0;
      cached.forEach(p => PRODUCTS.push(p));
    } else if (!PRODUCTS.length) {
      DEFAULT_PRODUCTS.forEach(p => PRODUCTS.push({
        ...p,
        sizes: normalizeSizes(p.sizes),
        colors: normalizeColors(p.colors)
      }));
    }
  }
  return PRODUCTS;
}

// ── Instant product pages ──
// The shop page warms a per-product cache (hover / touch / tap), and product.html paints from it at once.
const PRODUCT_CACHE = 'cv_prod_';

function cacheProduct(p) {
  try { sessionStorage.setItem(PRODUCT_CACHE + p.id, JSON.stringify(p)); } catch (e) {}
}
function readCachedProduct(id) {
  try { return JSON.parse(sessionStorage.getItem(PRODUCT_CACHE + id)); } catch (e) { return null; }
}
function readCachedCatalogue() {
  try { const l = JSON.parse(sessionStorage.getItem(CATALOGUE_CACHE)); return Array.isArray(l) ? l : []; } catch (e) { return []; }
}

const _prefetching = new Set();
function prefetchProduct(id) {
  if (!id || _prefetching.has(id)) return;
  _prefetching.add(id);
  dbGetProduct(id, true).then(cacheProduct).catch(() => _prefetching.delete(id));
}
if (typeof document !== 'undefined' && !/admin/i.test(location.pathname)) {
  const warm = (e) => {
    const a = e.target.closest && e.target.closest('a[href*="product.html?id="]');
    if (a) prefetchProduct(Number(new URL(a.href, location.href).searchParams.get('id')));
  };
  document.addEventListener('pointerover', warm, { passive: true });
  document.addEventListener('touchstart', warm, { passive: true });
  document.addEventListener('pointerdown', warm, { passive: true });
}
