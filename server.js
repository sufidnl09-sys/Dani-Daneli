const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');

const app = express();
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const env = process.env;
const products = (() => { try { return JSON.parse(env.PRODUCTS_JSON || '{}'); } catch { throw new Error('PRODUCTS_JSON must be valid JSON'); } })();
const dbDir = path.join(__dirname, 'data');
fs.mkdirSync(dbDir, { recursive: true });
const db = new Database(path.join(dbDir, 'orders.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS orders (
 reference TEXT PRIMARY KEY, product_key TEXT NOT NULL, sku TEXT NOT NULL,
 customer_no TEXT NOT NULL, email TEXT NOT NULL, contact TEXT NOT NULL,
 amount_myr REAL NOT NULL, bill_code TEXT UNIQUE, payment_status TEXT NOT NULL,
 fulfillment_status TEXT NOT NULL DEFAULT 'not_started', supplier_ref TEXT UNIQUE,
 supplier_message TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`);

const setOrder = db.prepare(`UPDATE orders SET payment_status=@payment_status,
 fulfillment_status=@fulfillment_status, supplier_message=@supplier_message,
 updated_at=CURRENT_TIMESTAMP WHERE reference=@reference`);
const digiflazzPriceCache = { at: 0, data: null };
const priceTTL = 60_000;

function required(name) {
  const value = env[name];
  if (!value) throw Object.assign(new Error(`Server is missing ${name}`), { status: 503 });
  return value;
}
function validPattern(pattern, value) {
  try { return new RegExp(pattern).test(String(value || '')); } catch { return false; }
}
function moneyQuote(idr) {
  const fx = Number(env.IDR_PER_MYR);
  const markup = Number(env.MARKUP_PERCENT ?? 10);
  if (!(fx > 0) || !Number.isFinite(markup) || markup < 0) throw Object.assign(new Error('Store pricing is not configured'), { status: 503 });
  return Math.ceil((Number(idr) * (1 + markup / 100) / fx) * 100) / 100;
}
function signDigiflazz(ref) {
  return crypto.createHash('md5').update(required('DIGIFLAZZ_USERNAME') + required('DIGIFLAZZ_API_KEY') + ref).digest('hex');
}
async function digiflazzRequest(endpoint, payload) {
  const response = await fetch(`https://api.digiflazz.com/v1/${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Digiflazz HTTP ${response.status}`);
  return response.json();
}
async function getSupplierPrices() {
  if (digiflazzPriceCache.data && Date.now() - digiflazzPriceCache.at < priceTTL) return digiflazzPriceCache.data;
  const username = required('DIGIFLAZZ_USERNAME');
  const key = required('DIGIFLAZZ_API_KEY');
  const sign = crypto.createHash('md5').update(username + key + 'pricelist').digest('hex');
  const result = await digiflazzRequest('price-list', { cmd: env.DIGIFLAZZ_PRICE_CATEGORY || 'prepaid', username, sign });
  const rows = result.data;
  if (!Array.isArray(rows)) throw new Error('Digiflazz price list response was unexpected');
  digiflazzPriceCache.data = rows;
  digiflazzPriceCache.at = Date.now();
  return rows;
}
function available(row) {
  return row && String(row.buyer_product_status).toLowerCase() === 'true' && String(row.seller_product_status).toLowerCase() === 'true';
}
function publicProduct(product, row) {
  const price = Number(row.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  return { key: product.key, name: product.name, game: product.game, currency: product.currency,
    amount: Number(product.amount), priceMyr: moneyQuote(price) };
}
function makeCustomerNo(product, fields) {
  let value = String(product.customerNo || '{id}').replaceAll('{id}', fields.id).replaceAll('{zone}', fields.zone || '');
  if (!value || value.includes('{')) throw Object.assign(new Error('Product ID format is not configured'), { status: 503 });
  return value;
}
function randomRef(prefix) { return `${prefix}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`; }

app.get('/api/catalog', async (_req, res, next) => {
  try {
    const rows = await getSupplierPrices();
    const bySku = new Map(rows.map(row => [row.buyer_sku_code, row]));
    const catalog = [];
    for (const [key, product] of Object.entries(products)) {
      if (!product || !product.sku) continue;
      const row = bySku.get(product.sku);
      if (!available(row)) continue;
      const item = publicProduct({ ...product, key }, row);
      if (item) catalog.push(item);
    }
    res.json({ products: catalog, currency: 'MYR' });
  } catch (error) { next(error); }
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { productKey, id, zone = '', email = '', contact = '' } = req.body || {};
    const product = products[String(productKey || '')];
    if (!product || !product.sku) return res.status(400).json({ error: 'Pakej tidak tersedia.' });
    if (!validPattern(product.idPattern || '^\\d{5,15}$', id)) return res.status(400).json({ error: 'Semak Player/User ID anda.' });
    if (product.zonePattern && !validPattern(product.zonePattern, zone)) return res.status(400).json({ error: 'Semak Zone ID anda.' });
    if (email && (String(email).length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return res.status(400).json({ error: 'Alamat e-mel tidak sah.' });
    if (String(contact).length > 100) return res.status(400).json({ error: 'Maklumat hubungan terlalu panjang.' });

    const prices = await getSupplierPrices();
    const row = prices.find(item => item.buyer_sku_code === product.sku);
    if (!available(row)) return res.status(409).json({ error: 'Pakej ini tidak tersedia buat masa ini.' });
    const amount = moneyQuote(Number(row.price));
    if (!Number.isFinite(amount) || amount <= 0) return res.status(503).json({ error: 'Harga tidak dapat dikira.' });

    const reference = randomRef('DS');
    const customerNo = makeCustomerNo(product, { id: String(id), zone: String(zone) });
    const base = required('PUBLIC_BASE_URL').replace(/\/$/, '');
    const callback = `${base}/api/payment/callback?token=${encodeURIComponent(required('CALLBACK_TOKEN'))}`;
    const isSandbox = String(env.TOYYIBPAY_SANDBOX).toLowerCase() !== 'false';
    const url = isSandbox ? 'https://dev.toyyibpay.com/index.php/api/createBill' : 'https://toyyibpay.com/index.php/api/createBill';
    const form = new URLSearchParams({
      userSecretKey: required('TOYYIBPAY_SECRET_KEY'), categoryCode: required('TOYYIBPAY_CATEGORY_CODE'),
      billName: `Daneli ${product.game} ${product.amount}`.slice(0, 30),
      billDescription: `Top-up ${product.name} - ${reference}`.slice(0, 200),
      billPriceSetting: '1', billPayorInfo: '1', billAmount: String(Math.round(amount * 100)),
      billReturnUrl: `${base}/?order=${encodeURIComponent(reference)}`,
      billCallbackUrl: callback, billExternalReferenceNo: reference,
      billTo: String(contact || 'Customer').slice(0, 100), billEmail: String(email || 'customer@example.com').slice(0, 100),
      billPhone: String(contact || '').replace(/[^\d+]/g, '').slice(0, 20), billSplitPayment: '0', billSplitPaymentArgs: ''
    });
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`ToyyibPay HTTP ${response.status}`);
    const data = await response.json();
    const billCode = data?.[0]?.BillCode || data?.[0]?.billcode || data?.BillCode || data?.billcode;
    if (!billCode) throw new Error(`ToyyibPay bill creation failed: ${JSON.stringify(data).slice(0, 300)}`);

    db.prepare(`INSERT INTO orders(reference,product_key,sku,customer_no,email,contact,amount_myr,bill_code,payment_status)
      VALUES(?,?,?,?,?,?,?,?, 'unpaid')`).run(reference, String(productKey), product.sku, customerNo,
      String(email), String(contact), amount, String(billCode));
    res.status(201).json({ reference, paymentUrl: `${isSandbox ? 'https://dev.toyyibpay.com' : 'https://toyyibpay.com'}/${encodeURIComponent(String(billCode))}`, amountMyr: amount });
  } catch (error) { next(error); }
});

async function fulfill(order) {
  // Atomic claim ensures repeated payment notifications never submit a second top-up.
  const claim = db.prepare(`UPDATE orders SET fulfillment_status='processing', supplier_ref=?, updated_at=CURRENT_TIMESTAMP
    WHERE reference=? AND payment_status='paid' AND fulfillment_status='not_started'`).run(order.reference, order.reference);
  if (!claim.changes) return;
  try {
    const data = await digiflazzRequest('transaction', {
      username: required('DIGIFLAZZ_USERNAME'), buyer_sku_code: order.sku,
      customer_no: order.customer_no, ref_id: order.reference, sign: signDigiflazz(order.reference),
      ...(String(env.DIGIFLAZZ_TESTING).toLowerCase() === 'false' ? {} : { testing: true })
    });
    const result = data?.data || {};
    const status = String(result.status || '').toLowerCase();
    const fulfillment = status === 'sukses' || status === 'success' ? 'delivered' : status === 'pending' ? 'pending' : status === ' gagal' || status === 'gagal' || status === 'failed' ? 'failed' : 'pending';
    db.prepare(`UPDATE orders SET fulfillment_status=?, supplier_message=?, updated_at=CURRENT_TIMESTAMP WHERE reference=?`)
      .run(fulfillment, String(result.message || result.rc || 'Supplier response received').slice(0, 500), order.reference);
  } catch (error) {
    db.prepare(`UPDATE orders SET fulfillment_status='pending', supplier_message=?, updated_at=CURRENT_TIMESTAMP WHERE reference=?`)
      .run(`Supplier request needs reconciliation: ${String(error.message).slice(0, 300)}`, order.reference);
  }
}

app.post('/api/payment/callback', async (req, res, next) => {
  try {
    const expected = required('CALLBACK_TOKEN');
    const got = String(req.query.token || '');
    if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) return res.sendStatus(401);
    const body = req.body || {};
    const billCode = String(body.billcode || body.billCode || '');
    const reference = String(body.billExternalReferenceNo || body.billExternalReferenceNO || '');
    const order = db.prepare('SELECT * FROM orders WHERE reference=? AND bill_code=?').get(reference, billCode);
    if (!order) return res.sendStatus(404);
    const paidStatus = String(body.status || body.billpaymentStatus || '') === '1';
    const paidAmount = Number(body.billpaymentAmount || body.amount || 0);
    // ToyyibPay amount fields may be expressed in RM or sen. Require an exact match in either representation.
    const amountMatches = Math.abs(paidAmount - order.amount_myr) < 0.011 || Math.abs(paidAmount / 100 - order.amount_myr) < 0.011;
    if (!paidStatus || !amountMatches) return res.status(200).send('Ignored: payment not confirmed or amount mismatch');
    const update = db.prepare(`UPDATE orders SET payment_status='paid', updated_at=CURRENT_TIMESTAMP WHERE reference=? AND payment_status='unpaid'`).run(reference);
    if (update.changes) await fulfill(order);
    res.status(200).send('OK');
  } catch (error) { next(error); }
});

app.get('/api/orders/:reference', (req, res) => {
  const order = db.prepare('SELECT reference,payment_status,fulfillment_status,supplier_message,amount_myr,created_at FROM orders WHERE reference=?').get(String(req.params.reference));
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemui.' });
  res.json({ ...order, amountMyr: Number(order.amount_myr) });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(error.status || 502).json({ error: error.status ? error.message : 'Perkhidmatan sementara tidak tersedia. Cuba lagi sebentar lagi.' });
});

const port = Number(env.PORT || 3000);
app.listen(port, () => console.log(`Daneli Store listening on port ${port}`));
