// ─────────────────────────────────────────────────────────────────────────────
// Access codes — one-time codes that unlock the course for a new account
// © Dr. Mark Taormino · All Rights Reserved
//
// A code looks like  K7QM-4RTP-9XWC : 6 random characters + 6 check characters.
// The check characters are an HMAC of the random part made with the secret in
// the ACCESS_CODE_SECRET environment variable, so the server can tell a real
// code from a made-up one without storing a list of codes anywhere.
// Each code can be redeemed once; redemptions are recorded in the database
// against the anonymous account id ("fb_" + Firebase uid) — no names or emails.
// If ACCESS_CODE_SECRET is not set, codes are not required (feature off).
// ─────────────────────────────────────────────────────────────────────────────
'use strict';
const crypto = require('crypto');
const { db } = require('./database');

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L
const SECRET = process.env.ACCESS_CODE_SECRET || '';
const ENABLED = SECRET.length >= 16;
if (!ENABLED) console.warn('[access-codes] ACCESS_CODE_SECRET not set — access codes are NOT required.');

db.exec(`
CREATE TABLE IF NOT EXISTS code_redemptions (
  code        TEXT PRIMARY KEY,
  student_id  TEXT NOT NULL UNIQUE,
  redeemed_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`);
const q = {
  byStudent: db.prepare('SELECT code FROM code_redemptions WHERE student_id = ?'),
  byCode: db.prepare('SELECT student_id FROM code_redemptions WHERE code = ?'),
  insert: db.prepare('INSERT INTO code_redemptions (code, student_id) VALUES (?, ?)'),
  all: db.prepare('SELECT code, student_id, redeemed_at FROM code_redemptions ORDER BY redeemed_at DESC')
};

function checkPart(randPart) {
  const mac = crypto.createHmac('sha256', SECRET).update('v1:' + randPart).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += ALPHABET[mac[i] % ALPHABET.length];
  return out;
}

// Accepts any spacing/dashes/case; returns the 12-char canonical form or null.
function normalize(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 12) return null;
  for (const ch of s) if (ALPHABET.indexOf(ch) < 0) return null;
  return s;
}

function isValid(code) {
  if (!ENABLED) return false;
  const c = normalize(code);
  if (!c) return false;
  const a = Buffer.from(checkPart(c.slice(0, 6))), b = Buffer.from(c.slice(6));
  return crypto.timingSafeEqual(a, b);
}

function isActivated(studentId) {
  if (!ENABLED) return true;
  if (!String(studentId).startsWith('fb_')) return true; // legacy ids are not gated here
  return !!q.byStudent.get(studentId);
}

// Returns { ok:true } or { ok:false, error }
function redeem(code, studentId) {
  if (!ENABLED) return { ok: true };
  if (q.byStudent.get(studentId)) return { ok: true };
  const c = normalize(code);
  if (!c || !isValid(c)) return { ok: false, error: 'That code isn’t valid. Check it and try again.' };
  const used = q.byCode.get(c);
  if (used) return { ok: false, error: 'That code has already been used. Each code works for one account only.' };
  try { q.insert.run(c, studentId); } catch (e) { return { ok: false, error: 'That code has already been used.' }; }
  return { ok: true };
}

function format(c) { return c.startsWith('ADMIN:') ? 'ADMIN' : c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8); }

// Site owner / admin accounts: emails in the ADMIN_EMAILS env var (comma-separated)
// are unlocked automatically on sign-in, without using a code. The email is only
// compared against the verified Firebase token; it is not stored.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
function isAdminEmail(email) { return !!email && ADMIN_EMAILS.includes(String(email).trim().toLowerCase()); }
function grantAdmin(studentId) {
  if (q.byStudent.get(studentId)) return;
  try { q.insert.run('ADMIN:' + studentId, studentId); } catch (e) {}
}
function redemptions() { return q.all.all().map(r => ({ code: format(r.code), studentId: r.student_id, redeemedAt: r.redeemed_at })); }

module.exports = { ENABLED, isAdminEmail, grantAdmin, isValid, isActivated, redeem, redemptions, normalize, format, checkPart, ALPHABET };
