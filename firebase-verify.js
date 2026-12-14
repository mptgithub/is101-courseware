// ─────────────────────────────────────────────────────────────────────────────
// Firebase ID-token verification — no extra npm packages (Node 18+ crypto/fetch)
// © Dr. Mark Taormino · All Rights Reserved
//
// Verifies a Firebase Authentication ID token the way the Admin SDK does:
//   • RS256 signature against Google's published securetoken certificates
//   • aud === project id, iss === https://securetoken.google.com/<project id>
//   • exp in the future, iat / auth_time in the past, sub (uid) present
// No service-account key is needed for this.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';
const crypto = require('crypto');

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache = { keys: null, expires: 0 };

async function getCerts() {
  if (certCache.keys && Date.now() < certCache.expires) return certCache.keys;
  const r = await fetch(CERTS_URL);
  if (!r.ok) throw new Error('Could not fetch Firebase signing certificates (' + r.status + ')');
  const keys = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certCache = { keys, expires: Date.now() + (m ? parseInt(m[1], 10) * 1000 : 3600 * 1000) };
  return keys;
}

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function verifyFirebaseIdToken(idToken, projectId) {
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is not configured');
  if (typeof idToken !== 'string') throw new Error('Missing token');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');

  let keys = await getCerts();
  if (!keys[header.kid]) { certCache.expires = 0; keys = await getCerts(); }
  const pem = keys[header.kid];
  if (!pem) throw new Error('Unknown signing key');

  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(parts[0] + '.' + parts[1]),
    new crypto.X509Certificate(pem).publicKey,
    Buffer.from(parts[2], 'base64url')
  );
  if (!ok) throw new Error('Bad token signature');

  const now = Math.floor(Date.now() / 1000);
  const skew = 300;
  if (payload.aud !== projectId) throw new Error('Token is for a different project');
  if (payload.iss !== 'https://securetoken.google.com/' + projectId) throw new Error('Bad token issuer');
  if (!payload.exp || payload.exp < now - skew) throw new Error('Token expired');
  if (!payload.iat || payload.iat > now + skew) throw new Error('Token issued in the future');
  if (payload.auth_time && payload.auth_time > now + skew) throw new Error('Bad auth time');
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) throw new Error('Token has no user id');

  return { uid: payload.sub, email: payload.email || null, emailVerified: !!payload.email_verified };
}

module.exports = { verifyFirebaseIdToken };
