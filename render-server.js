// ─────────────────────────────────────────────────────────────────────────────
process.env.TZ = 'Asia/Kolkata';
import express from 'express';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  getActivationTokenSecret,
  hashPassword,
  verifyPassword,
  signSaasToken,
  requireSaasAdminAuth
} from './api/_auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS,PATCH');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Vendor-Id');
  if (req.method === 'OPTIONS') return res.status(200).end();
  next();
});

// ── Cloud DB (TiDB) ───────────────────────────────────────────────────────────
let _pool = null;
function getDb() {
  if (_pool) return _pool;
  const required = ['CLOUD_DB_HOST', 'CLOUD_DB_USER', 'CLOUD_DB_PASSWORD', 'CLOUD_DB_NAME'];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Cloud DB configuration missing: ${missing.join(', ')}`);
  }
  _pool = mysql.createPool({
    host: process.env.CLOUD_DB_HOST,
    port: parseInt(process.env.CLOUD_DB_PORT) || 4000,
    user: process.env.CLOUD_DB_USER,
    password: process.env.CLOUD_DB_PASSWORD,
    database: process.env.CLOUD_DB_NAME,
    waitForConnections: true,
    connectionLimit: 5,
    timezone: '+05:30',
    dateStrings: true,
    ssl: process.env.CLOUD_DB_SSL === 'false' ? undefined : { rejectUnauthorized: false }
  });
  return _pool;
}

// ── Token helpers ─────────────────────────────────────────────────────────────
function generateActivationToken(vendorId, vendorCode, locationId = null) {
  const secret = getActivationTokenSecret();
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ vendorId, vendorCode, locationId, expiresAt })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyActivationToken(token) {
  try {
    const secret = getActivationTokenSecret();
    const parts = String(token).trim().split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    if (!payload || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    if (sig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (Date.now() > data.expiresAt) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function generateSyncToken(vendorId, vendorCode) {
  const secret = getActivationTokenSecret();
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + (30 * 24 * 60 * 60); // 30-day expiring token
  const jti = crypto.randomBytes(16).toString('hex'); // revocability identifier
  const payload = Buffer.from(JSON.stringify({
    vendorId,
    vendorCode,
    type: 'vendor_sync',
    iat,
    exp,
    jti
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `saas.sync.${payload}.${sig}`;
}

// graceSeconds > 0 accepts a correctly signed token that expired at most that long ago (token renewal only).
function verifySyncToken(rawToken, { graceSeconds = 0 } = {}) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.split('.');
  if (parts.length !== 4 || parts[0] !== 'saas' || parts[1] !== 'sync') return null;
  const payloadB64 = parts[2];
  const sig = parts[3];
  const secret = getActivationTokenSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  if (sig !== expectedSig) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.type !== 'vendor_sync') return null;
    if (payload.exp && payload.exp + graceSeconds < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function requireSaasAdminMiddleware(req, res, next) {
  const session = requireSaasAdminAuth(req, res);
  if (session) next();
}

// ── Audit helper ──────────────────────────────────────────────────────────────
async function audit(action, details) {
  try {
    await getDb().query(
      'INSERT INTO saas_audit_logs (admin_name, action, details) VALUES (?, ?, ?)',
      ['Super Admin', action, details]
    );
  } catch (e) { /* non-fatal */ }
}

async function getTableColumns(db, tableName) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${tableName}`);
  return new Set(rows.map(row => row.Field));
}

async function getTableColumnInfo(db, tableName) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${tableName}`);
  return new Map(rows.map(row => [row.Field, row]));
}

const SYNC_GATEWAY_TABLES = {
  // ── Billing / operational tables (have `synced` column on POS side) ─────────
  orders: {
    columns: ['id', 'sync_uuid', 'table_id', 'status', 'subtotal', 'tax_amount', 'total_amount', 'created_at', 'payment_type', 'customer_name', 'customer_phone', 'user_id', 'order_type', 'discount_amount', 'vendor_id', 'restaurant_id', 'location_id', 'notes', 'order_source', 'platform_order_id', 'platform_commission_pct'],
    updateColumns: ['sync_uuid', 'table_id', 'status', 'subtotal', 'tax_amount', 'total_amount', 'payment_type', 'customer_name', 'customer_phone', 'user_id', 'order_type', 'discount_amount', 'restaurant_id', 'location_id', 'notes', 'order_source', 'platform_order_id', 'platform_commission_pct']
  },
  order_items: {
    columns: ['id', 'sync_uuid', 'order_id', 'order_sync_uuid', 'menu_item_id', 'kot_id', 'quantity', 'price', 'status', 'discount_amount', 'notes'],
    updateColumns: ['sync_uuid', 'order_sync_uuid', 'menu_item_id', 'kot_id', 'quantity', 'price', 'status', 'discount_amount', 'notes']
  },
  checkout_settlements: {
    columns: ['id', 'sync_uuid', 'vendor_id', 'location_id', 'order_id', 'checkout_id', 'payment_type', 'currency', 'line_gross_minor', 'line_discount_minor', 'subtotal_after_line_discount_minor', 'order_discount_minor', 'net_subtotal_minor', 'tax_minor', 'total_payable_minor', 'tendered_minor', 'change_due_minor', 'tax_snapshot_version', 'tax_enabled_snapshot', 'tax_percent_snapshot', 'tax_name_snapshot', 'tax_mode_snapshot', 'pos_session_id', 'status', 'created_by_user_id', 'created_at'],
    updateColumns: ['payment_type', 'currency', 'status']
  },
  inventory_logs: {
    columns: ['id', 'vendor_id', 'item_id', 'type', 'quantity', 'logged_by', 'notes', 'created_at'],
    updateColumns: ['item_id', 'type', 'quantity', 'logged_by', 'notes']
  },
  cancellations_log: {
    columns: ['id', 'order_id', 'order_item_id', 'item_name', 'quantity', 'price', 'cancelled_by', 'cancelled_by_name', 'reason', 'created_at', 'vendor_id', 'restaurant_id', 'location_id'],
    updateColumns: ['order_item_id', 'item_name', 'quantity', 'price', 'cancelled_by', 'cancelled_by_name', 'reason', 'restaurant_id', 'location_id']
  },
  pos_sessions: {
    columns: ['id', 'vendor_id', 'user_id', 'opened_at', 'closed_at', 'opening_cash', 'expected_cash', 'closing_cash', 'total_upi_sales', 'total_card_sales', 'total_expenses', 'status', 'notes', 'settled_by_name', 'synced'],
    updateColumns: ['closed_at', 'expected_cash', 'closing_cash', 'total_upi_sales', 'total_card_sales', 'total_expenses', 'status', 'notes', 'settled_by_name', 'synced']
  },
  attendance: {
    columns: ['id', 'user_id', 'punch_in', 'punch_out', 'vendor_id', 'location_id'],
    updateColumns: ['user_id', 'punch_in', 'punch_out']
  },
  expenses: {
    columns: ['id', 'title', 'category', 'vendor_name', 'amount', 'payment_mode', 'paid_by', 'date', 'comment', 'created_at', 'vendor_id', 'restaurant_id', 'location_id'],
    updateColumns: ['title', 'category', 'vendor_name', 'amount', 'payment_mode', 'paid_by', 'date', 'comment']
  },
  daily_activity_logs: {
    columns: ['id', 'vendor_id', 'log_date', 'activities', 'updated_at'],
    updateColumns: ['log_date', 'activities', 'updated_at']
  },
  vendor_payments: {
    columns: ['id', 'vendor_id', 'supplier_name', 'bill_number', 'bill_amount', 'paid_amount', 'payment_mode', 'notes', 'date', 'created_at'],
    updateColumns: ['supplier_name', 'bill_number', 'bill_amount', 'paid_amount', 'payment_mode', 'notes', 'date']
  },
  staff_advances: {
    columns: ['id', 'vendor_id', 'staff_name', 'total_advance_given', 'amount_recovered', 'created_at'],
    updateColumns: ['staff_name', 'total_advance_given', 'amount_recovered']
  },

  leaves: {
    columns: ['id', 'vendor_id', 'staff_id', 'user_id', 'start_date', 'end_date', 'reason', 'status', 'created_at'],
    updateColumns: ['reason', 'status']
  },
  vehicle_trips: {
    columns: ['id', 'vendor_id', 'vehicle_id', 'purpose', 'date', 'start_reading', 'end_reading', 'fuel_added_litres', 'fuel_amount', 'driver_name', 'notes', 'created_at'],
    updateColumns: ['purpose', 'date', 'start_reading', 'end_reading', 'fuel_added_litres', 'fuel_amount', 'driver_name', 'notes']
  },

  // ── Master / config tables (no `synced` column — upserted idempotently) ─────
  staff: {
    columns: ['id', 'vendor_id', 'location_id', 'name', 'role', 'designation', 'monthly_salary', 'salary', 'join_date', 'phone_number', 'phone', 'is_management', 'notes', 'user_id'],
    updateColumns: ['name', 'role', 'designation', 'monthly_salary', 'salary', 'join_date', 'phone_number', 'phone', 'is_management', 'notes', 'user_id']
  },
  vehicles: {
    columns: ['id', 'vendor_id', 'vehicle_number', 'vehicle_type', 'fuel_type', 'average_kml', 'notes', 'created_at'],
    updateColumns: ['vehicle_number', 'vehicle_type', 'fuel_type', 'average_kml', 'notes']
  },
  users: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'email', 'phone', 'role', 'password_hash', 'is_active', 'created_at'],
    updateColumns: ['name', 'email', 'phone', 'role', 'is_active'] // never password_hash: it is set online only
  },
  roles: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'permissions', 'created_at'],
    updateColumns: ['name', 'permissions']
  },
  locations: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'name', 'address', 'phone', 'city', 'state', 'pincode', 'is_active'],
    updateColumns: ['name', 'address', 'phone', 'city', 'state', 'pincode', 'is_active']
  },
  restaurant_details: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'brand_name', 'address', 'phone', 'email', 'gst', 'gst_number', 'fssai_number', 'tax_enabled', 'tax_percent', 'tax_name', 'tax_mode', 'brand_logo_url', 'daily_pin', 'swiggy_commission_pct', 'zomato_commission_pct', 'wifi_name', 'wifi_password', 'counter_location_id'],
    updateColumns: ['name', 'brand_name', 'address', 'phone', 'email', 'gst', 'gst_number', 'fssai_number', 'tax_enabled', 'tax_percent', 'tax_name', 'tax_mode', 'brand_logo_url', 'swiggy_commission_pct', 'zomato_commission_pct', 'wifi_name', 'wifi_password', 'counter_location_id']
  },
  restaurant_areas: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'is_active'],
    updateColumns: ['name', 'is_active']
  },
  restaurant_tables: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'area_id', 'table_number', 'capacity', 'status', 'is_active'],
    updateColumns: ['area_id', 'table_number', 'capacity', 'status', 'is_active']
  },
  categories: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'type', 'is_active', 'sort_order'],
    updateColumns: ['name', 'type', 'is_active', 'sort_order']
  },
  menu_items: {
    columns: ['id', 'vendor_id', 'restaurant_id', 'location_id', 'category_id', 'name', 'price', 'type', 'is_available', 'inventory_item_id', 'inventory_qty_per_unit', 'image_url'],
    updateColumns: ['category_id', 'name', 'price', 'type', 'is_available', 'inventory_item_id', 'inventory_qty_per_unit', 'image_url']
  },
  inventory_items: {
    columns: ['id', 'vendor_id', 'location_id', 'name', 'stock_quantity', 'unit', 'min_threshold', 'red_threshold', 'excess_threshold', 'category'],
    updateColumns: ['name', 'stock_quantity', 'unit', 'min_threshold', 'red_threshold', 'excess_threshold', 'category']
  },
  customers: {
    columns: ['id', 'vendor_id', 'location_id', 'name', 'phone', 'email', 'points', 'created_at'],
    updateColumns: ['name', 'email', 'points']
  }
};


function cleanPositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function gatewayValueFor(field, row, claims, scope) {
  if (field === 'counter_location_id') return cleanPositiveInt(scope && scope.location_id);
  if (field === 'vendor_id') return Number(claims.vendorId);
  if (field === 'restaurant_id') return cleanPositiveInt(row.restaurant_id) || cleanPositiveInt(scope.restaurant_id) || null;
  if (field === 'location_id') return cleanPositiveInt(row.location_id) || cleanPositiveInt(scope.location_id) || null;
  if (field === 'synced') return 1;
  return row[field] !== undefined ? row[field] : null;
}

// ── Tenant-safe gateway upsert ──────────────────────────────────────────────────
// Every POS numbers its rows from 1, so a POS row id can already belong to ANOTHER restaurant in
// the shared cloud. Rules (per row, a failing row never stops the rest):
//   • id free in the cloud            → insert with that id
//   • id owned by this restaurant      → update it
//   • id owned by another restaurant   → never touch it; store as a new cloud row instead when the row
//                                        can be found again on the next upload (REMAP_KEYS), else skip
//   • same row stored earlier under a new id (matched by REMAP_KEYS) → update that one
// References are translated to the cloud ids chosen in this upload (bill → its items, cancellations)
// and staff/table references that do not belong to this restaurant are cleared (no FK failures, no
// cross-restaurant links). Accepted ids are always the POS's own ids, so the POS marks them synced.
const REMAP_KEYS = {
  orders: ['sync_uuid'],
  order_items: ['sync_uuid'],
  checkout_settlements: ['sync_uuid'],
  cancellations_log: ['order_id', 'item_name', 'created_at'],
  attendance: ['user_id', 'punch_in'],
  expenses: ['title', 'amount', 'created_at'],
  pos_sessions: ['user_id', 'opened_at'],
  staff: ['name'],
  leaves: ['user_id', 'start_date', 'end_date'],
  vehicles: ['vehicle_number'],
  vehicle_trips: ['vehicle_id', 'created_at']
};
// Records of something that happened: matched only by the keys above. A cloud row that merely has the same
// number is a different record (numbers are given out again on both sides) and must not be overwritten.
const EVENT_TABLES = new Set(['cancellations_log', 'attendance', 'pos_sessions', 'leaves', 'vehicle_trips']);
// Columns the cloud requires but an older counter row may leave empty.
const REQUIRED_DEFAULTS = {
  cancellations_log: { item_name: 'Full order', quantity: 1, price: 0, cancelled_by_name: 'Staff', reason: 'Not specified' },
  leaves: { reason: 'Not specified' }
};

// ── Staff logins from a counter ──
// They are uploaded so the owner sees the staff list and whose attendance it is, never to log in online:
//   • no password or PIN is uploaded; the cloud row gets a marker no login accepts, until an admin sets a password.
//   • an email is unique across ALL restaurants in the cloud. When it is missing or already used, the row gets
//     its own address, which also finds the same person again on the next upload.
const NO_ONLINE_PASSWORD = '!no-online-login';
const QR_SYSTEM_EMAIL = 'qr-orders@pos.local';
const counterStaffEmail = (localId, locationId, vendorId) => `counter-u${localId}-l${locationId || 0}-v${vendorId}@staff.local`;
async function placeCounterUser(db, values, rowId, vendorId, locationId, owner, ownerLocation, used) {
  const alias = counterStaffEmail(rowId, locationId, vendorId);
  const [known] = await db.query('SELECT id FROM users WHERE email = ? AND vendor_id = ? LIMIT 1', [alias, vendorId]);
  let targetId = known && known[0] ? Number(known[0].id) : null;
  if (!targetId && owner === vendorId && !used.has(rowId) && !(locationId && ownerLocation && ownerLocation !== locationId)) {
    const [same] = await db.query('SELECT email FROM users WHERE id = ?', [rowId]);
    const otherPerson = same && same[0] && /^counter-u\d+-l\d+-v\d+@staff\.local$/.test(String(same[0].email || '')); // alias of another login
    if (!otherPerson) targetId = rowId;
  }
  const insertWithId = owner === undefined && !used.has(rowId);
  const email = String(values.email || '').trim();
  let useOwn = Boolean(email) && (targetId === rowId || (!targetId && insertWithId));
  if (useOwn) {
    const [taken] = await db.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (taken && taken[0] && Number(taken[0].id) !== targetId) useOwn = false;
  }
  values.email = useOwn ? email : alias;
  values.password_hash = NO_ONLINE_PASSWORD;
  return { targetId, insertWithId };
}
const ORDER_CHILD_TABLES = new Set(['order_items', 'checkout_settlements', 'cancellations_log']);
const USER_REF = { staff: 'user_id', leaves: 'user_id', orders: 'user_id', attendance: 'user_id', pos_sessions: 'user_id', checkout_settlements: 'created_by_user_id', cancellations_log: 'cancelled_by' };

// A counter always sends a bill with all its items. An item it no longer has was taken off the bill there, so
// it must go here too: otherwise reports count it and a new PC gets it back. Only items with a sync_uuid, only
// bills accepted in this upload, and never for a bill sent without items: that may be a counter missing data.
async function dropRemovedItems(db, vendorId, tables, accepted) {
  const bills = new Set((accepted.orders || []).map(Number));
  const itemsAccepted = new Set((accepted.order_items || []).map(Number));
  const byBill = new Map();
  for (const it of Array.isArray(tables.order_items) ? tables.order_items : []) {
    const k = Number(it.order_id);
    if (!byBill.has(k)) byBill.set(k, []);
    byBill.get(k).push(it);
  }
  for (const bill of Array.isArray(tables.orders) ? tables.orders : []) {
    if (!bill.sync_uuid || !bills.has(Number(bill.id))) continue;
    const items = byBill.get(Number(bill.id)) || [];
    if (!items.length || items.some((it) => !it.sync_uuid || !itemsAccepted.has(Number(it.id)))) continue;
    const [[cloud] = []] = await db.query('SELECT id FROM orders WHERE sync_uuid = ? AND vendor_id = ? LIMIT 1', [bill.sync_uuid, vendorId]);
    if (!cloud) continue;
    await db.query(
      `DELETE FROM order_items WHERE order_id = ? AND sync_uuid IS NOT NULL AND sync_uuid <> '' AND sync_uuid NOT IN (${items.map(() => '?').join(',')})`,
      [cloud.id, ...items.map((it) => it.sync_uuid)]
    );
  }
}

async function rowOwners(db, tableName, ids, available) {
  const owners = new Map();
  owners.locations = new Map(); // id → outlet, where the cloud table stores it
  if (!ids.length) return owners;
  const marks = ids.map(() => '?').join(',');
  let rows;
  if (available.has('vendor_id')) {
    [rows] = await db.query(`SELECT id, vendor_id${available.has('location_id') ? ', location_id' : ''} FROM ${tableName} WHERE id IN (${marks})`, ids);
  } else if (available.has('order_id')) {
    [rows] = await db.query(`SELECT t.id, o.vendor_id FROM ${tableName} t LEFT JOIN orders o ON o.id = t.order_id WHERE t.id IN (${marks})`, ids);
  } else {
    [rows] = await db.query(`SELECT id FROM ${tableName} WHERE id IN (${marks})`, ids);
  }
  for (const r of rows) {
    owners.set(Number(r.id), r.vendor_id == null ? null : Number(r.vendor_id));
    if (r.location_id != null) owners.locations.set(Number(r.id), Number(r.location_id));
  }
  return owners;
}

// used: cloud rows already matched in this upload. Two items cancelled in the same second look the same,
// so each counter row must take a different cloud row. The same id is preferred when there are several.
async function findByRemapKey(db, tableName, keyCols, values, vendorId, available, { rowId = 0, locationId = null, used = null } = {}) {
  if (!keyCols.every((k) => available.has(k) && values[k] !== null && values[k] !== undefined && values[k] !== '')) return null;
  const where = keyCols.map((k) => `t.${k} = ?`);
  const params = keyCols.map((k) => values[k]);
  let sql;
  if (available.has('vendor_id')) sql = `SELECT t.id FROM ${tableName} t WHERE ${where.join(' AND ')} AND t.vendor_id = ?`;
  else if (available.has('order_id')) sql = `SELECT t.id FROM ${tableName} t JOIN orders o ON o.id = t.order_id WHERE ${where.join(' AND ')} AND o.vendor_id = ?`;
  else return null;
  params.push(vendorId);
  if (available.has('location_id') && locationId) { sql += ' AND (t.location_id = ? OR t.location_id IS NULL)'; params.push(locationId); }
  const [rows] = await db.query(`${sql} ORDER BY t.id LIMIT 200`, params);
  const free = (rows || []).map((r) => Number(r.id)).filter((id) => !(used && used.has(id)));
  if (!free.length) return null;
  return free.includes(rowId) ? rowId : free[0];
}

async function belongsToVendor(db, table, id, vendorId, cache) {
  const key = `${table}:${id}`;
  if (cache.has(key)) return cache.get(key);
  let ok = false;
  try {
    const [rows] = await db.query(`SELECT id FROM ${table} WHERE id = ? AND vendor_id = ? LIMIT 1`, [id, vendorId]);
    ok = rows.length > 0;
  } catch (e) { ok = false; }
  cache.set(key, ok);
  return ok;
}

async function upsertGatewayRows(db, tableName, rows, claims, scope, context = {}) {
  const spec = SYNC_GATEWAY_TABLES[tableName];
  if (!spec || !Array.isArray(rows) || rows.length === 0) {
    return { count: 0, ids: [] };
  }

  const columnInfo = await getTableColumnInfo(db, tableName).catch(() => null);
  if (!columnInfo) {
    return { count: 0, ids: [], warning: `${tableName.toUpperCase()}_TABLE_MISSING` };
  }

  const available = new Set(columnInfo.keys());
  const insertColumns = spec.columns.filter((field) => available.has(field));
  const updateColumns = spec.updateColumns.filter((field) => available.has(field) && field !== 'id');
  if (!insertColumns.includes('id')) return { count: 0, ids: [], warning: `${tableName.toUpperCase()}_ID_COLUMN_MISSING` };
  // The cloud may have vendor_id although the POS spec does not list it (e.g. order_items): always fill it.
  if (available.has('vendor_id') && !insertColumns.includes('vendor_id')) insertColumns.push('vendor_id');

  const vendorId = Number(claims.vendorId);
  context.idMap = context.idMap || {};
  const idMap = (context.idMap[tableName] = context.idMap[tableName] || new Map());
  const refCache = (context.refCache = context.refCache || new Map());
  const remapKeys = REMAP_KEYS[tableName] || null;
  const defaults = REQUIRED_DEFAULTS[tableName] || null;
  const used = new Set();

  let count = 0;
  let scopeMismatchCount = 0;
  let conflictCount = 0;
  let remapCount = 0;
  const errors = [];
  const ids = [];

  // Who owns these ids in the cloud right now (one query for the whole batch)
  const batchIds = rows.map((r) => cleanPositiveInt(r && r.id)).filter(Boolean);
  const owners = await rowOwners(db, tableName, batchIds, available).catch(() => new Map());

  for (const row of rows) {
    const rowId = cleanPositiveInt(row && row.id);
    if (!rowId) continue;

    // Vendor guard — reject spoofed vendor rows
    if (row.vendor_id !== undefined && row.vendor_id !== null && Number(row.vendor_id) !== vendorId) continue;

    // Branch scope guard — reject rows whose restaurant_id or location_id conflicts with declared scope
    const scopeRestaurantId = cleanPositiveInt(scope.restaurant_id);
    const scopeLocationId   = cleanPositiveInt(scope.location_id);
    if (scopeRestaurantId && row.restaurant_id !== undefined && row.restaurant_id !== null) {
      if (cleanPositiveInt(row.restaurant_id) !== scopeRestaurantId) { scopeMismatchCount++; continue; }
    }
    if (scopeLocationId && row.location_id !== undefined && row.location_id !== null) {
      if (cleanPositiveInt(row.location_id) !== scopeLocationId) { scopeMismatchCount++; continue; }
    }

    // The counter's own technical login for QR orders is not a person.
    if (tableName === 'users' && String(row.email || '').toLowerCase() === QR_SYSTEM_EMAIL) continue;

    if ((tableName === 'order_items' || tableName === 'checkout_settlements') && context.orderIds && !context.orderIds.has(cleanPositiveInt(row.order_id))) continue;

    try {
      const values = {};
      for (const field of insertColumns) values[field] = gatewayValueFor(field, row, claims, scope);
      if (defaults) for (const f of Object.keys(defaults)) if (f in values && (values[f] === null || values[f] === '')) values[f] = defaults[f];

      // Bill references → the cloud id this bill got (possibly a new one), and it must be this restaurant's bill
      if (ORDER_CHILD_TABLES.has(tableName) && values.order_id != null) {
        const localOrderId = cleanPositiveInt(values.order_id);
        let mapped = context.idMap.orders && context.idMap.orders.get(localOrderId);
        // Bill uploaded in an earlier batch under a new cloud id: find it by the bill's sync_uuid.
        if (!mapped && row.order_sync_uuid) {
          const [byUuid] = await db.query('SELECT id FROM orders WHERE sync_uuid = ? AND vendor_id = ? LIMIT 1', [row.order_sync_uuid, vendorId]);
          if (byUuid && byUuid[0]) mapped = Number(byUuid[0].id);
        }
        const cloudOrderId = mapped || localOrderId;
        if (!(await belongsToVendor(db, 'orders', cloudOrderId, vendorId, refCache))) { conflictCount++; continue; }
        values.order_id = cloudOrderId;
      }
      // Staff and table references must point at this restaurant's own rows, else they are cleared
      const userCol = USER_REF[tableName];
      if (userCol && available.has(userCol) && values[userCol] != null) {
        const uid = (context.idMap.users && context.idMap.users.get(cleanPositiveInt(values[userCol]))) || cleanPositiveInt(values[userCol]);
        values[userCol] = uid && (await belongsToVendor(db, 'users', uid, vendorId, refCache)) ? uid : null;
      }
      if (tableName === 'vehicle_trips') {
        const vid = (context.idMap.vehicles && context.idMap.vehicles.get(cleanPositiveInt(values.vehicle_id))) || cleanPositiveInt(values.vehicle_id);
        if (!vid || !(await belongsToVendor(db, 'vehicles', vid, vendorId, refCache))) { conflictCount++; continue; }
        values.vehicle_id = vid;
      }
      if (tableName === 'orders' && available.has('table_id') && values.table_id != null) {
        const tid = cleanPositiveInt(values.table_id);
        values.table_id = tid && (await belongsToVendor(db, 'restaurant_tables', tid, vendorId, refCache)) ? tid : null;
      }

      // Where does this row live in the cloud?
      let targetId = null;      // existing cloud row of this restaurant to update
      let insertWithId = true;  // insert using the POS id
      const remapped = remapKeys ? await findByRemapKey(db, tableName, remapKeys, values, vendorId, available, { rowId, locationId: scopeLocationId, used }) : null;
      const owner = owners.has(rowId) ? owners.get(rowId) : undefined;
      const ownerLocation = owners.locations ? owners.locations.get(rowId) : undefined;
      // Two outlets of one restaurant both count from 1: the other outlet's row is not ours either.
      const otherOutlet = Boolean(remapKeys && scopeLocationId && ownerLocation && ownerLocation !== scopeLocationId);
      if (tableName === 'users') {
        ({ targetId, insertWithId } = await placeCounterUser(db, values, rowId, vendorId, scopeLocationId, owner, ownerLocation, used));
      } else if (remapped) {
        targetId = remapped;
      } else if (owner === undefined && !used.has(rowId)) {
        targetId = null; insertWithId = true;                      // id is free
      } else if (owner === vendorId && !otherOutlet && !used.has(rowId) && !EVENT_TABLES.has(tableName)) {
        targetId = rowId;                                           // our own row
      } else if (remapKeys && remapKeys.every((k) => values[k] !== null && values[k] !== undefined && values[k] !== '')) {
        targetId = null; insertWithId = false;                      // id belongs to someone else → new cloud row
      } else {
        conflictCount++;                                            // cannot store safely; stays unsynced on the POS
        continue;
      }

      let cloudId;
      if (targetId) {
        const held = tableName === 'users' && context.heldRoles && context.heldRoles.has(Number(targetId)); // changed in SaaS Admin, not yet at the counter
        const setCols = updateColumns.filter((f) => (f in values || available.has(f)) && !(held && f === 'role'));
        if (setCols.length) {
          await db.query(
            `UPDATE ${tableName} SET ${setCols.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
            [...setCols.map((f) => (f in values ? values[f] : gatewayValueFor(f, row, claims, scope))), targetId]
          );
        }
        cloudId = targetId;
      } else {
        const cols = insertColumns.filter((f) => insertWithId || f !== 'id');
        const [res] = await db.query(
          `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          cols.map((f) => values[f])
        );
        cloudId = insertWithId ? rowId : Number(res.insertId);
        if (!insertWithId) remapCount++;
      }
      used.add(cloudId);
      idMap.set(rowId, cloudId);
      if (cloudId !== rowId) refCache.set(`${tableName}:${cloudId}`, true);
      else refCache.set(`${tableName}:${rowId}`, true);
      count++;
      ids.push(rowId);
    } catch (err) {
      if (errors.length < 5) errors.push(`#${rowId}: ${err.message}`);
    }
  }

  const result = { count, ids };
  const warn = [];
  if (scopeMismatchCount > 0) warn.push(`ROW_SCOPE_MISMATCH_SKIPPED:${scopeMismatchCount}`);
  if (conflictCount > 0) warn.push(`ID_OWNED_BY_OTHER_RESTAURANT_SKIPPED:${conflictCount}`);
  if (remapCount > 0) warn.push(`STORED_UNDER_NEW_CLOUD_ID:${remapCount}`);
  if (errors.length) warn.push(`ROW_ERRORS:${errors.join(' ; ')}`);
  if (warn.length) result.warning = warn.join(' | ');
  return result;
}


function cleanRestaurantDetails(input = {}, fallback = {}) {
  const name = String(input.brand_name || input.name || fallback.business_name || '').trim();
  const gst = String(input.gst || input.gst_number || '').trim();
  const fssai = String(input.fssai || input.fssai_number || '').trim();
  const logo = String(input.brand_logo_url || input.logo_url || '').trim();
  const taxEnabled = input.tax_enabled === true || input.tax_enabled === 1 || input.tax_enabled === '1' || input.tax_enabled === 'true';
  const taxPercent = input.tax_percent !== undefined && input.tax_percent !== null && input.tax_percent !== ''
    ? Number(input.tax_percent)
    : Number(fallback.tax_percent || 0);

  return {
    name,
    brand_name: name,
    address: input.address || null,
    phone: input.phone || fallback.phone || null,
    email: input.email || fallback.email || null,
    tax_enabled: taxEnabled ? 1 : 0,
    tax_percent: Number.isFinite(taxPercent) ? taxPercent : 0,
    tax_name: input.tax_name || 'GST',
    tax_mode: String(input.tax_mode || 'EXCLUSIVE').toUpperCase(),
    gst: gst || null,
    gst_number: gst || null,
    fssai_number: fssai || null,
    brand_logo_url: logo || null,
    daily_pin: input.daily_pin || '1234'
  };
}

function sanitizeRestaurantDetails(row = {}, fallback = {}) {
  const details = cleanRestaurantDetails(row, fallback);
  return {
    cloud_restaurant_details_id: row.id || null,
    vendor_id: row.vendor_id || fallback.vendor_id || null,
    restaurant_id: row.restaurant_id || fallback.restaurant_id || 1,
    location_id: row.location_id || fallback.location_id || 1,
    ...details
  };
}

async function fetchRestaurantDetails(db, vendorId, fallback = {}) {
  const columns = await getTableColumns(db, 'restaurant_details');
  if (fallback.location_id && columns.has('location_id')) {
    const [scopedRows] = await db.query(
      'SELECT * FROM restaurant_details WHERE vendor_id = ? AND location_id = ? ORDER BY id ASC LIMIT 1',
      [vendorId, fallback.location_id]
    );
    if (scopedRows.length) return sanitizeRestaurantDetails(scopedRows[0], { ...fallback, vendor_id: vendorId });
  }
  const [rows] = await db.query('SELECT * FROM restaurant_details WHERE vendor_id = ? ORDER BY id ASC LIMIT 1', [vendorId]);
  if (rows.length) return sanitizeRestaurantDetails(rows[0], { ...fallback, vendor_id: vendorId });
  return sanitizeRestaurantDetails({}, { ...fallback, vendor_id: vendorId });
}

function isPlaceholderOutletName(name) {
  const normalized = String(name || '').trim().toLowerCase();
  return normalized === 'main outlet' || normalized === 'default outlet';
}

function normalizeActivationLocations(rows = [], vendorId) {
  const mapped = (Array.isArray(rows) ? rows : [])
    .filter(l => l && l.is_active !== 0)
    .map(l => ({
      id: Number(l.id),
      location_id: Number(l.id),
      vendor_id: Number(vendorId),
      restaurant_id: Number(l.restaurant_id || l.id),
      name: String(l.name || '').trim() || `Outlet #${Number(l.id)}`,
      address: l.address || '',
      phone: l.phone || null,
      city: l.city || null,
      state: l.state || null,
      pincode: l.pincode || null,
      is_active: true
    }))
    .filter(l => Number.isInteger(l.id) && l.id > 0);

  const realNamedLocations = mapped.filter(l => !isPlaceholderOutletName(l.name));
  return realNamedLocations.length > 0 ? realNamedLocations : mapped;
}

async function fetchActiveOutletsForToken(db, vendorId) {
  const columns = await getTableColumns(db, 'locations');
  const hasIsActive = columns.has('is_active');
  const selectFields = ['id', columns.has('name') ? 'name' : "CONCAT('Outlet #', id) AS name"];
  if (hasIsActive) selectFields.push('is_active');
  const [rows] = await db.query(
    `SELECT ${selectFields.join(', ')} FROM locations WHERE vendor_id = ?${hasIsActive ? ' AND (is_active = 1 OR is_active IS NULL)' : ''} ORDER BY id ASC`,
    [vendorId]
  );
  return Array.isArray(rows) ? rows.filter(row => row && row.id).map(row => ({ ...row, is_active: hasIsActive ? row.is_active : 1 })) : [];
}

function sendNoActiveOutlets(res) {
  return res.status(409).json({
    success: false,
    code: 'NO_ACTIVE_OUTLETS_CONFIGURED',
    error: 'Cannot generate POS activation token: No active outlet is configured for this vendor. Please add at least one outlet in SaaS Admin before generating token.'
  });
}

async function fetchLocationRowsForActivation(db, vendorId, activeOnly = false) {
  const columns = await getTableColumns(db, 'locations');
  const hasIsActive = columns.has('is_active');
  const fields = ['id', 'id AS location_id'];
  ['vendor_id', 'restaurant_id', 'name', 'address', 'phone', 'city', 'state', 'pincode', 'is_active'].forEach((field) => {
    if (columns.has(field)) fields.push(field);
  });
  const [rows] = await db.query(
    `SELECT ${fields.join(', ')} FROM locations WHERE vendor_id = ?${activeOnly && hasIsActive ? ' AND (is_active = 1 OR is_active IS NULL)' : ''} ORDER BY id ASC`,
    [vendorId]
  );
  return Array.isArray(rows) ? rows.map(row => ({ ...row, is_active: hasIsActive ? row.is_active : 1 })) : [];
}

async function fetchVendorRowsForActivation(db, tableName, fields, vendorId, orderFields = ['id'], defaults = {}) {
  const columns = await getTableColumns(db, tableName);
  const selectedFields = fields.filter(field => columns.has(field));
  if (selectedFields.length === 0) return [];
  const orderBy = orderFields.filter(field => columns.has(field)).map(field => `${field} ASC`).join(', ');
  const [rows] = await db.query(
    `SELECT ${selectedFields.join(', ')} FROM ${tableName} WHERE vendor_id = ?${orderBy ? ` ORDER BY ${orderBy}` : ''}`,
    [vendorId]
  );
  return Array.isArray(rows) ? rows.map(row => ({ ...defaults, ...row })) : [];
}

async function upsertRestaurantDetails(db, vendorId, input = {}, fallback = {}) {
  const columnInfo = await getTableColumnInfo(db, 'restaurant_details');
  const columns = new Set(columnInfo.keys());
  const details = cleanRestaurantDetails(input, fallback);
  const locationId = input.location_id || fallback.location_id || 1;
  const fieldValues = {
    vendor_id: vendorId,
    restaurant_id: input.restaurant_id || fallback.restaurant_id || 1,
    location_id: locationId,
    ...details
  };

  const [existing] = columns.has('location_id')
    ? await db.query('SELECT id FROM restaurant_details WHERE vendor_id = ? AND location_id = ? ORDER BY id ASC LIMIT 1', [vendorId, locationId])
    : await db.query('SELECT id FROM restaurant_details WHERE vendor_id = ? ORDER BY id ASC LIMIT 1', [vendorId]);
  if (existing.length) {
    const updateFields = Object.keys(fieldValues).filter(field => field !== 'id' && field !== 'vendor_id' && columns.has(field));
    if (updateFields.length) {
      await db.query(
        `UPDATE restaurant_details SET ${updateFields.map(field => `${field} = ?`).join(', ')} WHERE id = ?`,
        [...updateFields.map(field => fieldValues[field]), existing[0].id]
      );
    }
  } else {
    const insertValues = { ...fieldValues };
    const idInfo = columnInfo.get('id');
    const idIsAutoIncrement = String(idInfo?.Extra || '').toLowerCase().includes('auto_increment');
    if (idInfo && !idIsAutoIncrement) {
      const [[nextRow]] = await db.query('SELECT COALESCE(MAX(CAST(id AS UNSIGNED)), 0) + 1 AS next_id FROM restaurant_details');
      insertValues.id = nextRow?.next_id || Date.now();
    }
    const insertFields = Object.keys(insertValues).filter(field => field !== 'id' ? columns.has(field) : columns.has('id'));
    await db.query(
      `INSERT INTO restaurant_details (${insertFields.join(', ')}) VALUES (${insertFields.map(() => '?').join(', ')})`,
      insertFields.map(field => insertValues[field])
    );
  }

  return fetchRestaurantDetails(db, vendorId, fallback);
}

// ── GET /api/sync/gateway/restore (scoped historical restore for POS) ─────────
// Optional query params: ?location_id=X&restaurant_id=Y for branch-scoped restore
// Without params: full vendor data (backward-compatible)
app.get('/api/sync/gateway/restore', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const claims = verifySyncToken(token);
  if (!claims || !claims.vendorId) {
    return res.status(401).json({ success: false, code: 'INVALID_SYNC_TOKEN', error: 'Invalid or expired sync token' });
  }

  try {
    const cloudDb = getDb();
    const vendorId = claims.vendorId;

    // Optional branch scope from query params — no default-1 fallback
    const requestedLocationId   = cleanPositiveInt(req.query.location_id)   || null;
    const requestedRestaurantId = cleanPositiveInt(req.query.restaurant_id) || null;
    const isBranchScoped = !!(requestedLocationId || requestedRestaurantId);

    // Helper: fetch vendor rows, optionally filtered by location/restaurant
    const fetchSafeTable = async (tableName, fields, orderFields = ['id'], defaults = {}) => {
      try {
        const columns = await getTableColumns(cloudDb, tableName).catch(() => new Set());
        const selectedFields = fields.filter((f) => columns.has(f));
        if (selectedFields.length === 0) return [];

        const orderBy = orderFields.filter((f) => columns.has(f)).map((f) => `${f} ASC`).join(', ');
        let whereClauses = ['vendor_id = ?'];
        const params = [vendorId];
        if (requestedLocationId && columns.has('location_id')) {
          whereClauses.push('location_id = ?');
          params.push(requestedLocationId);
        }
        if (requestedRestaurantId && columns.has('restaurant_id')) {
          whereClauses.push('restaurant_id = ?');
          params.push(requestedRestaurantId);
        }
        const sql = `SELECT ${selectedFields.join(', ')} FROM ${tableName} WHERE ${whereClauses.join(' AND ')}${orderBy ? ` ORDER BY ${orderBy}` : ''}`;
        const [rows] = await cloudDb.query(sql, params).catch(() => [[]]);
        return Array.isArray(rows) ? rows.map((row) => ({ ...defaults, ...row })) : [];
      } catch (e) {
        return [];
      }
    };

    // Orders — branch-scoped when location_id provided
    const ordersWhere = ['vendor_id = ?'];
    const ordersParams = [vendorId];
    const ordersColumns = await getTableColumns(cloudDb, 'orders').catch(() => new Set());
    if (requestedLocationId && ordersColumns.has('location_id')) {
      ordersWhere.push('location_id = ?');
      ordersParams.push(requestedLocationId);
    }
    if (requestedRestaurantId && ordersColumns.has('restaurant_id')) {
      ordersWhere.push('restaurant_id = ?');
      ordersParams.push(requestedRestaurantId);
    }
    const [orders] = await cloudDb.query(
      `SELECT * FROM orders WHERE ${ordersWhere.join(' AND ')} ORDER BY id DESC LIMIT 10000`, // the newest bills when there are more
      ordersParams
    );
    orders.reverse();
    const orderIds = (orders || []).map((order) => cleanPositiveInt(order.id)).filter(Boolean);
    let orderItems = [];
    if (orderIds.length > 0) {
      // A failure here must fail the whole answer: bills without their items would look like empty bills.
      for (let i = 0; i < orderIds.length; i += 500) {
        const part = orderIds.slice(i, i + 500);
        const [items] = await cloudDb.query(`SELECT * FROM order_items WHERE order_id IN (${part.map(() => '?').join(',')}) ORDER BY id ASC`, part);
        orderItems.push(...items);
      }
    }

    const areas = await fetchSafeTable(
      'restaurant_areas',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'is_active'],
      ['id'],
      { is_active: 1 }
    );

    const tables = await fetchSafeTable(
      'restaurant_tables',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'area_id', 'table_number', 'capacity', 'status', 'is_active'],
      ['id'],
      { is_active: 1, status: 'available' }
    );

    const categories = await fetchSafeTable(
      'categories',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'type', 'is_active', 'sort_order'],
      ['sort_order', 'id'],
      { is_active: 1, sort_order: 0 }
    );

    const menuItems = await fetchSafeTable(
      'menu_items',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'category_id', 'name', 'price', 'type', 'is_available', 'inventory_item_id', 'inventory_qty_per_unit', 'image_url'],
      ['id']
    );

    const locations = await fetchLocationRowsForActivation(cloudDb, vendorId, false);
    const restaurantDetails = await fetchRestaurantDetails(cloudDb, vendorId,
      requestedLocationId ? { location_id: requestedLocationId, restaurant_id: requestedRestaurantId } : {});

    const settlements = await fetchSafeTable(
      'checkout_settlements',
      ['id', 'sync_uuid', 'vendor_id', 'location_id', 'order_id', 'checkout_id', 'payment_type', 'currency', 'line_gross_minor', 'line_discount_minor', 'subtotal_after_line_discount_minor', 'order_discount_minor', 'net_subtotal_minor', 'tax_minor', 'total_payable_minor', 'tendered_minor', 'change_due_minor', 'pos_session_id', 'status', 'created_by_user_id', 'created_at']
    );

    const inventoryItems = await fetchSafeTable(
      'inventory_items',
      ['id', 'name', 'stock_quantity', 'unit', 'min_threshold', 'red_threshold', 'excess_threshold', 'category', 'vendor_id', 'location_id']
    );

    const inventoryLogs = await fetchSafeTable(
      'inventory_logs',
      ['id', 'vendor_id', 'item_id', 'type', 'quantity', 'logged_by', 'notes', 'created_at']
    );

    const vendorPayments = await fetchSafeTable(
      'vendor_payments',
      ['id', 'vendor_id', 'supplier_name', 'bill_number', 'bill_amount', 'paid_amount', 'payment_mode', 'notes', 'date', 'created_at']
    );

    const posSessions = await fetchSafeTable(
      'pos_sessions',
      ['id', 'vendor_id', 'user_id', 'opened_at', 'closed_at', 'opening_cash', 'expected_cash', 'closing_cash', 'total_upi_sales', 'total_card_sales', 'total_expenses', 'status', 'notes', 'settled_by_name', 'synced']
    );

    const users = await fetchSafeTable(
      'users',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'email', 'phone', 'role', 'is_active', 'created_at']
    );

    const roles = await fetchSafeTable(
      'roles',
      ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'permissions', 'created_at']
    );

    // What else the counter uploads: the same columns come back.
    const records = {};
    for (const t of ['cancellations_log', 'attendance', 'leaves', 'expenses', 'staff', 'staff_advances', 'vehicles', 'vehicle_trips']) {
      const spec = SYNC_GATEWAY_TABLES[t];
      records[t] = spec ? await fetchSafeTable(t, [...new Set(['id', 'vendor_id', 'location_id', ...spec.columns])]) : [];
    }

    return res.json({
      success: true,
      vendorId: vendorId,
      scope: {
        location_id:   requestedLocationId,
        restaurant_id: requestedRestaurantId,
        branch_scoped: isBranchScoped
      },
      tables: {
        orders:               orders || [],
        order_items:          orderItems,
        restaurant_areas:     areas || [],
        restaurant_tables:    tables || [],
        categories:           categories || [],
        menu_items:           menuItems || [],
        locations:            locations || [],
        restaurant_details:   restaurantDetails ? [restaurantDetails] : [],
        checkout_settlements: settlements || [],
        inventory_items:      inventoryItems || [],
        inventory_logs:       inventoryLogs || [],
        vendor_payments:      vendorPayments || [],
        pos_sessions:         posSessions || [],
        users:                users || [],
        roles:                roles || [],
        ...records
      },
      restored: {
        orders:            (orders || []).length,
        order_items:       orderItems.length,
        restaurant_areas:  (areas || []).length,
        restaurant_tables: (tables || []).length,
        categories:        (categories || []).length,
        menu_items:        (menuItems || []).length,
        locations:         (locations || []).length,
        users:             (users || []).length,
        roles:             (roles || []).length
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({ success: false, code: 'SYNC_GATEWAY_RESTORE_FAILED', error: err.message });
  }
});

// ── Online ordering channels per restaurant (QuickerBite now; Zomato/Swiggy later) ──
// The SaaS admin switches a channel on or off for a restaurant. The online server
// (backend/routes/channels.js) lets the owner connect only switched-on channels.
// Switching off also revokes the restaurant's live links, so orders stop at once.
// Keep this list in step with backend/services/channels/registry.js.
const ONLINE_CHANNELS = [
  { id: 'QUICKERBITE', name: 'QuickerBite', available: true },
  { id: 'ZOMATO', name: 'Zomato', available: false },
  { id: 'SWIGGY', name: 'Swiggy', available: false }
];
const ensureChannelSettingsTable = () => getDb().query(`CREATE TABLE IF NOT EXISTS channel_settings (
    vendor_id INT NOT NULL,
    channel VARCHAR(20) NOT NULL,
    enabled TINYINT NOT NULL DEFAULT 0,
    updated_by VARCHAR(80) NULL DEFAULT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (vendor_id, channel)
  )`);

app.get('/api/vendors/:id/channels', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    if (!vendorId) return res.status(400).json({ error: 'Invalid restaurant' });
    await ensureChannelSettingsTable();
    const [settings] = await getDb().query('SELECT channel, enabled, updated_at FROM channel_settings WHERE vendor_id = ?', [vendorId]);
    // channel_links is created by the online server on start-up; missing table = no links yet
    const [links] = await getDb().query(
      `SELECT id, channel, location_id, external_outlet_name, created_at, last_seen_at FROM channel_links
       WHERE vendor_id = ? AND status = 'active' ORDER BY created_at DESC`, [vendorId]
    ).catch(() => [[]]);
    const on = new Map((settings || []).map((s) => [String(s.channel).toUpperCase(), s]));
    res.json({
      channels: ONLINE_CHANNELS.map((c) => ({
        id: c.id, name: c.name, available: c.available,
        enabled: Number(on.get(c.id)?.enabled || 0) === 1,
        updated_at: on.get(c.id)?.updated_at || null
      })),
      links: (links || []).map((l) => ({ id: l.id, channel: l.channel, location_id: l.location_id, outlet_name: l.external_outlet_name, created_at: l.created_at, last_seen_at: l.last_seen_at }))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/vendors/:id/channels/:channel', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    const ch = ONLINE_CHANNELS.find((c) => c.id === String(req.params.channel || '').toUpperCase());
    const enabled = req.body && req.body.enabled === true;
    if (!vendorId) return res.status(400).json({ error: 'Invalid restaurant' });
    if (!ch) return res.status(404).json({ error: 'Unknown channel' });
    if (enabled && !ch.available) return res.status(400).json({ error: `${ch.name} is not available yet (needs partner approval).` });
    const [v] = await getDb().query('SELECT id FROM vendors WHERE id = ? LIMIT 1', [vendorId]);
    if (!v || !v.length) return res.status(404).json({ error: 'Restaurant not found' });
    await ensureChannelSettingsTable();
    await getDb().query(
      `INSERT INTO channel_settings (vendor_id, channel, enabled, updated_by, updated_at) VALUES (?, ?, ?, 'saas_admin', NOW())
       ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), updated_by = VALUES(updated_by), updated_at = NOW()`,
      [vendorId, ch.id, enabled ? 1 : 0]
    );
    let revoked = 0;
    if (!enabled) {
      const [r] = await getDb().query(
        "UPDATE channel_links SET status = 'revoked', revoked_at = NOW(), revoked_by = 'saas_admin' WHERE vendor_id = ? AND channel = ? AND status = 'active'",
        [vendorId, ch.id]
      ).catch(() => [{ affectedRows: 0 }]);
      revoked = Number(r?.affectedRows || 0);
    }
    await audit(enabled ? 'CHANNEL_ENABLED' : 'CHANNEL_DISABLED', `Vendor #${vendorId}: ${ch.name}${revoked ? ` (${revoked} link(s) disconnected)` : ''}`);
    res.json({ success: true, channel: ch.id, enabled, revoked });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vendors/:id/channels/links/:linkId/revoke', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    const linkId = String(req.params.linkId || '');
    if (!vendorId || !/^[0-9a-f-]{36}$/i.test(linkId)) return res.status(400).json({ error: 'Invalid restaurant or connection' });
    const [r] = await getDb().query(
      "UPDATE channel_links SET status = 'revoked', revoked_at = NOW(), revoked_by = 'saas_admin' WHERE id = ? AND vendor_id = ? AND status = 'active'",
      [linkId, vendorId]
    );
    if (!r || !r.affectedRows) return res.status(404).json({ error: 'Connection not found or already removed' });
    await audit('CHANNEL_LINK_REVOKED', `Vendor #${vendorId}: connection ${linkId}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ── Restaurant login accounts (owner / admin / manager) ─────────────────────────
// Everyone who can sign in, with their role. SaaS admins can change a role (see staff_role_changes) and set
// the online password of an owner. The password is typed by the
// SaaS admin, stored only as a bcrypt hash, never logged; the person's online sessions end and any
// login lockout is cleared.
const LOGIN_ACCOUNT_ROLES = ['admin', 'owner', 'super_admin', 'manager'];
const OWNER_LEVEL_ROLES = ['admin', 'owner', 'super_admin'];
const STAFF_ROLES = ['owner', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'chef', 'helper_chef', 'dishwasher', 'cleaner', 'gardener', 'maintenance', 'staff'];

// ── Role changes ── The counter uploads its staff every minute and would undo a role changed only here. So a
// change waits in this table: until the counter confirms it, its uploads leave that role alone, and each reply
// to an upload carries the changes for that counter (backend/services/roleChanges.js applies them).
let roleTable = null;
function ensureRoleChanges(db) {
  if (!roleTable) roleTable = db.query(`CREATE TABLE IF NOT EXISTS staff_role_changes (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    vendor_id INT NOT NULL,
    user_id INT NOT NULL,
    old_role VARCHAR(50) NULL,
    new_role VARCHAR(50) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'waiting',
    reason VARCHAR(40) NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    decided_at DATETIME NULL,
    INDEX idx_staff_role_changes (vendor_id, status)
  )`).catch((e) => { roleTable = null; throw e; });
  return roleTable;
}
async function saveRoleResults(db, vendorId, results) {
  for (const r of Array.isArray(results) ? results.slice(0, 100) : []) {
    const id = cleanPositiveInt(r && r.id);
    if (!id) continue;
    await db.query("UPDATE staff_role_changes SET status = ?, reason = ?, decided_at = NOW() WHERE id = ? AND vendor_id = ? AND status = 'waiting'",
      [r.ok ? 'applied' : 'refused', r.ok ? null : String(r.reason || '').replace(/[^A-Z_]/g, '').slice(0, 40), id, vendorId]);
  }
}
const waitingRoleChanges = async (db, vendorId) => (await db.query("SELECT id, user_id, new_role FROM staff_role_changes WHERE vendor_id = ? AND status = 'waiting' ORDER BY id", [vendorId]))[0] || [];
app.get('/api/vendors/:id/login-accounts', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    if (!vendorId) return res.status(400).json({ error: 'Invalid restaurant' });
    const [rows] = await getDb().query(
      `SELECT id, name, email, phone, role, password_hash, location_id FROM users
       WHERE vendor_id = ? AND COALESCE(email, '') != 'qr-orders@pos.local' ORDER BY id LIMIT 500`,
      [vendorId]
    );
    await ensureRoleChanges(getDb());
    const [changes] = await getDb().query('SELECT user_id, new_role, status, reason FROM staff_role_changes WHERE vendor_id = ? ORDER BY id', [vendorId]);
    const last = new Map(changes.map((c) => [Number(c.user_id), c]));
    const rank = (u) => { const i = ['owner', 'super_admin', 'admin', 'manager'].indexOf(String(u.role || '').toLowerCase()); return i < 0 ? 9 : i; };
    rows.sort((a, b) => rank(a) - rank(b) || a.id - b.id);
    const shown = (email) => (/@staff\.local$/i.test(String(email || '')) ? null : email || null); // our own stand-in address
    res.json(rows.map((u) => ({ id: u.id, name: u.name, email: shown(u.email), phone: u.phone || null, role: u.role, role_change: last.has(Number(u.id)) ? { role: last.get(Number(u.id)).new_role, status: last.get(Number(u.id)).status, reason: last.get(Number(u.id)).reason } : null, can_sign_in_online: OWNER_LEVEL_ROLES.includes(String(u.role || '').toLowerCase()), has_password: !!(u.password_hash && String(u.password_hash).trim() && u.password_hash !== NO_ONLINE_PASSWORD) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vendors/:id/login-accounts/:userId/role', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    const userId = cleanPositiveInt(req.params.userId);
    const role = String((req.body && req.body.role) || '').trim().toLowerCase();
    if (!vendorId || !userId) return res.status(400).json({ error: 'Invalid restaurant or user' });
    if (!STAFF_ROLES.includes(role)) return res.status(400).json({ error: 'Choose a role from the list.' });
    const db = getDb();
    const [users] = await db.query("SELECT id, name, role FROM users WHERE id = ? AND vendor_id = ? AND COALESCE(email, '') != 'qr-orders@pos.local' LIMIT 1", [userId, vendorId]);
    const user = users && users[0];
    if (!user) return res.status(404).json({ error: 'This person was not found in this restaurant.' });
    const old = String(user.role || '').toLowerCase();
    if (old === role) return res.status(400).json({ error: `${user.name} already has this role.` });
    if (OWNER_LEVEL_ROLES.includes(old) && !OWNER_LEVEL_ROLES.includes(role)) {
      const [others] = await db.query(`SELECT id FROM users WHERE vendor_id = ? AND id != ? AND LOWER(role) IN (${OWNER_LEVEL_ROLES.map(() => '?').join(', ')}) LIMIT 1`, [vendorId, userId, ...OWNER_LEVEL_ROLES]);
      if (!others.length) return res.status(400).json({ error: `${user.name} is the only owner or admin here. Make someone else owner or admin first.` });
    }
    await ensureRoleChanges(db);
    await db.query("UPDATE staff_role_changes SET status = 'replaced', decided_at = NOW() WHERE vendor_id = ? AND user_id = ? AND status = 'waiting'", [vendorId, userId]);
    await db.query('INSERT INTO staff_role_changes (vendor_id, user_id, old_role, new_role) VALUES (?, ?, ?, ?)', [vendorId, userId, user.role || null, role]);
    await db.query('UPDATE users SET role = ? WHERE id = ? AND vendor_id = ?', [role, userId, vendorId]);
    await db.query('UPDATE cloud_sessions SET revoked_at = NOW() WHERE user_id = ? AND vendor_id = ? AND revoked_at IS NULL', [userId, vendorId]).catch(() => {});
    await audit('STAFF_ROLE_CHANGED', `Vendor #${vendorId}: ${user.name} (#${userId}) ${old || 'no role'} -> ${role}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vendors/:id/login-accounts/:userId/password', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const vendorId = cleanPositiveInt(req.params.id);
    const userId = cleanPositiveInt(req.params.userId);
    const password = String((req.body && req.body.password) || '');
    if (!vendorId || !userId) return res.status(400).json({ error: 'Invalid restaurant or user' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (/^\d+$/.test(password)) return res.status(400).json({ error: 'Use letters and numbers, not only digits.' });
    if (password.length > 200) return res.status(400).json({ error: 'Password is too long.' });
    const db = getDb();
    const [users] = await db.query(
      `SELECT id, name, email, phone, role FROM users WHERE id = ? AND vendor_id = ? AND LOWER(role) IN (${LOGIN_ACCOUNT_ROLES.map(() => '?').join(', ')}) LIMIT 1`,
      [userId, vendorId, ...LOGIN_ACCOUNT_ROLES]
    );
    const user = users && users[0];
    if (!user) return res.status(404).json({ error: 'Login account not found for this restaurant.' });
    await db.query('UPDATE users SET password_hash = ? WHERE id = ? AND vendor_id = ?', [hashPassword(password), userId, vendorId]);
    // End this person's online sessions and clear lockouts for their email/phone.
    await db.query('UPDATE cloud_sessions SET revoked_at = NOW() WHERE user_id = ? AND vendor_id = ? AND revoked_at IS NULL', [userId, vendorId]).catch(() => {});
    // Same keys as backend/routes/cloud-auth.js: the email, or the last 10 digits of the phone.
    const keys = [user.email && String(user.email).trim().toLowerCase(), user.phone && String(user.phone).replace(/\D/g, '').slice(-10)].filter(Boolean);
    for (const key of keys) await db.query('DELETE FROM cloud_login_lockouts WHERE lock_key = ?', [`acct:${key}`]).catch(() => {});
    await audit('LOGIN_PASSWORD_RESET', 'Vendor #' + vendorId + ': password set for user #' + userId + ' (' + (user.email || user.phone || user.name) + ')');
    res.json({ success: true, user: { id: user.id, name: user.name, email: user.email || null, phone: user.phone || null } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/sync/token/refresh — a POS renews its 30-day sync token ──────────
// Sync tokens were only issued at activation, so every POS stopped uploading after 30 days.
// Accepts this POS's own correctly signed token, even if it expired up to 180 days ago, and only
// for an active restaurant whose code still matches. Returns a fresh 30-day token.
const SYNC_TOKEN_RENEW_GRACE_SECONDS = 180 * 24 * 60 * 60;
app.post('/api/sync/token/refresh', async (req, res) => {
  const authHeader = String(req.headers['authorization'] || '');
  const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const claims = verifySyncToken(token, { graceSeconds: SYNC_TOKEN_RENEW_GRACE_SECONDS });
  if (!claims || !claims.vendorId) {
    return res.status(401).json({ success: false, code: 'INVALID_SYNC_TOKEN', error: 'Sync token cannot be renewed. Please re-activate this POS.' });
  }
  try {
    const [rows] = await getDb().query('SELECT id, vendor_code, status FROM vendors WHERE id = ? LIMIT 1', [claims.vendorId]);
    const vendor = rows && rows[0];
    const inactive = vendor && ['suspended', 'inactive', 'blocked'].includes(String(vendor.status || '').toLowerCase());
    if (!vendor || inactive || (claims.vendorCode && vendor.vendor_code !== claims.vendorCode)) {
      return res.status(403).json({ success: false, code: 'SYNC_TOKEN_RENEW_REFUSED', error: 'This restaurant is not active or its code changed. Please re-activate this POS.' });
    }
    const fresh = generateSyncToken(vendor.id, vendor.vendor_code);
    const exp = JSON.parse(Buffer.from(fresh.split('.')[2], 'base64url').toString('utf8')).exp;
    await audit('SYNC_TOKEN_RENEWED', 'Vendor #' + vendor.id + ' POS renewed its sync token');
    return res.json({ success: true, sync_token: fresh, expires_at: new Date(exp * 1000).toISOString() });
  } catch (err) {
    return res.status(500).json({ success: false, code: 'SYNC_TOKEN_RENEW_FAILED', error: err.message });
  }
});

// ── Customer QR ordering through the gateway (packaged POS clients) ───────────────
// A packaged POS has no direct cloud-database access, so its QR bridge uses these three calls.
// Every call is tied to the POS's own sync token and only ever touches that restaurant's rows.
//   POST /api/sync/qr/tokens     upload table QR token HASHES (never raw tokens)
//   POST /api/sync/qr/inbox      collect new customer orders (marked 'pending_acceptance' = POS has it)
//   POST /api/sync/qr/decisions  accepted / rejected decisions, so the customer sees them
const QR_TOKEN_HASH = /^[a-f0-9]{64}$/;
const QR_ORDER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function qrGatewayClaims(req, res) {
  const authHeader = String(req.headers['authorization'] || '');
  const claims = authHeader.toLowerCase().startsWith('bearer ') ? verifySyncToken(authHeader.slice(7).trim()) : null;
  if (!claims || !claims.vendorId) {
    res.status(401).json({ success: false, code: 'INVALID_SYNC_TOKEN', error: 'Invalid or expired sync token' });
    return null;
  }
  return claims;
}
const qrDate = (v) => (v ? String(v).replace('T', ' ').slice(0, 19) : null);

app.post('/api/sync/qr/tokens', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const tokens = Array.isArray(req.body && req.body.tokens) ? req.body.tokens.slice(0, 200) : [];
  const db = getDb();
  const accepted = []; const skipped = [];
  for (const t of tokens) {
    const hash = String((t && t.token_hash) || '').toLowerCase();
    const status = ['active', 'revoked', 'expired'].includes(t && t.status) ? t.status : null;
    const tableId = cleanPositiveInt(t && t.table_id);
    if (!QR_TOKEN_HASH.test(hash) || !status || !tableId) { skipped.push(hash || null); continue; }
    try {
      const [existing] = await db.query('SELECT id, vendor_id FROM customer_table_tokens WHERE token_hash = ? LIMIT 1', [hash]);
      const label = t.table_label ? String(t.table_label).slice(0, 50) : null;
      const locationId = cleanPositiveInt(t.location_id);
      if (existing && existing.length) {
        if (Number(existing[0].vendor_id) !== vendorId) { skipped.push(hash); continue; } // another restaurant's token
        await db.query(
          'UPDATE customer_table_tokens SET status = ?, expires_at = ?, revoked_at = ?, table_id = ?, table_label = ?, location_id = ? WHERE id = ? AND vendor_id = ?',
          [status, qrDate(t.expires_at), qrDate(t.revoked_at), tableId, label, locationId, existing[0].id, vendorId]
        );
      } else {
        await db.query(
          'INSERT INTO customer_table_tokens (token_hash, vendor_id, location_id, table_id, table_label, status, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [hash, vendorId, locationId, tableId, label, status, qrDate(t.expires_at), qrDate(t.revoked_at)]
        );
      }
      accepted.push(hash);
    } catch (e) {
      skipped.push(hash);
    }
  }
  res.json({ success: true, accepted, skipped: skipped.length });
});

app.post('/api/sync/qr/inbox', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const locationId = cleanPositiveInt(req.body && req.body.location_id);
  try {
    const db = getDb();
    const [rows] = await db.query(
      `SELECT id, order_uuid, location_id, table_id, table_label, customer_name, customer_phone, items_json, estimated_total, status, created_at
       FROM customer_order_inbox
       WHERE vendor_id = ? AND status IN ('new', 'pending_acceptance') AND (location_id = ? OR location_id IS NULL)
       ORDER BY id ASC LIMIT 50`,
      [vendorId, locationId]
    );
    const fresh = rows.filter((r) => r.status === 'new').map((r) => r.id);
    if (fresh.length) {
      await db.query(
        `UPDATE customer_order_inbox SET status = 'pending_acceptance' WHERE vendor_id = ? AND status = 'new' AND id IN (${fresh.map(() => '?').join(', ')})`,
        [vendorId, ...fresh]
      );
    }
    await markCounterSeen(db, vendorId, locationId);
    res.json({ success: true, orders: rows });
  } catch (e) {
    if (/doesn't exist/i.test(e.message)) return res.json({ success: true, orders: [] });
    res.status(500).json({ success: false, error: e.message });
  }
});

// Kitchen stage and bill total of accepted phone orders: { orders: [{ order_uuid, progress, bill_no, bill_total }] }
const QR_PROGRESS = ['accepted', 'cooking', 'ready', 'served', 'paid', 'cancelled'];
app.post('/api/sync/qr/progress', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const orders = Array.isArray(req.body && req.body.orders) ? req.body.orders.slice(0, 100) : [];
  const db = getDb();
  const updated = [];
  for (const o of orders) {
    const uuid = String((o && o.order_uuid) || '').toLowerCase();
    const total = Number(o && o.bill_total);
    if (!QR_ORDER_UUID.test(uuid) || !QR_PROGRESS.includes(o.progress) || !Number.isFinite(total) || total < 0) continue;
    try {
      await db.query('UPDATE customer_order_inbox SET progress = ?, bill_no = ?, bill_total = ? WHERE order_uuid = ? AND vendor_id = ?',
        [o.progress, cleanPositiveInt(o.bill_no), Math.round(total * 100) / 100, uuid, vendorId]);
      updated.push(uuid);
    } catch (e) { /* retried by the POS */ }
  }
  res.json({ success: true, updated });
});

// Which counters are collecting phone orders right now. Guests cannot order while theirs is off.
const counterSeen = new Map();
async function markCounterSeen(db, vendorId, locationId) {
  const key = `${vendorId}:${locationId || 0}`;
  if (Date.now() - (counterSeen.get(key) || 0) < 30000) return;
  counterSeen.set(key, Date.now());
  try {
    const [r] = await db.query('UPDATE customer_counter_presence SET seen_at = UTC_TIMESTAMP() WHERE vendor_id = ? AND location_id = ?', [vendorId, locationId || 0]);
    if (!r || !r.affectedRows) await db.query('INSERT INTO customer_counter_presence (vendor_id, location_id, seen_at) VALUES (?, ?, UTC_TIMESTAMP())', [vendorId, locationId || 0]);
  } catch (e) { counterSeen.delete(key); }
}

app.post('/api/sync/qr/decisions', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const decisions = Array.isArray(req.body && req.body.decisions) ? req.body.decisions.slice(0, 100) : [];
  const db = getDb();
  const updated = [];
  for (const d of decisions) {
    const uuid = String((d && d.order_uuid) || '').toLowerCase();
    if (!QR_ORDER_UUID.test(uuid) || !['accepted', 'rejected'].includes(d.status)) continue;
    try {
      await db.query(
        `UPDATE customer_order_inbox SET status = ?, local_order_id = ?, reject_reason = ?, accepted_at = NOW()
         WHERE order_uuid = ? AND vendor_id = ? AND status IN ('new', 'pending_acceptance')`,
        [d.status, cleanPositiveInt(d.local_order_id), d.reject_reason ? String(d.reject_reason).slice(0, 200) : null, uuid, vendorId]
      );
      updated.push(uuid); // also when already decided: the POS may stop retrying
    } catch (e) { /* retried by the POS */ }
  }
  res.json({ success: true, updated });
});

// ── Jobs, cash counts and manager rounds for the online owner page ─────────────
// Same rows as backend/services/opsCloud.js push(): keep in step. No photos, only text.
//   POST /api/sync/ops  { location_id, records: [{ rec_key, type, team, status, created_at, data }] } → { saved: [rec_key] }
const OPS_TYPES = ['job', 'cash', 'round'];
const OPS_WORD = /^[a-z_]{1,20}$/;
app.post('/api/sync/ops', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const locationId = cleanPositiveInt(req.body && req.body.location_id);
  const word = (v) => (v === null || v === undefined || OPS_WORD.test(String(v)));
  const records = (Array.isArray(req.body && req.body.records) ? req.body.records.slice(0, 50) : []).filter((r) => r
    && /^[A-Za-z0-9: _.-]{5,80}$/.test(String(r.rec_key)) && OPS_TYPES.includes(r.type) && word(r.team) && word(r.status)
    && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(r.created_at)) && r.data && typeof r.data === 'object' && JSON.stringify(r.data).length <= 6000);
  if (!records.length) return res.json({ success: true, saved: [] });
  try {
    const db = getDb();
    const [own] = await db.query('SELECT id FROM locations WHERE id = ? AND vendor_id = ? LIMIT 1', [locationId, vendorId]);
    if (!own.length) return res.status(403).json({ success: false, error: 'Unknown outlet.' });
    const [known] = await db.query(`SELECT rec_key FROM ops_records WHERE vendor_id = ? AND rec_key IN (${records.map(() => '?').join(', ')})`, [vendorId, ...records.map((r) => r.rec_key)]);
    const old = new Set(known.map((r) => r.rec_key));
    const saved = [];
    for (const r of records) {
      const team = r.team || null; const status = r.status || null; const json = JSON.stringify(r.data);
      if (old.has(r.rec_key)) await db.query('UPDATE ops_records SET team = ?, status = ?, data_json = ? WHERE vendor_id = ? AND rec_key = ?', [team, status, json, vendorId, r.rec_key]);
      else await db.query('INSERT INTO ops_records (vendor_id, location_id, rec_key, type, team, status, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [vendorId, locationId, r.rec_key, r.type, team, status, r.created_at, json]);
      old.add(r.rec_key);
      saved.push(r.rec_key);
    }
    res.json({ success: true, saved });
  } catch (e) {
    if (/doesn't exist/i.test(e.message)) return res.json({ success: true, saved: [] }); // table not there yet: the POS tries again
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Customer calls and ratings from the table QR, for packaged POS clients ─────
// Same rules as backend/services/serviceBridge.js poll(): keep in step.
//   POST /api/sync/service/inbox   open calls (last 45 min) and ratings the POS has not stored yet
//   POST /api/sync/service/status  { statuses: [{ request_uuid, status }], feedback: [uuid] }
app.post('/api/sync/service/inbox', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const locationId = cleanPositiveInt(req.body && req.body.location_id);
  try {
    const db = getDb();
    const [requests] = await db.query(
      `SELECT request_uuid, table_id, table_label, kind, note, status FROM customer_service_requests
       WHERE vendor_id = ? AND (location_id = ? OR location_id IS NULL) AND status IN ('new', 'received') AND created_at >= (NOW() - INTERVAL 45 MINUTE)
       ORDER BY id ASC LIMIT 100`, [vendorId, locationId]);
    const [feedback] = await db.query(
      `SELECT feedback_uuid, order_uuid, table_id, table_label, dishes_json, clean_score, service_score, reasons_json, comment FROM customer_feedback
       WHERE vendor_id = ? AND (location_id = ? OR location_id IS NULL) AND status = 'new' ORDER BY id ASC LIMIT 50`, [vendorId, locationId]);
    const fresh = requests.filter((r) => r.status === 'new').map((r) => r.request_uuid);
    if (fresh.length) {
      await db.query(`UPDATE customer_service_requests SET status = 'received' WHERE vendor_id = ? AND status = 'new' AND request_uuid IN (${fresh.map(() => '?').join(', ')})`, [vendorId, ...fresh]);
    }
    res.json({ success: true, requests, feedback });
  } catch (e) {
    if (/doesn't exist/i.test(e.message)) return res.json({ success: true, requests: [], feedback: [] });
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/sync/service/status', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const list = (v) => (Array.isArray(v) ? v.slice(0, 100) : []);
  try {
    const db = getDb();
    for (const s of list(req.body && req.body.statuses)) {
      if (!s || !QR_ORDER_UUID.test(String(s.request_uuid)) || !['taken', 'done'].includes(s.status)) continue;
      await db.query('UPDATE customer_service_requests SET status = ? WHERE request_uuid = ? AND vendor_id = ?', [s.status, String(s.request_uuid).toLowerCase(), vendorId]);
    }
    for (const u of list(req.body && req.body.feedback)) {
      if (!QR_ORDER_UUID.test(String(u))) continue;
      await db.query("UPDATE customer_feedback SET status = 'received' WHERE feedback_uuid = ? AND vendor_id = ?", [String(u).toLowerCase(), vendorId]);
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Online channel orders (QuickerBite) for packaged POS clients ──────────────
// Same SQL as backend/services/channels/orders.js fetchForPos / applyPosDecisions: keep in step.
//   POST /api/sync/channel-orders/inbox      undecided + recently changed orders ('new' → 'pending_acceptance')
//   POST /api/sync/channel-orders/decisions  the cashier's accepted / rejected, read by QuickerBite on its next send
app.post('/api/sync/channel-orders/inbox', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const locationId = cleanPositiveInt(req.body && req.body.location_id);
  try {
    const db = getDb();
    const [rows] = await db.query(
      `SELECT id, channel, external_order_id, external_order_number, external_state, service_type, customer_name,
              pickup_token, customer_notes, payment_method, paid, payable_amount, items_json, placed_at, ready_by, status, location_id
       FROM channel_order_inbox
       WHERE vendor_id = ? AND (location_id = ? OR location_id IS NULL)
         AND (status IN ('new', 'pending_acceptance') OR updated_at >= (NOW() - INTERVAL 6 HOUR))
       ORDER BY id DESC LIMIT 100`,
      [vendorId, locationId]
    );
    const fresh = rows.filter((r) => r.status === 'new').map((r) => r.id);
    if (fresh.length) {
      await db.query(
        `UPDATE channel_order_inbox SET status = 'pending_acceptance', updated_at = NOW()
         WHERE vendor_id = ? AND status = 'new' AND id IN (${fresh.map(() => '?').join(', ')})`,
        [vendorId, ...fresh]
      );
    }
    res.json({ success: true, orders: rows });
  } catch (e) {
    if (/doesn't exist/i.test(e.message)) return res.json({ success: true, orders: [] });
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/sync/channel-orders/decisions', async (req, res) => {
  const claims = qrGatewayClaims(req, res); if (!claims) return;
  const vendorId = Number(claims.vendorId);
  const decisions = Array.isArray(req.body && req.body.decisions) ? req.body.decisions.slice(0, 100) : [];
  const db = getDb();
  const updated = [];
  for (const d of decisions) {
    const id = String((d && d.external_order_id) || '').slice(0, 64);
    const channel = String((d && d.channel) || 'QUICKERBITE').toUpperCase().slice(0, 20);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || !['accepted', 'rejected'].includes(d.status)) continue;
    try {
      await db.query(
        `UPDATE channel_order_inbox SET status = ?, local_order_id = ?, reject_reason = ?, decided_at = NOW(), updated_at = NOW()
         WHERE channel = ? AND external_order_id = ? AND vendor_id = ? AND status IN ('new', 'pending_acceptance')`,
        [d.status, cleanPositiveInt(d.local_order_id),
          d.status === 'rejected' ? (String(d.reject_reason || '').slice(0, 200) || 'Not accepted by the restaurant') : null,
          channel, id, vendorId]
      );
      updated.push(id); // also when already decided: the POS may stop retrying
    } catch (e) { /* retried by the POS */ }
  }
  res.json({ success: true, updated });
});

// ── POST /api/sync/gateway (HTTPS Sync Gateway for packaged POS clients) ──────
// A counter hangs up when it hears nothing for 30 s, and a big upload takes longer: it was then sent again every
// minute and never confirmed. So while the work goes on, a space is sent every few seconds (JSON allows leading
// spaces, so every installed counter understands it). Quick answers are sent as before, with their real status.
const KEEP_ALIVE_MS = Number(process.env.SYNC_KEEP_ALIVE_MS) || 10000;
function keepCounterWaiting(res) {
  const json = res.json.bind(res);
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return clearInterval(timer);
    if (!res.headersSent) {
      res.status(200);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
    }
    res.write(' ');
  }, KEEP_ALIVE_MS);
  res.on('close', () => clearInterval(timer));
  // After the first space the status is already 200: a failure then has no "accepted", so nothing is marked as sent.
  res.json = (body) => {
    clearInterval(timer);
    if (!res.headersSent) return json(body);
    res.end(JSON.stringify(body));
    return res;
  };
}
// One upload per outlet at a time: two of the same would both miss each other's new rows and store them twice.
const outletQueue = new Map();
async function takeOutletTurn(key) {
  const before = outletQueue.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = before.then(() => mine);
  outletQueue.set(key, tail);
  let limit;
  await Promise.race([before, new Promise((resolve) => { limit = setTimeout(resolve, 5 * 60 * 1000); })]); // never stuck behind a hung one
  clearTimeout(limit);
  return () => { release(); if (outletQueue.get(key) === tail) outletQueue.delete(key); };
}

app.post('/api/sync/gateway', async (req, res) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    return res.status(401).json({ success: false, code: 'UNAUTHORIZED_SYNC_TOKEN', error: 'Sync token required' });
  }
  const token = authHeader.slice(7).trim();
  const claims = verifySyncToken(token);
  if (!claims || !claims.vendorId) {
    return res.status(401).json({ success: false, code: 'INVALID_SYNC_TOKEN', error: 'Invalid or expired sync token' });
  }

  const { orders, tables = {}, scope = {} } = req.body || {};
  const db = getDb();
  const incomingTables = {
    ...tables,
    orders: Array.isArray(tables.orders) ? tables.orders : orders
  };
  const uploaded = {};
  const accepted = {};
  const warnings = {};
  let totalAccepted = 0;

  keepCounterWaiting(res);
  const done = await takeOutletTurn(`${claims.vendorId}:${cleanPositiveInt(scope.location_id) || 0}`);
  try {
    if (res.destroyed) return; // the counter gave up while waiting; it sends the same rows again
    // Staff, outlets, tables and menu first (bills point at them), then bills, then everything that points at bills.
    const MASTER_FIRST = ['users', 'staff', 'vehicles', 'roles', 'locations', 'restaurant_details', 'restaurant_areas', 'restaurant_tables', 'categories', 'menu_items', 'inventory_items', 'customers'];
    const context = {};
    let roleChanges = [];
    try {
      await ensureRoleChanges(db);
      await saveRoleResults(db, Number(claims.vendorId), req.body && req.body.role_results);
      roleChanges = await waitingRoleChanges(db, Number(claims.vendorId));
      context.heldRoles = new Set(roleChanges.map((c) => Number(c.user_id)));
    } catch (e) { warnings.role_changes = e.message; }
    const record = (tableName, result) => {
      uploaded[tableName] = result.count;
      accepted[tableName] = result.ids;
      if (result.warning) warnings[tableName] = result.warning;
      totalAccepted += result.count;
    };
    for (const tableName of MASTER_FIRST.filter((name) => SYNC_GATEWAY_TABLES[name])) {
      record(tableName, await upsertGatewayRows(db, tableName, incomingTables[tableName], claims, scope, context));
    }

    const orderResult = await upsertGatewayRows(db, 'orders', incomingTables.orders, claims, scope, context);
    record('orders', orderResult);
    context.orderIds = new Set(orderResult.ids.map((id) => cleanPositiveInt(id)).filter(Boolean));

    for (const tableName of Object.keys(SYNC_GATEWAY_TABLES).filter((name) => name !== 'orders' && !MASTER_FIRST.includes(name))) {
      record(tableName, await upsertGatewayRows(db, tableName, incomingTables[tableName], claims, scope, context));
    }

    await dropRemovedItems(db, claims.vendorId, incomingTables, accepted).catch((e) => { warnings.order_items_removed = e.message; });

    // Only for people this counter just sent, under the number they have there.
    const localIds = new Map([...((context.idMap && context.idMap.users) || [])].map(([local, cloud]) => [Number(cloud), Number(local)]));
    return res.json({
      success: true,
      role_changes: roleChanges.filter((c) => localIds.has(Number(c.user_id))).map((c) => ({ id: Number(c.id), user_id: localIds.get(Number(c.user_id)), role: c.new_role })),
      vendorId: claims.vendorId,
      uploaded,
      accepted,
      warnings,
      uploadedOrders: uploaded.orders || 0,
      totalAccepted,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: 'SYNC_GATEWAY_UPLOAD_FAILED',
      error: err.message
    });
  } finally {
    done();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// API ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// ── POST /api/login ───────────────────────────────────────────────────────────
// Wrong passwords: 8 for one account or 30 from one address lock the login for 15 minutes.
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFailures = new Map(); // key -> { count, since }
function loginKeys(req, email) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  const ip = String(req.headers['cf-connecting-ip'] || forwarded || req.socket.remoteAddress || 'unknown');
  return [['a:' + String(email).trim().toLowerCase().slice(0, 190), 8], ['i:' + ip.slice(0, 60), 30]];
}
function loginWaitMinutes(keys) {
  const now = Date.now();
  if (loginFailures.size > 5000) for (const [k, v] of loginFailures) if (now - v.since > LOGIN_LOCK_MS) loginFailures.delete(k);
  let wait = 0;
  for (const [key, max] of keys) {
    const f = loginFailures.get(key);
    if (!f) continue;
    const left = f.since + LOGIN_LOCK_MS - now;
    if (left <= 0) loginFailures.delete(key);
    else if (f.count >= max) wait = Math.max(wait, Math.ceil(left / 60000));
  }
  return wait;
}
function loginFailed(keys) {
  for (const [key] of keys) loginFailures.set(key, { count: (loginFailures.get(key)?.count || 0) + 1, since: Date.now() });
}

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) return res.status(400).json({ error: 'Email and password required' });
    const lockKeys = loginKeys(req, email);
    const waitMinutes = loginWaitMinutes(lockKeys);
    if (waitMinutes) return res.status(429).json({ code: 'LOGIN_LOCKED', error: `Too many wrong attempts. Try again in ${waitMinutes} minutes.` });
    
    // Ensure ACTIVATION_TOKEN_SECRET is present (fail-closed)
    getActivationTokenSecret();

    const db = getDb();
    const [users] = await db.query(
      'SELECT id, name, email, role, phone, status, password_hash FROM saas_users WHERE LOWER(TRIM(email)) = ?',
      [String(email).trim().toLowerCase()]
    );
    if (!users.length) { loginFailed(lockKeys); return res.status(401).json({ error: 'Invalid email or password' }); }
    const user = users[0];
    if (user.status === 'suspended') return res.status(403).json({ error: 'Account suspended' });

    const authRes = verifyPassword(password, user.password_hash);
    if (!authRes.ok) {
      loginFailed(lockKeys);
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    loginFailures.delete(lockKeys[0][0]);

    if (authRes.upgradeHash) {
      try {
        await db.query('UPDATE saas_users SET password_hash = ? WHERE id = ?', [authRes.upgradeHash, user.id]);
        console.log(`[SaaS Auth] Transparently upgraded password hash for admin user #${user.id}`);
      } catch (e) {
        console.warn('[SaaS Auth] Could not persist upgraded password hash:', e.message);
      }
    }

    // Sanitize user object (never leak credentials or hashes)
    const sanitizedUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      phone: user.phone,
      status: user.status
    };

    const token = signSaasToken(sanitizedUser);
    res.json({ success: true, user: sanitizedUser, token });
  } catch (e) {
    if (e.code === 'ACTIVATION_TOKEN_SECRET_MISSING') {
      return res.status(500).json({ error: 'SaaS security configuration error: ACTIVATION_TOKEN_SECRET is missing.', code: 'SECRET_REQUIRED' });
    }
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/vendors ──────────────────────────────────────────────────────────
app.get('/api/vendors', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const [rows] = await getDb().query(`
      SELECT id, business_name, vendor_code, tenant_id, slug, email, phone, status, features, support_pin,
        COALESCE(plan_name,'Professional POS') as plan_name,
        COALESCE(plan_price,2499.00) as plan_price,
        renewal_date,
        COALESCE(grace_period_days,7) as grace_period_days,
        COALESCE(subscription_status,'ACTIVE') as subscription_status,
        created_at
      FROM vendors ORDER BY id ASC
    `);
    res.json(rows.map(v => ({ ...v, features: typeof v.features === 'string' ? JSON.parse(v.features) : (v.features || {}) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vendors/activate — POS Activation via Token (Cloud-Authoritative) ─
app.post('/api/vendors/activate', async (req, res) => {
  try {
    const { activation_token } = req.body;
    if (!activation_token || !String(activation_token).trim()) {
      return res.status(400).json({ error: 'activation_token is required', code: 'TOKEN_REQUIRED' });
    }

    const tokenData = verifyActivationToken(activation_token);
    if (!tokenData) {
      return res.status(401).json({
        error: 'Invalid or expired activation token. Please generate a new one from SaaS Admin.',
        code: 'INVALID_OR_EXPIRED_ACTIVATION_TOKEN'
      });
    }

    const { vendorId, vendorCode } = tokenData;
    const db = getDb();

    // Fetch vendor from cloud TiDB
    const [rows] = await db.query(
      'SELECT id, business_name, vendor_code, email, phone, features FROM vendors WHERE id = ?',
      [vendorId]
    );

    if (!rows.length) {
      return res.status(404).json({
        error: 'Vendor not found in SaaS Cloud.',
        code: 'VENDOR_NOT_FOUND'
      });
    }

    const vendor = rows[0];
    const dbCode = vendor.vendor_code || vendorCode;
    if (dbCode !== vendorCode) {
      return res.status(401).json({
        error: 'Token vendor_code mismatch. Please regenerate token.',
        code: 'INVALID_OR_EXPIRED_ACTIVATION_TOKEN'
      });
    }

    const features = typeof vendor.features === 'string'
      ? JSON.parse(vendor.features || '{}')
      : (vendor.features || {
          takeaway: true, dinein: true, billing: true, kds: true, waiter: true, customer_qr: true, inventory: true, multi_outlet: true, hr: true
        });

    const cleanPositiveInt = (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    // Every setup gets its own fresh PIN, shown once in the setup wizard and saved only on that counter.
    // Staff PINs are never stored online.
    let adminPin;
    do { adminPin = String(crypto.randomInt(1000, 10000)); } while (adminPin === '1234');
    let adminEmail = vendor.email || `admin.${String(vendorCode).toLowerCase().replace(/[^a-z0-9]/g, '')}@restaurant.local`;
    let locations = [];
    try {
        const locs = await fetchLocationRowsForActivation(db, vendorId, true);
        if (Array.isArray(locs) && locs.length > 0) {
          locations = normalizeActivationLocations(locs, vendorId);
        }
        if (locations.length === 0) {
          const anyLocs = await fetchLocationRowsForActivation(db, vendorId, false);
          if (Array.isArray(anyLocs) && anyLocs.length > 0) {
            try {
              const locationColumns = await getTableColumns(db, 'locations');
              if (locationColumns.has('is_active')) {
                await db.query('UPDATE locations SET is_active = 1 WHERE vendor_id = ?', [vendorId]);
              }
            } catch (uErr) {}
            locations = normalizeActivationLocations(anyLocs.map(l => ({ ...l, is_active: 1 })), vendorId);
          }
      }
    } catch (lErr) { /* non-fatal */ }

    if (locations.length === 0) {
      return res.status(409).json({
        success: false,
        code: 'NO_ACTIVE_OUTLETS_CONFIGURED',
        error: 'No active outlet is configured in SaaS Admin. Add Noida/Gurgaon or another outlet before POS activation.'
      });
    }

    const requestedLocationId = cleanPositiveInt(req.body?.location_id || req.body?.selected_location_id || tokenData.locationId);
    const defaultLocation = locations.find(l => l.id === requestedLocationId || l.location_id === requestedLocationId) || locations[0];
    const defaultLocationId = defaultLocation.id;
    const defaultRestaurantId = cleanPositiveInt(defaultLocation.restaurant_id) || defaultLocationId;

    const restaurantDetails = await fetchRestaurantDetails(db, vendorId, {
      business_name: vendor.business_name,
      email: vendor.email,
      phone: vendor.phone,
      restaurant_id: defaultRestaurantId,
      location_id: defaultLocationId
    });
    const responseRestaurantId = cleanPositiveInt(restaurantDetails.restaurant_id) || defaultRestaurantId;

    let adminUser = {
      id: null,
      name: vendor.business_name || 'Admin',
      email: adminEmail,
      role: 'admin',
      vendor_id: Number(vendorId),
      location_id: defaultLocationId,
      avatar_url: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(vendor.business_name || 'Admin')}`,
      pin_configured: true
    };

    try {
      const [users] = await db.query(
        "SELECT id, name, email, role, location_id, avatar_url FROM users WHERE vendor_id = ? AND (role = 'admin' OR role = 'super_admin' OR role = 'owner') AND COALESCE(password_hash, '') != ? AND COALESCE(email, '') NOT LIKE 'counter-u%@staff.local' ORDER BY id ASC LIMIT 1",
        [vendorId, NO_ONLINE_PASSWORD] // not a login uploaded by a counter: its PIN would be reset to 1234 here
      );
      if (users.length) {
        const u = users[0];
        if (u.email) adminEmail = u.email;
        adminUser = {
          id: u.id,
          name: u.name || vendor.business_name,
          email: u.email || adminEmail,
          role: u.role || 'admin',
          vendor_id: Number(vendorId),
          location_id: Number(u.location_id || defaultLocationId),
          avatar_url: u.avatar_url || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(u.name || 'Admin')}`,
          pin_configured: Boolean(adminPin)
        };
      } else {
        try {
          const tempAdminPassword = crypto.randomBytes(16).toString('hex');
          const securePasswordHash = hashPassword(tempAdminPassword);
          const [ins] = await db.query(
            "INSERT INTO users (vendor_id, name, email, password_hash, role, pin, location_id) VALUES (?, ?, ?, ?, 'admin', NULL, ?)",
            [vendorId, vendor.business_name, adminEmail, securePasswordHash, defaultLocationId]
          );
          adminUser.id = ins.insertId;
        } catch (e) {}
      }
    } catch (uErr) { /* non-fatal fallback */ }

    // Fetch master categories from SaaS Cloud TiDB
    let categories = [];
    try {
      categories = await fetchVendorRowsForActivation(
        db,
        'categories',
        ['id', 'vendor_id', 'location_id', 'name', 'type', 'is_active', 'sort_order'],
        vendorId,
        ['sort_order', 'id'],
        { is_active: 1, sort_order: 0 }
      );
    } catch (cErr) {}

    // Fetch master menu items from SaaS Cloud TiDB
    let menuItems = [];
    try {
      const [itemRows] = await db.query(
        'SELECT id, vendor_id, location_id, category_id, name, price, type, is_available, inventory_item_id, inventory_qty_per_unit, image_base64, image_url FROM menu_items WHERE vendor_id = ? ORDER BY id ASC',
        [vendorId]
      );
      if (Array.isArray(itemRows)) menuItems = itemRows;
    } catch (mErr) {}

    // Fetch restaurant areas from SaaS Cloud TiDB
    let restaurantAreas = [];
    try {
      restaurantAreas = await fetchVendorRowsForActivation(
        db,
        'restaurant_areas',
        ['id', 'vendor_id', 'restaurant_id', 'location_id', 'name', 'is_active'],
        vendorId,
        ['id'],
        { is_active: 1 }
      );
    } catch (aErr) {}

    // Fetch restaurant tables from SaaS Cloud TiDB
    let restaurantTables = [];
    try {
      restaurantTables = await fetchVendorRowsForActivation(
        db,
        'restaurant_tables',
        ['id', 'vendor_id', 'restaurant_id', 'location_id', 'area_id', 'table_number', 'capacity', 'status', 'is_active'],
        vendorId,
        ['id'],
        { is_active: 1, status: 'available' }
      );
    } catch (tErr) {}

    const syncToken = generateSyncToken(vendor.id, vendorCode);

    await audit('POS_CLIENT_ACTIVATED', `POS activated for vendor "${vendor.business_name}" (#${vendor.id}) code: ${vendorCode}`);

    res.json({
      success: true,
      vendor_id: vendor.id,
      vendor_code: vendorCode,
      vendor_name: vendor.business_name,
      admin_email: adminEmail,
      admin_pin: adminPin,
      admin_user: adminUser,
      restaurant_id: responseRestaurantId,
      selected_location_id: defaultLocationId,
      location_id: defaultLocationId,
      locations,
      restaurant_details: { ...restaurantDetails, restaurant_id: responseRestaurantId, location_id: defaultLocationId },
      categories,
      menu_items: menuItems,
      restaurant_areas: restaurantAreas,
      restaurant_tables: restaurantTables,
      features,
      sync_token: syncToken
    });
  } catch (err) {
    console.error('[SaaS Admin Activation Error]:', err.message);
    res.status(500).json({ error: err.message, code: 'ACTIVATION_SERVER_ERROR' });
  }
});

// ── POST /api/vendors/:id/generate-token ─────────────────────────────────────
app.post('/api/vendors/:id/generate-token', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const [rows] = await db.query('SELECT id, business_name, vendor_code, slug, email FROM vendors WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Vendor not found' });

    const vendor = rows[0];
    const activeOutlets = await fetchActiveOutletsForToken(db, vendor.id);
    if (activeOutlets.length === 0) return sendNoActiveOutlets(res);
    const requestedLocationId = cleanPositiveInt(req.body?.location_id || req.body?.selected_location_id);
    const selectedOutlet = activeOutlets.find(outlet => Number(outlet.id) === Number(requestedLocationId)) || activeOutlets[0];

    let vendorCode = vendor.vendor_code;
    if (!vendorCode) {
      const sp = (vendor.slug || vendor.business_name || 'ven').replace(/[^a-z0-9]/gi, '').substring(0, 4).toUpperCase();
      vendorCode = `HP-${sp || 'VEN'}-${Math.floor(1000 + Math.random() * 9000)}`;
      await db.query('UPDATE vendors SET vendor_code = ? WHERE id = ?', [vendorCode, vendor.id]);
    }

    const token = generateActivationToken(vendor.id, vendorCode, selectedOutlet.id);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await audit('GENERATE_ACTIVATION_TOKEN', `Token for "${vendor.business_name}" (#${vendor.id}) outlet "${selectedOutlet.name || selectedOutlet.id}" by ${req.saasAdmin?.email || 'admin'}`);

    res.json({
      success: true,
      token,
      vendor_name: vendor.business_name,
      vendor_code: vendorCode,
      selected_location_id: selectedOutlet.id,
      selected_location_name: selectedOutlet.name || `Outlet #${selectedOutlet.id}`,
      active_outlet_count: activeOutlets.length,
      expires_at: expiresAt
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vendors — Create vendor (must come AFTER /:id/generate-token) ──
app.post('/api/vendors', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const {
      business_name, slug, email, phone, plan_name, plan_price, renewal_date,
      grace_period_days, features, owner_name, owner_password, tax_percent,
      brand_name, address, tax_enabled, tax_name, tax_mode, gst, gst_number,
      fssai, fssai_number, brand_logo_url, default_outlet_name, outlet_address
    } = req.body;
    if (!business_name || !slug) return res.status(400).json({ error: 'business_name and slug required' });
    const initialOutletName = String(default_outlet_name || '').trim();
    if (!initialOutletName) {
      return res.status(400).json({
        success: false,
        code: 'DEFAULT_OUTLET_REQUIRED',
        error: 'Initial Branch / Outlet Name is required before creating a POS vendor.'
      });
    }

    const vendor_code = `HP-VEN-${Date.now().toString().slice(-5)}`;
    const tenant_id = `TEN-${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`;
    const db = getDb();

    const [result] = await db.query(
      `INSERT INTO vendors (business_name, vendor_code, tenant_id, slug, email, phone, status, plan_name, plan_price, renewal_date, grace_period_days, subscription_status, features)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'ACTIVE', ?)`,
      [business_name.trim(), vendor_code, tenant_id, slug.trim().toLowerCase(), email || null, phone || null,
       plan_name || 'Professional POS', plan_price || 2499.00, renewal_date || null, grace_period_days || 7,
       JSON.stringify(features || { takeaway: true, dinein: true, billing: true, kds: true, waiter: true, inventory: true, hr: true })]
    );
    const vendorId = result.insertId;
    const initialPassword = owner_password || crypto.randomBytes(12).toString('base64url');
    const ownerPasswordHash = hashPassword(initialPassword);
    let locationId = null;
    try {
      const locationColumns = await getTableColumns(db, 'locations');
      const locationValues = {
        vendor_id: vendorId,
        restaurant_id: 1,
        name: initialOutletName,
        address: outlet_address || address || null,
        is_active: 1
      };
      const fields = Object.keys(locationValues).filter(field => locationColumns.has(field));
      const [locResult] = await db.query(
        `INSERT INTO locations (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        fields.map(field => locationValues[field])
      );
      locationId = locResult.insertId || 1;
    } catch (e) {
      return res.status(500).json({
        success: false,
        code: 'INITIAL_OUTLET_CREATE_FAILED',
        error: `Vendor was created, but the initial outlet could not be saved: ${e.message}`
      });
    }

    try {
      await upsertRestaurantDetails(db, vendorId, {
        name: brand_name || business_name,
        brand_name: brand_name || business_name,
        address,
        phone,
        email,
        tax_enabled,
        tax_percent,
        tax_name,
        tax_mode,
        gst: gst || gst_number,
        gst_number: gst_number || gst,
        fssai_number: fssai_number || fssai,
        brand_logo_url,
        restaurant_id: 1,
        location_id: locationId || null
      }, { business_name, email, phone, location_id: locationId || null });
    } catch (e) {
      console.error('Failed to create restaurant_details:', e.message);
    }
    try {
      const userColumns = await getTableColumns(db, 'users');
      const userValues = {
        vendor_id: vendorId,
        name: owner_name || business_name.trim(),
        email: email || `admin@${slug}.in`,
        password_hash: ownerPasswordHash,
        role: 'admin',
        pin: null, // PINs live only on the counter
        is_active: 1,
        location_id: locationId || null
      };
      const fields = Object.keys(userValues).filter(field => userColumns.has(field));
      await db.query(
        `INSERT INTO users (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        fields.map(field => userValues[field])
      );
    } catch (e) {}
    await audit('ONBOARD_VENDOR', `Onboarded: ${business_name} (ID: ${vendorId})`);
    res.json({ success: true, id: vendorId, vendor_code, tenant_id, message: `${business_name} onboarded successfully` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/vendors/:id ──────────────────────────────────────────────────────
app.put('/api/vendors/:id', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const {
      business_name, slug, email, phone, status, plan_name, plan_price,
      renewal_date, grace_period_days, subscription_status, features, support_pin
    } = req.body;
    const updates = []; const values = [];
    if (business_name !== undefined) { updates.push('business_name = ?'); values.push(String(business_name).trim()); }
    if (slug !== undefined) { updates.push('slug = ?'); values.push(String(slug).trim().toLowerCase()); }
    if (email !== undefined) { updates.push('email = ?'); values.push(email || null); }
    if (phone !== undefined) { updates.push('phone = ?'); values.push(phone || null); }
    if (support_pin !== undefined) { updates.push('support_pin = ?'); values.push(support_pin || null); }
    if (status !== undefined) { updates.push('status = ?'); values.push(status); }
    if (plan_name !== undefined) { updates.push('plan_name = ?'); values.push(plan_name); }
    if (plan_price !== undefined) { updates.push('plan_price = ?'); values.push(plan_price); }
    if (renewal_date !== undefined) { updates.push('renewal_date = ?'); values.push(renewal_date); }
    if (grace_period_days !== undefined) { updates.push('grace_period_days = ?'); values.push(grace_period_days); }
    if (subscription_status !== undefined) { updates.push('subscription_status = ?'); values.push(subscription_status); }
    if (features !== undefined) { updates.push('features = ?'); values.push(JSON.stringify(features)); }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
    values.push(req.params.id);
    await getDb().query(`UPDATE vendors SET ${updates.join(', ')} WHERE id = ?`, values);
    await audit('UPDATE_VENDOR', `Updated vendor #${req.params.id}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vendors/update — Frontend-friendly alias for PUT /api/vendors/:id ─
app.post('/api/vendors/update', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const {
      id, status, plan_name, plan_price, renewal_date, grace_period_days,
      subscription_status, features, business_name, slug, email, phone, support_pin
    } = req.body;
    if (!id) return res.status(400).json({ error: 'id is required' });
    const updates = []; const values = [];
    if (business_name !== undefined) { updates.push('business_name = ?'); values.push(String(business_name).trim()); }
    if (slug !== undefined) { updates.push('slug = ?'); values.push(String(slug).trim().toLowerCase()); }
    if (email !== undefined) { updates.push('email = ?'); values.push(email || null); }
    if (phone !== undefined) { updates.push('phone = ?'); values.push(phone || null); }
    if (support_pin !== undefined) { updates.push('support_pin = ?'); values.push(support_pin || null); }
    if (status !== undefined) { updates.push('status = ?'); values.push(status); }
    if (plan_name !== undefined) { updates.push('plan_name = ?'); values.push(plan_name); }
    if (plan_price !== undefined) { updates.push('plan_price = ?'); values.push(plan_price); }
    if (renewal_date !== undefined) { updates.push('renewal_date = ?'); values.push(renewal_date); }
    if (grace_period_days !== undefined) { updates.push('grace_period_days = ?'); values.push(grace_period_days); }
    if (subscription_status !== undefined) { updates.push('subscription_status = ?'); values.push(subscription_status); }
    if (features !== undefined) { updates.push('features = ?'); values.push(JSON.stringify(features)); }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
    values.push(id);
    await getDb().query(`UPDATE vendors SET ${updates.join(', ')} WHERE id = ?`, values);
    await audit('UPDATE_VENDOR', `Updated vendor #${id}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ── GET /api/vendors/:id/stats ────────────────────────────────────────────────
app.get('/api/vendors/:id/stats', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const [[orderData]] = await db.query(`SELECT COUNT(*) as total_orders, COALESCE(SUM(total_amount),0) as total_revenue FROM orders WHERE vendor_id = ?`, [req.params.id]).catch(() => [[{ total_orders: 0, total_revenue: 0 }]]);
    const [[staffData]] = await db.query(`SELECT COUNT(*) as staff_count FROM users WHERE vendor_id = ? AND role != 'admin'`, [req.params.id]).catch(() => [[{ staff_count: 0 }]]);
    res.json({ ...orderData, ...staffData });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vendors/:id/config ───────────────────────────────────────────────
app.get('/api/vendors/:id/config', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const [rows] = await getDb().query('SELECT id, business_name, vendor_code, slug FROM vendors WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Vendor not found' });
    const v = rows[0];
    const vendorCode = v.vendor_code || `HP-VEN-${v.id}`;
    const activationToken = generateActivationToken(v.id, vendorCode);
    res.json({
      vendor_id: v.id,
      vendor_name: v.business_name,
      vendor_slug: v.slug,
      vendor_code: vendorCode,
      activation_token: activationToken,
      expires_in_days: 7,
      setup_instructions: [
        'Download & install HappyPie POS on the restaurant computer',
        'Launch the POS app and open the Setup Wizard',
        'Paste this SaaS Admin activation token',
        'The POS will verify online once and then run offline-first on local SQLite',
        'Do not copy cloud database credentials or .env files to client machines'
      ]
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET/POST /api/vendors/:id/outlets ─────────────────────────────────────────
app.get('/api/vendors/:id/outlets', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const [rows] = await getDb().query('SELECT * FROM locations WHERE vendor_id = ? ORDER BY id ASC', [req.params.id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vendors/:id/outlets', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { name, address } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    const db = getDb();
    const locationColumns = await getTableColumns(db, 'locations');
    const locationValues = {
      vendor_id: Number(req.params.id),
      restaurant_id: 1,
      name: String(name).trim(),
      address: address || null,
      is_active: 1
    };
    const fields = Object.keys(locationValues).filter(field => locationColumns.has(field));
    const [r] = await db.query(
      `INSERT INTO locations (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      fields.map(field => locationValues[field])
    );
    await audit('CREATE_OUTLET', `Created outlet "${name}" (#${r.insertId}) for vendor #${req.params.id}`);
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/vendors/:vendorId/outlets/:outletId', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { name, address, is_active } = req.body;
    const db = getDb();
    const columns = await getTableColumns(db, 'locations');
    const updates = [];
    const values = [];
    if (name !== undefined && columns.has('name')) { updates.push('name = ?'); values.push(String(name).trim()); }
    if (address !== undefined && columns.has('address')) { updates.push('address = ?'); values.push(address || null); }
    if (is_active !== undefined && columns.has('is_active')) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
    values.push(req.params.vendorId, req.params.outletId);
    await db.query(`UPDATE locations SET ${updates.join(', ')} WHERE vendor_id = ? AND id = ?`, values);
    await audit('UPDATE_OUTLET', `Updated outlet #${req.params.outletId} for vendor #${req.params.vendorId}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/vendors/:vendorId/outlets/:outletId', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const columns = await getTableColumns(db, 'locations');
    if (columns.has('is_active')) {
      await db.query('UPDATE locations SET is_active = 0 WHERE vendor_id = ? AND id = ?', [req.params.vendorId, req.params.outletId]);
    } else {
      await db.query('DELETE FROM locations WHERE vendor_id = ? AND id = ?', [req.params.vendorId, req.params.outletId]);
    }
    await audit('DELETE_OUTLET', `Removed outlet #${req.params.outletId} for vendor #${req.params.vendorId}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/vendors/:id/restaurant-details', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const [vendors] = await db.query('SELECT id, business_name, email, phone FROM vendors WHERE id = ?', [req.params.id]);
    if (!vendors.length) return res.status(404).json({ error: 'Vendor not found' });
    const details = await fetchRestaurantDetails(db, req.params.id, vendors[0]);
    res.json(details);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/vendors/:id/restaurant-details', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const [vendors] = await db.query('SELECT id, business_name, email, phone FROM vendors WHERE id = ?', [req.params.id]);
    if (!vendors.length) return res.status(404).json({ error: 'Vendor not found' });
    const details = await upsertRestaurantDetails(db, req.params.id, req.body, vendors[0]);
    await audit('UPDATE_RESTAURANT_DETAILS', `Updated restaurant details for vendor #${req.params.id}`);
    res.json({ success: true, restaurant_details: details });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/analytics ────────────────────────────────────────────────────────
app.get('/api/vendors/analytics/global', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const db = getDb();
    const [[vs]] = await db.query(`SELECT COUNT(*) as total_vendors, SUM(status='active') as active_vendors, SUM(status='suspended') as suspended_vendors FROM vendors`);
    const [[orders]] = await db.query(`SELECT COUNT(*) as total_orders, COALESCE(SUM(total_amount),0) as total_revenue FROM orders`).catch(() => [[{ total_orders: 0, total_revenue: 0 }]]);
    const [[today]] = await db.query(`SELECT COUNT(*) as today_orders FROM orders WHERE DATE(created_at) = CURDATE()`).catch(() => [[{ today_orders: 0 }]]);
    res.json({ ...vs, ...orders, ...today, mrr: (vs.active_vendors || 0) * 2499 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET/POST /api/tickets ─────────────────────────────────────────────────────
app.get('/api/tickets', requireSaasAdminMiddleware, async (req, res) => {
  try { const [r] = await getDb().query('SELECT * FROM saas_tickets ORDER BY created_at DESC'); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/tickets', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { ticketId, ticket_id, id, status, vendor_id, vendor_name, subject, description, priority } = req.body;
    const db = getDb();
    if (status && (ticketId || ticket_id || id)) {
      const session = requireSaasAdminAuth(req, res);
      if (!session) return;
      await db.query('UPDATE saas_tickets SET status = ? WHERE id = ?', [status, ticketId || ticket_id || id]);
      return res.json({ success: true });
    }
    const [r] = await db.query(`INSERT INTO saas_tickets (vendor_id, vendor_name, subject, description, priority, status) VALUES (?, ?, ?, ?, ?, 'open')`, [vendor_id, vendor_name, subject, description, priority || 'medium']);
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET/POST /api/plans ───────────────────────────────────────────────────────
app.get('/api/plans', async (req, res) => {
  try { const [r] = await getDb().query('SELECT * FROM saas_plans ORDER BY price ASC'); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/plans', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { name, price, billing_cycle, features_included } = req.body;
    const [r] = await getDb().query('INSERT INTO saas_plans (name, price, billing_cycle, features_included) VALUES (?, ?, ?, ?)', [name, price, billing_cycle || 'monthly', JSON.stringify(features_included || {})]);
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET/POST /api/announcements ───────────────────────────────────────────────
app.get('/api/announcements', async (req, res) => {
  try { const [r] = await getDb().query('SELECT * FROM saas_announcements ORDER BY created_at DESC LIMIT 10'); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/announcements', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { title, message } = req.body;
    const [r] = await getDb().query('INSERT INTO saas_announcements (title, message, created_by) VALUES (?, ?, ?)', [title, message, req.saasAdmin?.email || 'Super Admin']);
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/announcements/:id', requireSaasAdminMiddleware, async (req, res) => {
  try {
    await getDb().query('DELETE FROM saas_announcements WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ── POS dashboard banner ─────────────────────────────────────────────────────
// Managed here; every POS downloads it once each morning and keeps a local copy for offline use.
const BANNER_LIMITS = { title: 120, message: 300, ctaLabel: 40, url: 500, imageBytes: 700 * 1024 };
let bannerTableReady = false;
async function ensureBannerTable() {
  if (bannerTableReady) return;
  await getDb().query(`CREATE TABLE IF NOT EXISTS saas_pos_banners (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(120) NOT NULL,
    message VARCHAR(300) NULL,
    image_data MEDIUMTEXT NULL,
    image_url VARCHAR(500) NULL,
    cta_label VARCHAR(40) NULL,
    cta_url VARCHAR(500) NULL,
    theme VARCHAR(20) NOT NULL DEFAULT 'brand',
    target_vendor_id INT NULL,
    starts_on DATE NULL,
    ends_on DATE NULL,
    is_active TINYINT NOT NULL DEFAULT 1,
    priority INT NOT NULL DEFAULT 0,
    created_by VARCHAR(150) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_saas_pos_banners_active (is_active, target_vendor_id)
  )`);
  bannerTableReady = true;
}

function cleanBanner(body) {
  const str = (v, max) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
  const httpUrl = (v) => { const u = str(v, BANNER_LIMITS.url); return u && /^https?:\/\//i.test(u) ? u : null; };
  const date = (v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null);
  const image = body.image_data ? String(body.image_data) : null;
  if (image && (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(image) || image.length > BANNER_LIMITS.imageBytes * 1.37)) {
    const err = new Error('Image must be PNG, JPG, WEBP or GIF and under 700 KB.'); err.status = 400; throw err;
  }
  const title = str(body.title, BANNER_LIMITS.title);
  if (!title) { const err = new Error('Title is required.'); err.status = 400; throw err; }
  const startsOn = date(body.starts_on), endsOn = date(body.ends_on);
  if (startsOn && endsOn && endsOn < startsOn) { const err = new Error('End date is before start date.'); err.status = 400; throw err; }
  return {
    title, message: str(body.message, BANNER_LIMITS.message), image_data: image, image_url: httpUrl(body.image_url),
    cta_label: str(body.cta_label, BANNER_LIMITS.ctaLabel), cta_url: httpUrl(body.cta_url),
    theme: ['brand', 'info', 'offer', 'alert'].includes(body.theme) ? body.theme : 'brand',
    target_vendor_id: Number(body.target_vendor_id) > 0 ? Number(body.target_vendor_id) : null,
    starts_on: startsOn, ends_on: endsOn,
    is_active: body.is_active === false || body.is_active === 0 || body.is_active === '0' ? 0 : 1,
    priority: Number.isInteger(Number(body.priority)) ? Number(body.priority) : 0
  };
}

// Admin: list (images omitted from the list; fetched per banner when editing)
app.get('/api/pos-banners', requireSaasAdminMiddleware, async (req, res) => {
  try {
    await ensureBannerTable();
    const [rows] = await getDb().query(`SELECT id, title, message, image_url, (image_data IS NOT NULL) AS has_image, cta_label, cta_url, theme,
      target_vendor_id, starts_on, ends_on, is_active, priority, created_by, updated_at FROM saas_pos_banners ORDER BY updated_at DESC`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/pos-banners/:id', requireSaasAdminMiddleware, async (req, res) => {
  try {
    await ensureBannerTable();
    const [rows] = await getDb().query('SELECT * FROM saas_pos_banners WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Banner not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Admin: create (no id) or update (id)
app.post('/api/pos-banners', requireSaasAdminMiddleware, async (req, res) => {
  try {
    await ensureBannerTable();
    const b = cleanBanner(req.body || {});
    const keepImage = req.body && req.body.id && req.body.keep_image === true && !b.image_data;
    const cols = ['title', 'message', 'image_url', 'cta_label', 'cta_url', 'theme', 'target_vendor_id', 'starts_on', 'ends_on', 'is_active', 'priority'];
    if (!keepImage) cols.push('image_data');
    if (req.body && req.body.id) {
      await getDb().query(`UPDATE saas_pos_banners SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => b[c]), req.body.id]);
      return res.json({ success: true, id: Number(req.body.id) });
    }
    const [r] = await getDb().query(
      `INSERT INTO saas_pos_banners (${cols.join(', ')}, created_by) VALUES (${cols.map(() => '?').join(', ')}, ?)`,
      [...cols.map((c) => b[c]), req.saasAdmin?.email || 'Super Admin']
    );
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.delete('/api/pos-banners/:id', requireSaasAdminMiddleware, async (req, res) => {
  try {
    await ensureBannerTable();
    await getDb().query('DELETE FROM saas_pos_banners WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POS: the banner for this restaurant today. The POS must send its vendor id AND vendor code
// (both in its local config) so one restaurant can't read another's targeted banners.
app.get('/api/pos/banner', async (req, res) => {
  try {
    const vendorId = Number(req.query.vendor_id);
    const vendorCode = String(req.query.vendor_code || '').trim();
    if (!vendorId || !vendorCode) return res.status(400).json({ error: 'vendor_id and vendor_code are required' });
    const [v] = await getDb().query('SELECT id FROM vendors WHERE id = ? AND vendor_code = ? LIMIT 1', [vendorId, vendorCode]);
    if (!v.length) return res.status(403).json({ error: 'Unknown restaurant' });
    await ensureBannerTable();
    const [rows] = await getDb().query(`SELECT id, title, message, image_data, image_url, cta_label, cta_url, theme, ends_on, updated_at
      FROM saas_pos_banners
      WHERE is_active = 1 AND (target_vendor_id IS NULL OR target_vendor_id = ?)
        AND (starts_on IS NULL OR starts_on <= CURDATE()) AND (ends_on IS NULL OR ends_on >= CURDATE())
      ORDER BY (target_vendor_id IS NULL) ASC, priority DESC, updated_at DESC LIMIT 1`, [vendorId]);
    const b = rows[0] || null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ banner: b, version: b ? `${b.id}:${b.updated_at}` : 'none' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/audit-logs ───────────────────────────────────────────────────────
app.get('/api/audit-logs', requireSaasAdminMiddleware, async (req, res) => {
  try { const [r] = await getDb().query('SELECT * FROM saas_audit_logs ORDER BY created_at DESC LIMIT 100'); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET/POST/DELETE /api/team ─────────────────────────────────────────────────
app.get('/api/team', requireSaasAdminMiddleware, async (req, res) => {
  try { const [r] = await getDb().query('SELECT id, name, email, role, phone, status, created_at FROM saas_users ORDER BY created_at DESC'); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/team', requireSaasAdminMiddleware, async (req, res) => {
  try {
    const { name, email, password, role, phone, memberId, status } = req.body;
    const db = getDb();
    if (memberId && status) {
      await db.query('UPDATE saas_users SET status = ? WHERE id = ?', [status, memberId]);
      return res.json({ success: true });
    }
    if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password required' });
    const passwordHash = hashPassword(password);
    const [r] = await db.query('INSERT INTO saas_users (name, email, password_hash, role, phone, status) VALUES (?, ?, ?, ?, ?, ?)', [name, email, passwordHash, role || 'saas_manager', phone || null, 'active']);
    res.json({ success: true, id: r.insertId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/team/:id', requireSaasAdminMiddleware, async (req, res) => {
  try { await getDb().query('DELETE FROM saas_users WHERE id = ?', [req.params.id]); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// SERVE REACT SPA (must be last)
// ─────────────────────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'dist')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ HappyPie SaaS Admin running on port ${PORT}`);
  console.log(`   DB: ${process.env.CLOUD_DB_HOST || 'NOT SET'}`);
});
