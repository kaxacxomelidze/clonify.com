// Admin sign-in hardening: two-step codes (TOTP, RFC 6238), sign-out that really
// ends a token, and "sign out everywhere". State lives in the settings table under
// admin_* keys and is mirrored in memory so token checks stay synchronous.
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const KEYS = {
  secret: 'admin_totp_secret',
  pending: 'admin_totp_pending',
  last: 'admin_totp_last',
  epoch: 'admin_token_epoch',
  revoked: 'admin_revoked_tokens',
};

const state = {
  loaded: false,
  secret: '',
  pending: '',
  lastCounter: 0,
  epoch: '0',
  revoked: new Map(), // nonce → exp
};

let pool = null;

export async function loadAdminSecurity(p) {
  pool = p;
  const { rows } = await pool.query('SELECT key, value FROM settings WHERE key = ANY($1)', [Object.values(KEYS)]);
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  state.secret = v[KEYS.secret] || '';
  state.pending = v[KEYS.pending] || '';
  state.lastCounter = Number(v[KEYS.last] || 0) || 0;
  state.epoch = v[KEYS.epoch] || '0';
  state.revoked = new Map();
  try {
    const now = Date.now();
    for (const [n, exp] of Object.entries(JSON.parse(v[KEYS.revoked] || '{}'))) if (exp > now) state.revoked.set(n, exp);
  } catch { /* corrupt list: start empty */ }
  state.loaded = true;
}

async function save(key, value) {
  await pool.query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value ?? '')],
  );
}

export const adminSecurityReady = () => state.loaded;
export const adminTokenEpoch = () => state.epoch;
export const twoFactorEnabled = () => !!state.secret;
export const isRevokedNonce = (nonce) => state.revoked.has(String(nonce || ''));

export async function revokeNonce(nonce, exp) {
  if (!nonce) return;
  const now = Date.now();
  for (const [n, e] of state.revoked) if (e <= now) state.revoked.delete(n);
  state.revoked.set(String(nonce), Number(exp) || now + 24 * 3600 * 1000);
  await save(KEYS.revoked, JSON.stringify(Object.fromEntries(state.revoked)));
}

/** Ends every admin token at once (the signing key includes the epoch). */
export async function bumpEpoch() {
  state.epoch = randomBytes(8).toString('hex');
  state.revoked.clear();
  await save(KEYS.epoch, state.epoch);
  await save(KEYS.revoked, '{}');
}

// ── TOTP ──────────────────────────────────────────────────────────────────────
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function totpAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

/** Counter of the matching 30-second step (±1 step for clock drift), or 0. */
function matchCounter(secret, code, now = Date.now()) {
  const given = Buffer.from(String(code || '').replace(/\s+/g, ''));
  if (!/^\d{6}$/.test(given.toString()) || !secret) return 0;
  const cur = Math.floor(now / 30000);
  let hit = 0;
  for (const c of [cur - 1, cur, cur + 1]) {
    if (timingSafeEqual(Buffer.from(totpAt(secret, c)), given)) hit = c;
  }
  return hit;
}

/** Checks the sign-in code; each code works once. */
export async function verifyAdminCode(code) {
  const c = matchCounter(state.secret, code);
  if (!c || c <= state.lastCounter) return false;
  state.lastCounter = c;
  await save(KEYS.last, c);
  return true;
}

export async function startTwoFactorSetup() {
  state.pending = base32Encode(randomBytes(20));
  await save(KEYS.pending, state.pending);
  return {
    secret: state.pending,
    otpauth: `otpauth://totp/Clonyfy:admin?secret=${state.pending}&issuer=Clonyfy&algorithm=SHA1&digits=6&period=30`,
  };
}

export async function confirmTwoFactorSetup(code) {
  const c = matchCounter(state.pending, code);
  if (!c) return false;
  state.secret = state.pending;
  state.pending = '';
  state.lastCounter = c;
  await save(KEYS.secret, state.secret);
  await save(KEYS.pending, '');
  await save(KEYS.last, c);
  return true;
}

export async function disableTwoFactor(code) {
  if (!(await verifyAdminCode(code))) return false;
  state.secret = '';
  await save(KEYS.secret, '');
  return true;
}

/** Recent admin sign-ins and security changes from the audit log. */
export async function recentAdminActivity(limit = 25) {
  const { rows } = await pool.query(
    `SELECT action, details, ip, created_at FROM audit_log
      WHERE user_name = 'admin' AND action = ANY($2)
      ORDER BY created_at DESC LIMIT $1`,
    [limit, ['admin_login', 'admin_login_failed', 'admin_logout', 'admin_logout_all', 'admin_2fa_on', 'admin_2fa_off']],
  );
  return rows.map((r) => ({ action: r.action, details: r.details || '', ip: r.ip || '', at: r.created_at }));
}
