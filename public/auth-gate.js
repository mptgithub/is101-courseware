// ─────────────────────────────────────────────────────────────────────────────
// Introduction to Computing — sign-in gate (Firebase email/password)
// © Dr. Mark Taormino · All Rights Reserved
//
// Loaded as the FIRST script on every student page. It:
//   1. Covers the page until the student is signed in with Firebase.
//   2. Trades the Firebase sign-in for a server session (POST /api/auth/firebase)
//      and stores it under the same localStorage keys the pages already use
//      (is101_token / is101_nshe), so existing page code keeps working.
//   3. Answers the pages' old POST /api/login calls itself (fetch shim), so
//      their "re-login on 401" logic transparently uses the Firebase account.
//   4. Shows "Signed in as <email>" wherever a page prints the account id.
// No student ID and no email is stored on the server: records are keyed by
// an opaque id ("fb_" + Firebase uid). The email lives only in this browser.
// ─────────────────────────────────────────────────────────────────────────────
(function () {
  'use strict';

  // Hide the retired "type your Student ID" screens right away, before they can flash on screen.
  try {
    var early = document.createElement('style');
    early.textContent = '#loginGate,#login-overlay,#loginOverlay{display:none!important}';
    (document.head || document.documentElement).appendChild(early);
  } catch (e) {}

  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyBanJS6Th2akClRMi_EclTCV6CCxynufJ8",
    authDomain: "introtocomputingsignon.firebaseapp.com",
    projectId: "introtocomputingsignon",
    storageBucket: "introtocomputingsignon.firebasestorage.app",
    messagingSenderId: "710037040235",
    appId: "1:710037040235:web:a950e0a468d38265f7952e"
  };
  var SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';

  var K_TOKEN = 'is101_token', K_ID = 'is101_nshe', K_EMAIL = 'is101_email', K_UID = 'is101_fbuid';
  var ls = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  function clearKeys() { [K_TOKEN, K_ID, K_EMAIL, K_UID].forEach(ls.del); try { sessionStorage.removeItem('is101_session_token'); sessionStorage.removeItem('is101_nshe_id'); } catch (e) {} }

  // Did this page start out with a session already in storage? If not, the
  // page's own scripts ran signed-out, so we reload once after sign-in.
  var hadSessionAtLoad = !!(ls.get(K_TOKEN) && ls.get(K_ID) && ls.get(K_UID));

  // ── Styles + overlay (inserted as soon as <body> exists) ──────────────────
  var css = '' +
    '#ic-gate{position:fixed;inset:0;z-index:2147483000;background:#0d1b2e;display:flex;align-items:center;justify-content:center;font-family:"DM Sans",system-ui,-apple-system,"Segoe UI",Arial,sans-serif;padding:20px;overflow:auto}' +
    '#ic-gate.ic-hidden{display:none}' +
    '#ic-card{background:#fff;border-radius:16px;max-width:400px;width:100%;padding:34px 32px;box-shadow:0 24px 64px rgba(0,0,0,.4);color:#0d1b2e}' +
    '#ic-card h1{font-size:22px;margin:0 0 4px;font-weight:700;text-align:center}' +
    '#ic-card .ic-sub{font-size:13.5px;color:#4a5b73;text-align:center;margin:0 0 22px;line-height:1.5}' +
    '#ic-card label{display:block;font-size:13px;font-weight:600;margin:12px 0 5px}' +
    '#ic-card input{width:100%;box-sizing:border-box;padding:11px 13px;border:1.5px solid #c9d2de;border-radius:8px;font-size:15px;font-family:inherit}' +
    '#ic-card input:focus{outline:3px solid #e8b04b;outline-offset:1px;border-color:#c9943a}' +
    '#ic-card button.ic-main{width:100%;margin-top:18px;background:#0d1b2e;color:#fff;border:none;border-radius:8px;padding:12px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}' +
    '#ic-card button.ic-main:disabled{opacity:.6;cursor:default}' +
    '#ic-card button.ic-link{background:none;border:none;color:#1e4fa0;font-size:13px;cursor:pointer;padding:4px 0;text-decoration:underline;font-family:inherit}' +
    '#ic-card .ic-row{display:flex;justify-content:space-between;margin-top:14px;gap:10px;flex-wrap:wrap}' +
    '#ic-msg{min-height:20px;font-size:13px;margin-top:12px;line-height:1.45}' +
    '#ic-msg.ic-err{color:#b42318}#ic-msg.ic-ok{color:#1f7a47}' +
    '#ic-card .ic-note{font-size:11.5px;color:#5b6b80;margin-top:18px;text-align:center;line-height:1.5}' +
    '#ic-loading{color:#fff;font-size:15px}' +
    '#wp-nshe,#ep-nshe{display:none!important}' +
    '.ic-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}' +
    /* welcome note-pad (Dec 2026) */
    '#ic-gate{flex-wrap:wrap;align-items:flex-start;gap:32px 40px}' +
    '#ic-gate>#ic-card,#ic-gate>.ic-pad{margin-top:auto;margin-bottom:auto}' +
    '.ic-pad{position:relative;width:min(640px,100%);box-sizing:border-box;margin:0;padding:50px 30px 26px 66px;background-color:#FFF8C9;background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 25px,#C9DDEE 25px,#C9DDEE 26px);background-position:0 40px;border-radius:6px;box-shadow:0 20px 44px rgba(0,0,0,.4);transform:rotate(-1.2deg);color:#24303D;font:400 17px/26px "Kalam","Segoe Print","Bradley Hand",cursive;text-align:left}' +
    '.ic-pad::before{content:"";position:absolute;top:30px;bottom:0;left:50px;width:2px;background:#E39A9A}' +
    '.ic-pad::after{content:"";position:absolute;top:0;left:0;right:0;height:30px;border-radius:6px 6px 0 0;background:radial-gradient(circle at 14px 15px,#0d1b2e 0,#0d1b2e 5px,transparent 6px) 0 0/28px 30px repeat-x,#34506A}' +
    '.ic-pad h2{margin:0 0 8px;font:400 32px/36px "Covered By Your Grace","Kalam","Segoe Print",cursive;color:#1E3A5F}' +
    '.ic-pad p{margin:0 0 8px}' +
    '.ic-pad .ic-pad-sign{margin:14px 0 0}' +
    '.ic-pad .ic-pad-sign span{display:inline-block;margin-top:2px;font:400 34px/38px "Covered By Your Grace","Kalam","Segoe Print",cursive;color:#1E3A5F}' +
    /* sign-in title (Dec 2026) */
    '.ic-brand{flex-basis:100%;margin:8px 0 0;text-align:center;color:#FFFFFF}' +
    '.ic-brand-t{display:block;font:400 44px/1.1 "DM Serif Display",Georgia,serif;letter-spacing:.005em}' +
    '.ic-brand-t em{font-style:italic;color:#F5D98A}' +
    '.ic-brand-s{display:block;margin-top:8px;font:600 15px/1.4 "DM Sans",system-ui,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:#C9D6E3}' +
    '@media (max-width:980px){.ic-brand{order:-2}.ic-brand-t{font-size:34px}.ic-brand-s{font-size:13px;letter-spacing:.12em}}' +
    /* sign-in fit-to-screen (Dec 2026): title sits over the card; note scales with screen height */
    '#ic-gate{padding:14px 20px;gap:16px 36px}' +
    '.ic-left{display:flex;flex-direction:column;align-items:center;gap:18px;width:min(520px,100%);margin-top:auto;margin-bottom:auto}' +
    '.ic-left .ic-brand{flex-basis:auto;margin:0}' +
    '.ic-left .ic-brand-t{font-size:clamp(30px,4.6vh,40px);white-space:nowrap}' +
    '@media (max-width:560px){.ic-left .ic-brand-t{white-space:normal}}' +
    '.ic-left .ic-brand-s{font-size:13px;letter-spacing:.14em;margin-top:6px}' +
    '.ic-left #ic-card{margin:0}' +
    '.ic-pad{width:min(700px,100%);padding:40px 26px 14px 60px;font-size:clamp(14px,1.9vh,17px);line-height:1.5;background-image:repeating-linear-gradient(to bottom,transparent 0,transparent calc(1.5em - 1px),#C9DDEE calc(1.5em - 1px),#C9DDEE 1.5em);background-position:0 37px}' +
    '.ic-pad::before{left:46px}' +
    '.ic-pad h2{font-size:clamp(23px,3.3vh,31px);line-height:1.15;margin:0 0 4px}' +
    '.ic-pad p{margin:0 0 .35em}' +
    '.ic-pad .ic-pad-sign{margin:.5em 0 0;line-height:1.3}' +
    '.ic-pad .ic-pad-sign span{font-size:clamp(26px,3.6vh,34px);line-height:1.05;margin-top:0}' +
    '@media (max-width:980px){.ic-left{order:-1}}' +
    /* professor photo on sign-in (Dec 2026) */
    '.ic-prof{flex:none;align-self:center;margin-top:auto;margin-bottom:auto;padding:0 6px;background:radial-gradient(ellipse 60% 48% at 50% 42%,rgba(140,170,205,.30),rgba(140,170,205,0) 72%)}' +
    '.ic-prof img{display:block;height:clamp(380px,64vh,600px);width:auto;filter:drop-shadow(0 10px 18px rgba(0,0,0,.45))}' +
    '@media (max-width:1499px){.ic-prof img{height:clamp(320px,52vh,480px)}.ic-pad{width:min(580px,100%)}.ic-left{width:min(440px,100%)}.ic-left .ic-brand-t{font-size:clamp(28px,4vh,34px)}#ic-gate{gap:16px 24px}}' +
    '@media (max-width:1180px){.ic-prof{display:none}}' +
    '@media (max-width:980px){#ic-gate>#ic-card{order:-1}.ic-pad{transform:none;padding:46px 20px 22px 44px}.ic-pad::before{left:32px}}';

  var IC_NOTE = "<aside class=\"ic-pad\" aria-labelledby=\"ic-pad-title\"><h2 id=\"ic-pad-title\">A Quick Hello Before You Dive In</h2><p>Hello there, and welcome! I’m really glad you’re here. Before you sign on, I’d love to tell you a little about this learning platform you’re stepping into and why I built it for you.</p><p>I’ve been teaching for decades, and for a long time I was stuck using big, one-size-fits-all software that sometimes felt like I had to use a shoehorn to make it fit. You deserve better than that. I wanted to build something that sees you as an individual, keeps the content fresh, and is actually fun to use. Only a few years ago, it would have taken a whole team of programmers and experts. Then AI platforms came along, and as did integrated cloud tools for hosting, security, storage, and more, and suddenly it was all possible. I tweak and improve it every semester as new things come up.</p><p>I’ve shared this platform at conferences and universities across the country, and over the past year thousands of students have learned with it, including students at some very prestigious schools. Some say our students are in good company with those schools, but I say those schools are in good company with our students.</p><p>Here’s what I’m hoping for: that you leave with stronger Digital Literacy and AI Literacy, and that those skills help you thrive in college. No pressure to always be perfect. Stay curious, take your time, ask lots of questions, and celebrate the small wins. You’ve got this, and I’m walking this path alongside each of you.</p><p class=\"ic-pad-sign\">See you inside,<br><span>Professor Mark Taormino</span></p></aside>"; // welcome note-pad (Dec 2026)
  var mode = 'signin'; // signin | signup | reset
  function cardHtml() {
    var title = mode === 'signup' ? 'Create your account' : mode === 'reset' ? 'Reset your password' : 'Sign in';
    var sub = mode === 'signup' ? 'Use any email address and choose a password (at least 6 characters).'
            : mode === 'reset' ? 'Enter your email and we’ll send you a link to choose a new password.'
            : 'Welcome to Introduction to Computing. Sign in with your email and password.';
    var h = '<h1 id="ic-title">' + title + '</h1><p class="ic-sub">' + sub + '</p>' +
      '<form id="ic-form" novalidate>' +
      '<label for="ic-email">Email</label><input id="ic-email" type="email" autocomplete="email" required>';
    if (mode !== 'reset') {
      h += '<label for="ic-pass">Password</label><input id="ic-pass" type="password" autocomplete="' + (mode === 'signup' ? 'new-password' : 'current-password') + '" required>';
    }
    if (mode === 'signup') {
      h += '<label for="ic-pass2">Confirm password</label><input id="ic-pass2" type="password" autocomplete="new-password" required>';
    }
    h += '<button type="submit" class="ic-main" id="ic-submit">' + (mode === 'signup' ? 'Create account' : mode === 'reset' ? 'Send reset link' : 'Sign in') + '</button></form>' +
      '<div id="ic-msg" role="alert" aria-live="assertive"></div><div class="ic-row">';
    if (mode === 'signin') h += '<button class="ic-link" data-mode="signup">Create an account</button><button class="ic-link" data-mode="reset">Forgot password?</button>';
    else h += '<button class="ic-link" data-mode="signin">Back to sign in</button>';
    h += '</div><p class="ic-note">🔒 Your email is used only to sign in. The course stores your progress under an anonymous account number, not your name or email.</p>';
    return h;
  }

  var gate, card;
  function ensureGate() {
    if (gate || !document.body) return !!gate;
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    try { var fl = document.createElement('link'); fl.rel = 'stylesheet'; fl.href = 'https://fonts.googleapis.com/css2?family=Kalam&family=Covered+By+Your+Grace&family=DM+Serif+Display:ital@0;1&family=DM+Sans:wght@400;600;700&display=swap'; document.head.appendChild(fl); } catch (e) {} // handwriting fonts for the welcome note (Dec 2026)
    gate = document.createElement('div'); gate.id = 'ic-gate';
    gate.setAttribute('role', 'dialog'); gate.setAttribute('aria-modal', 'true'); gate.setAttribute('aria-labelledby', 'ic-title');
    gate.innerHTML = '<div id="ic-loading">Loading…</div>';
    document.body.appendChild(gate);
    return true;
  }
  function onBody(fn) { if (document.body) fn(); else document.addEventListener('DOMContentLoaded', fn); }

  function showForm(newMode, msg, isErr) {
    if (newMode) mode = newMode;
    onBody(function () {
      ensureGate(); gate.classList.remove('ic-hidden');
      gate.innerHTML = (mode !== 'reset' ? '<div class="ic-prof"><img src="/signin-professor.webp" alt="Professor Mark Taormino" width="344" height="642"></div>' : '') + '<div class="ic-left"><p class="ic-brand"><span class="ic-brand-t">Introduction to <em>Computing</em></span><span class="ic-brand-s">A journey to Digital and AI Literacy</span></p><div id="ic-card"></div></div>' + (mode !== 'reset' ? IC_NOTE : ''); card = document.getElementById('ic-card');
      card.innerHTML = cardHtml();
      if (msg) setMsg(msg, isErr);
      card.querySelectorAll('[data-mode]').forEach(function (b) { b.addEventListener('click', function () { showForm(b.getAttribute('data-mode')); }); });
      document.getElementById('ic-form').addEventListener('submit', function (e) { e.preventDefault(); submit(); });
      var em = document.getElementById('ic-email'); if (em) em.focus();
    });
  }
  function hideGate() { onBody(function () { ensureGate(); gate.classList.add('ic-hidden'); }); }
  function setMsg(t, isErr) { var m = document.getElementById('ic-msg'); if (!m) return; m.textContent = t || ''; m.className = t ? (isErr ? 'ic-err' : 'ic-ok') : ''; }

  function friendly(err) {
    var c = (err && err.code) || '';
    if (c.indexOf('invalid-email') >= 0) return 'That doesn’t look like a valid email address.';
    if (c.indexOf('email-already-in-use') >= 0) return 'An account already exists for that email. Try signing in instead.';
    if (c.indexOf('weak-password') >= 0) return 'Please choose a password with at least 6 characters.';
    if (c.indexOf('invalid-credential') >= 0 || c.indexOf('wrong-password') >= 0 || c.indexOf('user-not-found') >= 0 || c.indexOf('invalid-login') >= 0) return 'Email or password is incorrect.';
    if (c.indexOf('too-many-requests') >= 0) return 'Too many attempts. Please wait a few minutes and try again.';
    if (c.indexOf('network') >= 0) return 'Network problem. Check your connection and try again.';
    return (err && err.message) ? err.message.replace(/^Firebase:\s*/, '') : 'Something went wrong. Please try again.';
  }

  var auth = null;
  var authReadyResolve, authReady = new Promise(function (r) { authReadyResolve = r; });
  function submit() {
    if (!auth) return;
    var email = (document.getElementById('ic-email').value || '').trim();
    var p1 = document.getElementById('ic-pass') ? document.getElementById('ic-pass').value : '';
    var p2 = document.getElementById('ic-pass2') ? document.getElementById('ic-pass2').value : '';
    var btn = document.getElementById('ic-submit');
    if (!email) return setMsg('Please enter your email.', true);
    if (mode !== 'reset' && !p1) return setMsg('Please enter your password.', true);
    if (mode === 'signup' && p1 !== p2) return setMsg('The two passwords don’t match.', true);
    btn.disabled = true; setMsg('');
    var p;
    if (mode === 'signup') p = auth.createUserWithEmailAndPassword(email, p1);
    else if (mode === 'reset') p = auth.sendPasswordResetEmail(email).then(function () { showForm('signin', 'If an account exists for ' + email + ', a reset link is on its way. Check your inbox (and spam folder).', false); });
    else p = auth.signInWithEmailAndPassword(email, p1);
    p.catch(function (e) { setMsg(friendly(e), true); }).then(function () { var b = document.getElementById('ic-submit'); if (b) b.disabled = false; });
  }

  // ── Access code step (new accounts) ───────────────────────────────────────
  function showCodeForm(sessionToken, msg) {
    onBody(function () {
      ensureGate(); gate.classList.remove('ic-hidden');
      gate.innerHTML = '<div id="ic-card"></div>'; card = document.getElementById('ic-card');
      var email = (auth && auth.currentUser && auth.currentUser.email) || '';
      card.innerHTML = '<h1 id="ic-title">Enter your access code</h1>' +
        '<p class="ic-sub">One last step. Enter the access code you were given to unlock the course. You only do this once.</p>' +
        '<form id="ic-form" novalidate><label for="ic-code">Access code</label>' +
        '<input id="ic-code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX" maxlength="20" required>' +
        '<button type="submit" class="ic-main" id="ic-submit">Unlock course</button></form>' +
        '<div id="ic-msg" role="alert" aria-live="assertive"></div>' +
        '<div class="ic-row"><span style="font-size:12.5px;color:#4a5b73">Signed in as ' + email.replace(/[<>&"]/g, '') + '</span><button class="ic-link" id="ic-out">Sign out</button></div>';
      if (msg) setMsg(msg, true);
      document.getElementById('ic-out').addEventListener('click', function () { signOut(); });
      document.getElementById('ic-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var code = (document.getElementById('ic-code').value || '').trim();
        if (!code) return setMsg('Please enter your access code.', true);
        var btn = document.getElementById('ic-submit'); btn.disabled = true; setMsg('');
        realFetch('/api/auth/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-session-token': sessionToken }, body: JSON.stringify({ code: code }) })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'That code didn’t work.'); return d; }); })
          .then(function () { return serverSession(true); })
          .then(function (d) { if (d.activated === false) throw new Error('That code didn’t work.'); location.reload(); })
          .catch(function (err) { setMsg(err.message, true); var b = document.getElementById('ic-submit'); if (b) b.disabled = false; });
      });
      document.getElementById('ic-code').focus();
    });
  }

  // ── Server session ────────────────────────────────────────────────────────
  var realFetch = window.fetch.bind(window);
  var sessionPromise = null;
  function serverSession(force) {
    if (sessionPromise && !force) return sessionPromise;
    sessionPromise = authReady.then(function () {
      if (!auth || !auth.currentUser) throw new Error('Not signed in');
      return auth.currentUser.getIdToken(!!force);
    }).then(function (idToken) {
      return realFetch('/api/auth/firebase', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: idToken }) });
    }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Sign-in failed'); return d; }); })
      .then(function (d) {
        if (d.activated === false) return d;
        ls.set(K_TOKEN, d.token); ls.set(K_ID, d.studentId); ls.set(K_UID, auth.currentUser.uid); ls.set(K_EMAIL, auth.currentUser.email || '');
        try { sessionStorage.setItem('is101_session_token', d.token); sessionStorage.setItem('is101_nshe_id', d.studentId); } catch (e) {}
        return d;
      });
    sessionPromise.catch(function () { sessionPromise = null; });
    return sessionPromise;
  }

  // ── fetch shim: old /api/login and /api/logout calls ──────────────────────
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method === 'POST' && path === '/api/login') {
      return serverSession(true).then(function (d) {
        if (d.activated === false) { showCodeForm(d.token); return new Response(JSON.stringify({ error: 'Enter your access code to unlock the course.' }), { status: 401, headers: { 'Content-Type': 'application/json' } }); }
        return new Response(JSON.stringify({ success: true, token: d.token, nsheId: d.studentId }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }, function () {
        showForm('signin');
        return new Response(JSON.stringify({ error: 'Please sign in with your email and password.' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      });
    }
    if (method === 'POST' && path === '/api/logout') {
      return realFetch(input, init).then(function (r) { signOut(); return r; }, function (e) { signOut(); throw e; });
    }
    return realFetch(input, init);
  };

  function signOut() {
    clearKeys(); sessionPromise = null;
    if (auth) auth.signOut().catch(function () {});
  }
  window.IntroAuth = { signOut: signOut, email: function () { return ls.get(K_EMAIL); } };

  // ── Show the email instead of the opaque account id ──────────────────────
  function relabel(root) {
    var email = ls.get(K_EMAIL); if (!email) return;
    var w = document.createTreeWalker(root || document.body, NodeFilter.SHOW_TEXT), n;
    while ((n = w.nextNode())) {
      if (/(Student ID:?|NSHE:?)\s*fb_[A-Za-z0-9]+/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace(/(Student ID:?|NSHE:?)\s*fb_[A-Za-z0-9]+/g, 'Signed in as ' + email);
    }
    ['wp-nshe', 'ep-nshe'].forEach(function (id) { var el = document.getElementById(id); if (el && !el.value) el.value = ls.get(K_ID) || ''; });
  }
  onBody(function () {
    relabel(document.body);
    new MutationObserver(function (ms) { ms.forEach(function (m) { if (m.type === 'characterData') relabel(m.target.parentNode || document.body); else m.addedNodes.forEach(function (x) { if (x.nodeType === 1) relabel(x); else if (x.nodeType === 3 && x.parentNode) relabel(x.parentNode); }); }); })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
  });

  // ── Boot Firebase ─────────────────────────────────────────────────────────
  onBody(function () { ensureGate(); if (hadSessionAtLoad) gate.classList.add('ic-hidden'); });
  function load(src) { return new Promise(function (res, rej) { var s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = function () { rej(new Error('Could not load ' + src)); }; document.head.appendChild(s); }); }
  load(SDK + 'firebase-app-compat.js').then(function () { return load(SDK + 'firebase-auth-compat.js'); }).then(function () {
    firebase.initializeApp(FIREBASE_CONFIG);
    auth = firebase.auth();
    auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(function () {});
    auth.onAuthStateChanged(function (user) {
      authReadyResolve(user);
      if (!user) { clearKeys(); sessionPromise = null; showForm('signin'); return; }
      if (hadSessionAtLoad && ls.get(K_UID) === user.uid) {
        hideGate(); ls.set(K_EMAIL, user.email || ''); onBody(function () { relabel(document.body); });
        // Quietly confirm the account is still unlocked (and refresh the session).
        serverSession(true).then(function (d) { if (d.activated === false) { clearKeys(); showCodeForm(d.token); } }, function () {});
        return;
      }
      onBody(function () { ensureGate(); gate.classList.remove('ic-hidden'); gate.innerHTML = '<div id="ic-loading">Signing you in…</div>'; });
      serverSession(true).then(function (d) { if (d.activated === false) showCodeForm(d.token); else location.reload(); }, function (e) { auth.signOut(); showForm('signin', e.message || 'Sign-in failed. Please try again.', true); });
    });
  }).catch(function (e) {
    authReadyResolve(null);
    showForm('signin', 'The sign-in service could not be reached. Check your connection and reload the page.', true);
  });
})();
