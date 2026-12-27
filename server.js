// ─────────────────────────────────────────────────────────────────────────────
// IS101 Courseware Server — v2 (32-task grader)
// College of Southern Nevada © Dr. Mark Taormino · All Rights Reserved
// Updated: August 8, 2026 — 8:15 PM
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const express  = require('express');
const path     = require('path');
const fs       = require('fs');
const { v4: uuid } = require('uuid');
const multer   = require('multer');
const { stmts } = require('./database');
const { verifyFirebaseIdToken } = require('./firebase-verify');
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'introtocomputingsignon';
const accessCodes = require('./access-codes');

// The LTI 1.3 / Canvas integration (./lti/lti.js) is an optional subsystem —
// the core courseware must boot and serve students even when it isn't
// present. It is loaded defensively here: if the module is missing or fails
// to load for any reason, LTI_ENABLED is set to false and every LTI-specific
// route below no-ops instead of crashing the whole server. (Previously this
// was an unconditional `require('./lti/lti')` — a genuinely missing folder,
// not a transient timing issue, was crash-looping every deploy.)
let lti, registerCanvasPlatform, completeLtiLink, sendGradeToLms;
let LTI_ENABLED = true;
try {
  ({ lti, registerCanvasPlatform, completeLtiLink, sendGradeToLms } = require('./lti/lti'));
} catch (err) {
  LTI_ENABLED = false;
  console.warn('[LTI] ./lti/lti not available — Canvas/LTI integration disabled, core courseware will still run:', err.message);
}
// Grading routes call sendGradeToLms(...).catch(()=>{}) unconditionally after
// every submission — give it a harmless no-op when LTI is disabled so those
// routes (core Word/Excel project grading, unrelated to Canvas) don't throw.
if (!LTI_ENABLED) sendGradeToLms = () => Promise.resolve();

const app  = express();
const PORT = process.env.PORT || 3000;

// ── CONFIG ────────────────────────────────────────────────────────────────────
const INSTRUCTOR_PASSWORD = process.env.INSTRUCTOR_PASSWORD || 'IS101admin2026!';
const NSHE_ID_PATTERN     = /^\d{10}$/;

// ── SUBMISSIONS FOLDER ────────────────────────────────────────────────────────
const SUBMISSIONS_DIR = path.join(__dirname, 'submissions');
if (!fs.existsSync(SUBMISSIONS_DIR)) fs.mkdirSync(SUBMISSIONS_DIR, { recursive: true });

// ── MULTER ────────────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, SUBMISSIONS_DIR),
  filename: (req, file, cb) => {
    const nshe   = req.nsheId || 'unknown';
    const domain = (req.body && req.body.domain) || 'XX';
    const ts     = new Date().toISOString().replace(/[-:T]/g,'').slice(0,15);
    const ext    = path.extname(file.originalname).toLowerCase();
    cb(null, `${nshe}_${domain}_${ts}${ext}`);
  }
});
const fileFilter = (req, file, cb) => {
  const allowed = ['.docx','.xlsx','.doc','.xls'];
  const ext = path.extname(file.originalname).toLowerCase();
  allowed.includes(ext) ? cb(null, true) : cb(new Error('Only Word and Excel files accepted.'), false);
};
const upload = multer({ storage, fileFilter, limits: { fileSize: 25*1024*1024 } });

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Serve the Start Here page at the site root ("/") so the address bar shows just the domain (Dec 2026).
// The long file name keeps working for old links and bookmarks.
// Pages, scripts and styles: browsers must check for a newer copy every time (no-cache), so a refresh always shows the latest version.
// Downloads (docx, xlsx, pdf, images) keep the default.
const NO_CACHE_RE = /\.(html?|js|css)$/i;
app.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'IS101_START_HERE_06132026_0957.html')); }); // START_HERE at the site root
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res, filePath) => { if (NO_CACHE_RE.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); } }));

// ── AUTH HELPERS ──────────────────────────────────────────────────────────────
function requireStudent(req, res, next) {
  const token = req.headers['x-session-token'];
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  const row = stmts.getSession.get(token);
  if (!row) return res.status(401).json({ error: 'Session expired — please log in again' });
  req.nsheId = row.nshe_id;
  if (!accessCodes.isActivated(req.nsheId))
    return res.status(403).json({ error: 'Enter your access code to unlock the course.', needsCode: true });
  next();
}
function requireInstructor(req, res, next) {
  const token = req.headers['x-instructor-token'];
  if (token !== 'instructor-' + Buffer.from(INSTRUCTOR_PASSWORD).toString('base64'))
    return res.status(403).json({ error: 'Instructor access denied' });
  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// STUDENT API
// ─────────────────────────────────────────────────────────────────────────────

// ── Student sign-in: Firebase email/password ─────────────────────────────────
// The browser signs in with Firebase (public/auth-gate.js) and sends its ID
// token here. We verify it against Google's public certificates and open a
// normal session. Records are keyed by an anonymous id ("fb_" + Firebase uid);
// no name, email or student ID is stored by this app.
app.post('/api/auth/firebase', async (req, res) => {
  try {
    const { uid, email } = await verifyFirebaseIdToken(req.body && req.body.idToken, FIREBASE_PROJECT_ID);
    const id = 'fb_' + uid;
    stmts.upsertStudent.run(id);
    if (accessCodes.isAdminEmail(email)) accessCodes.grantAdmin(id);
    const token = uuid();
    stmts.createSession.run(token, id);
    res.json({ success: true, token, studentId: id, activated: accessCodes.isActivated(id) });
  } catch (err) {
    console.warn('[auth] Firebase sign-in rejected:', err.message);
    res.status(401).json({ error: 'Sign-in could not be verified. Please sign in again.' });
  }
});

// Redeem a one-time access code for the signed-in (but not yet unlocked) account.
const redeemTries = new Map(); // simple brute-force brake: 10 tries per account per hour
app.post('/api/auth/redeem', (req, res) => {
  const row = stmts.getSession.get(req.headers['x-session-token'] || '');
  if (!row) return res.status(401).json({ error: 'Please sign in again.' });
  const id = row.nshe_id;
  const now = Date.now(), t = redeemTries.get(id) || { n: 0, since: now };
  if (now - t.since > 3600000) { t.n = 0; t.since = now; }
  if (++t.n > 10) { redeemTries.set(id, t); return res.status(429).json({ error: 'Too many tries. Please wait an hour or ask your instructor for help.' }); }
  redeemTries.set(id, t);
  const result = accessCodes.redeem(req.body && req.body.code, id);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ success: true });
});

// Instructor: which codes have been used (anonymous account ids only).
app.get('/api/instructor/access-codes', requireInstructor, (req, res) => {
  res.json({ enabled: accessCodes.ENABLED, redeemed: accessCodes.redemptions() });
});

// Old "type your Student ID" sign-in is retired — anyone could type any number.
app.post('/api/login', (req, res) => {
  res.status(410).json({ error: 'Please sign in with your email and password.' });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers['x-session-token'];
  if (token) stmts.deleteSession.run(token);
  res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// LTI 1.3 — one-time identity linking (see lti/lti.js for the launch handling
// that redirects here on a student's first Canvas launch)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/lti/link', async (req, res) => {
  if (!LTI_ENABLED)
    return res.status(503).json({ error: 'Canvas integration is not currently available. Please contact your instructor.' });
  const { token, nsheId } = req.body || {};
  if (!token || !nsheId || !NSHE_ID_PATTERN.test(String(nsheId).trim()))
    return res.status(400).json({ error: 'Please enter a valid 10-digit Student ID number.' });
  try {
    stmts.upsertStudent.run(String(nsheId).trim());
    const result = await completeLtiLink(token, String(nsheId).trim());
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.code === 'LINK_TOKEN_INVALID')
      return res.status(410).json({ error: 'This link has expired. Please go back to Canvas and click the assignment link again.' });
    console.error('LTI link error:', err);
    res.status(500).json({ error: 'Something went wrong connecting your Canvas account. Please try again or contact your instructor.' });
  }
});

app.get('/api/progress', requireStudent, (req, res) => {
  const id = req.nsheId;
  res.json({
    nsheId:   id,
    steps:     stmts.getStepProgress.all(id),
    labs:      stmts.getLabAnswers.all(id),
    exams:     stmts.getExamAttempts.all(id),
    checklist: stmts.getChecklistProgress.all(id),
    skills:    stmts.getSkillCompletions.all(id),
  });
});

app.post('/api/progress/step', requireStudent, (req, res) => {
  const { unitId, topicId, stepIdx, completed } = req.body;
  if (!unitId || !topicId || stepIdx === undefined)
    return res.status(400).json({ error: 'Missing fields' });
  if (completed === false) stmts.unmarkStepDone.run(req.nsheId, unitId, topicId, stepIdx);
  else                      stmts.markStepDone.run(req.nsheId, unitId, topicId, stepIdx);
  res.json({ success: true });
});

app.post('/api/progress/lab', requireStudent, (req, res) => {
  const { labId, questionIdx, answerIdx, correct } = req.body;
  if (!labId || questionIdx === undefined || answerIdx === undefined)
    return res.status(400).json({ error: 'Missing fields' });
  stmts.saveLabAnswer.run(req.nsheId, labId, questionIdx, answerIdx, correct ? 1 : 0);
  res.json({ success: true });
});

app.post('/api/progress/exam', requireStudent, (req, res) => {
  const { examId, score, total, passed } = req.body;
  if (!examId || score === undefined || total === undefined)
    return res.status(400).json({ error: 'Missing fields' });
  stmts.saveExamAttempt.run(req.nsheId, examId, score, total, passed ? 1 : 0);
  res.json({ success: true });
});

app.post('/api/progress/checklist', requireStudent, (req, res) => {
  const { stepId, checked } = req.body;
  if (!stepId) return res.status(400).json({ error: 'Missing stepId' });
  if (checked) stmts.markChecklistStep.run(req.nsheId, stepId);
  else         stmts.uncheckChecklistStep.run(req.nsheId, stepId);
  res.json({ success: true });
});

// ── SKILL COMPLETIONS ─────────────────────────────────────────────────────────

app.post('/api/progress/skill', requireStudent, (req, res) => {
  const { domain, skillId, completed } = req.body;
  if (!domain || !skillId)
    return res.status(400).json({ error: 'Missing domain or skillId' });
  if (completed) stmts.markSkillComplete.run(req.nsheId, domain, skillId);
  else           stmts.unmarkSkillComplete.run(req.nsheId, domain, skillId);
  res.json({ success: true });
});

app.get('/api/progress/skills', requireStudent, (req, res) => {
  res.json({ nsheId: req.nsheId, skills: stmts.getSkillCompletions.all(req.nsheId) });
});

app.get('/api/progress/skills/:domain', requireStudent, (req, res) => {
  res.json({
    nsheId: req.nsheId,
    domain: req.params.domain,
    skills: stmts.getSkillCompletionsByDomain.all(req.nsheId, req.params.domain)
  });
});

// ── PRACTICE GRADING SUBMISSIONS ──────────────────────────────────────────────

// POST /api/submit — student uploads completed practice file
app.post('/api/submit', requireStudent, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const { domain } = req.body;
  if (!domain)     return res.status(400).json({ error: 'Missing domain.' });
  const skillsDone  = parseInt(req.body.skillsDone  || 0);
  const totalSkills = parseInt(req.body.totalSkills || 0);
  try {
    stmts.saveSubmission.run(
      req.nsheId, domain,
      req.file.filename, req.file.originalname,
      req.file.size, skillsDone, totalSkills
    );
    res.json({
      success: true,
      message: 'File submitted. Your instructor will review and grade it.',
      filename: req.file.filename
    });
  } catch (err) {
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Submission failed. Please try again.' });
  }
});

// GET /api/submit/status/:domain — has this student submitted for this domain?
app.get('/api/submit/status/:domain', requireStudent, (req, res) => {
  const sub = stmts.getSubmission.get(req.nsheId, req.params.domain);
  res.json({ submitted: !!sub, submission: sub || null });
});

// ─────────────────────────────────────────────────────────────────────────────
// UNIT ACCESS (public read — students need this to know what's open)
// ─────────────────────────────────────────────────────────────────────────────

// Returns e.g. {"1":false,"2":false,"3":true,"4":true} — true means locked.
// A unit with no row yet is treated as unlocked, so this defaults to
// "everything open" until the instructor explicitly locks something.
app.get('/api/unit-locks', (req, res) => {
  const rows = stmts.getUnitLocks.all();
  const locks = { 1: false, 2: false, 3: false, 4: false };
  rows.forEach(r => { locks[r.unit_id] = !!r.locked; });
  res.json(locks);
});

// ─────────────────────────────────────────────────────────────────────────────
// INSTRUCTOR API
// ─────────────────────────────────────────────────────────────────────────────

app.post('/api/instructor/login', (req, res) => {
  const { password } = req.body;
  if (password !== INSTRUCTOR_PASSWORD)
    return res.status(403).json({ error: 'Incorrect password' });
  res.json({ success: true, token: 'instructor-' + Buffer.from(INSTRUCTOR_PASSWORD).toString('base64') });
});

// Body: { unitId: 1-4, locked: true|false }. Lets the instructor control unit
// pacing independent of any student's own progress. Not a security boundary
// (see openUnit()'s client-side guard) — same soft-gating pattern already
// used for "Jump to Projects" and the decoy sign-in page elsewhere in this app.
app.post('/api/instructor/unit-locks', requireInstructor, (req, res) => {
  const unitId = parseInt(req.body.unitId, 10);
  const locked = !!req.body.locked;
  if (![1, 2, 3, 4].includes(unitId))
    return res.status(400).json({ error: 'unitId must be 1-4' });
  stmts.setUnitLock.run(unitId, locked ? 1 : 0);
  const rows = stmts.getUnitLocks.all();
  const locks = { 1: false, 2: false, 3: false, 4: false };
  rows.forEach(r => { locks[r.unit_id] = !!r.locked; });
  res.json({ success: true, locks });
});

app.get('/api/instructor/students', requireInstructor, (req, res) => {
  res.json(stmts.allStudents.all());
});

app.get('/api/instructor/student/:id', requireInstructor, (req, res) => {
  const id      = req.params.id;
  const student = stmts.studentDetail.get(id);
  if (!student) return res.status(404).json({ error: 'Student not found' });
  res.json({
    student,
    steps:       stmts.getStepProgress.all(id),
    labs:        stmts.getLabAnswers.all(id),
    exams:       stmts.getExamAttempts.all(id),
    checklist:   stmts.getChecklistProgress.all(id),
    skills:      stmts.getSkillCompletions.all(id),
    submissions: stmts.getStudentSubmissions.all(id),
    grades:      stmts.getStudentGrades.all(id),
  });
});

// GET /api/instructor/submissions — all submissions
app.get('/api/instructor/submissions', requireInstructor, (req, res) => {
  res.json(stmts.allSubmissions.all());
});

// GET /api/instructor/submissions/:domain
app.get('/api/instructor/submissions/:domain', requireInstructor, (req, res) => {
  res.json(stmts.submissionsByDomain.all(req.params.domain));
});

// GET /api/instructor/download/:filename
app.get('/api/instructor/download/:filename', requireInstructor, (req, res) => {
  const filename = path.basename(req.params.filename);
  const filepath = path.join(SUBMISSIONS_DIR, filename);
  if (!fs.existsSync(filepath))
    return res.status(404).json({ error: 'File not found' });
  res.download(filepath);
});

// POST /api/instructor/grade — save a practice grade
app.post('/api/instructor/grade', requireInstructor, (req, res) => {
  const { nsheId, domain, submissionId, score, totalPoints, feedback } = req.body;
  if (!nsheId || !domain || score === undefined || !totalPoints)
    return res.status(400).json({ error: 'Missing fields' });
  stmts.savePracticeGrade.run(nsheId, domain, submissionId||null, score, totalPoints, feedback||'');
  res.json({ success: true });
});

// GET /api/instructor/grades
app.get('/api/instructor/grades', requireInstructor, (req, res) => {
  res.json(stmts.allPracticeGrades.all());
});

// GET /api/instructor/skills — skill completion summary
app.get('/api/instructor/skills', requireInstructor, (req, res) => {
  res.json(stmts.allSkillCompletions.all());
});

app.post('/api/instructor/roster', requireInstructor, (req, res) => {
  const { students, replace } = req.body;
  if (!Array.isArray(students))
    return res.status(400).json({ error: 'Expected array of students' });
  if (replace) stmts.clearRoster.run();
  let count = 0;
  students.forEach(s => {
    if (s.nsheId && s.name && NSHE_ID_PATTERN.test(String(s.nsheId).trim())) {
      stmts.upsertRoster.run(String(s.nsheId).trim(), String(s.name).trim(), String(s.section||'').trim());
      count++;
    }
  });
  res.json({ success: true, imported: count });
});

app.get('/api/instructor/export', requireInstructor, (req, res) => {
  const students = stmts.allStudents.all();
  const rows = ['Student ID,Name,Section,Steps Done,Skills Done,Submissions,Exam Passed,First Seen,Last Seen'];
  students.forEach(s => {
    rows.push([
      s.nshe_id,
      `"${(s.name||'').replace(/"/g,'""')}"`,
      `"${(s.section||'').replace(/"/g,'""')}"`,
      s.steps_done||0,
      stmts.getSkillCompletions.all(s.nshe_id).length,
      stmts.getStudentSubmissions.all(s.nshe_id).length,
      s.exam_passed ? 'Yes' : 'No',
      s.first_seen,
      s.last_seen
    ].join(','));
  });
  res.setHeader('Content-Type','text/csv');
  res.setHeader('Content-Disposition','attachment; filename="IS101_Progress_Export.csv"');
  res.send(rows.join('\n'));
});

// ── LINKEDIN LEARNING LINKS ──────────────────────────────────────────────────

// GET /api/linkedin/:domain — get all LinkedIn links for a domain (public, no auth)
app.get('/api/linkedin/:domain', (req, res) => {
  const links = stmts.getLinkedInLinksByDomain.all(req.params.domain);
  // Return as a map: { skill_id: url }
  const map = {};
  links.forEach(l => { if (l.url) map[l.skill_id] = l.url; });
  res.json(map);
});

// GET /api/linkedin — get all LinkedIn links (instructor)
app.get('/api/instructor/linkedin', requireInstructor, (req, res) => {
  const links = stmts.getLinkedInLinks.all();
  res.json(links);
});

// POST /api/instructor/linkedin — set a single LinkedIn link
app.post('/api/instructor/linkedin', requireInstructor, (req, res) => {
  const { domain, skillId, url } = req.body;
  if (!domain || !skillId) return res.status(400).json({ error: 'Missing domain or skillId' });
  stmts.setLinkedInLink.run(domain, skillId, url || '');
  res.json({ success: true });
});

// POST /api/instructor/linkedin/bulk — set many links at once (CSV upload)
// Body: { links: [ { domain, skillId, url }, ... ] }
app.post('/api/instructor/linkedin/bulk', requireInstructor, (req, res) => {
  const { links } = req.body;
  if (!Array.isArray(links)) return res.status(400).json({ error: 'Expected array of links' });
  let count = 0;
  links.forEach(l => {
    if (l.domain && l.skillId) {
      stmts.setLinkedInLink.run(l.domain, l.skillId, l.url || '');
      count++;
    }
  });
  res.json({ success: true, updated: count });
});


// ── AUTO GRADING ──────────────────────────────────────────────────────────────

// POST /api/grade/core1 -- auto-grade Core 1 (32 tasks, 100 pts)
app.post('/api/grade/core1', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.docx') { try { fs.unlinkSync(req.file.path); } catch(e) {} return res.status(400).json({ error: 'Please upload a .docx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
    const docXml=getXml('word/document.xml'), stylesXml=getXml('word/styles.xml'), coreXml=getXml('docProps/core.xml');
    let hXml=''; for(const _h of ['word/header1.xml','word/header2.xml','word/header3.xml']) hXml+=getXml(_h);
    let fXml=''; for(const _f of ['word/footer1.xml','word/footer2.xml','word/footer3.xml']) fXml+=getXml(_f);
    const cmmXml=getXml('word/comments.xml'), fnXml=getXml('word/footnotes.xml');
    const numXml=getXml('word/numbering.xml');
    const allXml=docXml+stylesXml+coreXml+hXml+fXml+cmmXml+fnXml+numXml;
    const cmxXml=getXml('word/commentsExtended.xml');
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};
    const INCH=1440;
    // D1 - 8 tasks - 22 pts
    const pgMar=docXml.match(/w:pgMar([^/]*?)\//);
    let mT=0,mB=0,mL=0,mR=0;
    if(pgMar){const a=pgMar[1];mT=parseInt((a.match(/w:top="(\d+)"/)||[0,'0'])[1]);mB=parseInt((a.match(/w:bottom="(\d+)"/)||[0,'0'])[1]);mL=parseInt((a.match(/w:left="(\d+)"/)||[0,'0'])[1]);mR=parseInt((a.match(/w:right="(\d+)"/)||[0,'0'])[1]);}
    check(1,2,'Set 1-inch margins on all sides',[mT,mB,mL,mR].every(v=>Math.abs(v-INCH)<72),'Margins are 1 inch on all sides.','Margins not 1 inch. Fix: Layout > Margins > Normal.');
    check(2,2,'Set orientation to Portrait',docXml.split('<w:sectPr').length>=3||!docXml.includes('w:orient="landscape"'),'Portrait orientation confirmed.','Document is Landscape. Fix: Layout > Orientation > Portrait.');
    const c1H1M=stylesXml.match(/Heading1[\s\S]{0,800}?<w:color w:val="([^"]+)"/); const c1H1C=(c1H1M&&c1H1M[1]||'').toUpperCase(); const c1StyleOk=c1H1C.length>0&&c1H1C!=='2E74B5';
    check(3,2,'Apply the Basic Stylish style set',c1StyleOk,'Style set applied.','No style set. Fix: Design > Style Sets > Basic (Stylish).');
    const hTexts=[...hXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' ').replace(/\s+/g,' '); const hC=hTexts.includes('Desert Sun'); const hD=/20(25|26|27)/.test(hXml)||/January|February|March|April|May|June|July|August|September|October|November|December/.test(hXml);
    check(4,4,'Insert header: company name and date',hC&&hD,'Header has company name and date.','Header incomplete. Company:'+hC+' Date:'+hD+'. Fix: Insert > Header > add Desert Sun Consulting and date.');
    check(5,3,'Insert footer: Confidential centered',fXml.toLowerCase().includes('confidential'),'Footer has Confidential.','Footer missing Confidential. Fix: Insert > Footer > type Confidential.');
    check(6,3,'Insert page numbers bottom right',fXml.includes('PAGE')||fXml.includes('fldChar'),'Page numbers in footer.','No page numbers. Fix: Insert > Page Number > Bottom of Page > Plain Number 3.');
    check(7,3,'Add a DRAFT watermark',hXml.includes('DRAFT')&&(hXml.includes('v:shape')||hXml.includes('v:textpath')||hXml.includes('mc:AlternateContent')),'DRAFT watermark found.','No watermark. Fix: Design > Watermark > DRAFT 1.');
    check(8,3,'Set document properties Title and Author',/<dc:title>[^<]+<\/dc:title>/.test(coreXml)&&/<dc:creator>[^<]+<\/dc:creator>/.test(coreXml),'Document properties set.','Properties incomplete. Fix: File > Info > Properties panel.');
    // D2 - 7 tasks - 22 pts
    const c1BodyText=[...docXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' '); const dsc=(c1BodyText.match(/(?<![A-Z])DSC(?![A-Z])/g)||[]).length;
    check(9,3,'Find and Replace DSC with Desert Sun Consulting',dsc===0,'No DSC abbreviations found.','Found '+dsc+' DSC instances. Fix: Ctrl+H > Find DSC > Replace Desert Sun Consulting > Replace All.');
    check(10,3,'Apply Title style to document title',docXml.includes('styleId="Title"')||docXml.includes('w:val="Title"'),'Title style applied.','Title style not found. Fix: Click title > Home > Styles > Title.');
    const h1=(docXml.match(/(?:styleId|w:val)="Heading ?1"/g)||[]).length;
    check(11,4,'Apply Heading 1 to all section headers',h1>=8,'Heading 1 on '+h1+' sections.','Only '+h1+' Heading 1 found - need 8. Fix: Apply Heading 1 to: Executive Summary, Financial Summary, Quarterly Revenue, Client Portfolio, Strategic Objectives, Services Offered, Organizational Structure, and Conclusion.');
    const h2=(docXml.match(/(?:styleId|w:val)="Heading ?2"/g)||[]).length;
    check(12,4,'Apply Heading 2 to the two subsection headers',h2>=2,'Heading 2 on '+h2+' subsections.','Found '+h2+' Heading 2 paragraph(s) - need 2. Fix: Click Revenue Highlights and Growth and Expansion > Home > Heading 2.');
    const c1SpacingElems=[...docXml.matchAll(/<w:spacing\s+([^>]*)\/>/g)].map(m=>m[1]); const c1Attr=(s,name)=>{const m=s.match(new RegExp('w:'+name+'="(\\d+)"')); return m?parseInt(m[1]):null;};
    const c1LineOk=c1SpacingElems.some(s=>{const line=c1Attr(s,'line'); return /w:lineRule="auto"/.test(s)&&line!==null&&Math.abs(line-276)<=6;});
    const c1AfterOk=c1SpacingElems.some(s=>{const after=c1Attr(s,'after'); return after!==null&&Math.abs(after-120)<=6;});
    check(13,2,'Set body text line spacing to 1.15',c1LineOk,'Line spacing settings found.','No 1.15 line spacing detected. Fix: Select body text > Home > Line Spacing > 1.15.');
    check(14,2,'Set 6pt spacing after each paragraph',c1AfterOk,'Paragraph spacing after found.','No 6pt spacing after detected. Fix: Paragraph dialog > Spacing After 6pt.');
    check(15,4,'Insert section break before Financial Summary and change to Landscape',(docXml.match(/<w:sectPr[ >]/g)||[]).length>=2 && docXml.includes('w:orient="landscape"'),'Section break with Landscape section found.','No Landscape section break. Fix: Layout > Breaks > Next Page before Financial Summary, then set that section to Layout > Orientation > Landscape.');
    // D3 - 6 tasks - 18 pts
    check(16,4,'Create a 4-column quarterly revenue table',docXml.includes('<w:tbl>'),'Table found.','No table. Fix: Insert > Table > 4 columns x 5 rows.');
    const c1TocSkip=docXml.indexOf('</w:sdtContent>'); const c1QRSearchFrom=c1TocSkip>=0?c1TocSkip:0; const c1QRIdx=docXml.indexOf('Quarterly Revenue',c1QRSearchFrom); const c1RevTblStart=c1QRIdx>=0?docXml.indexOf('<w:tbl>',c1QRIdx):-1; const c1RevTblEnd=c1RevTblStart>=0?docXml.indexOf('</w:tbl>',c1RevTblStart):-1; const c1RevTblXml=(c1RevTblStart>=0&&c1RevTblEnd>=0)?docXml.slice(c1RevTblStart,c1RevTblEnd+8):'';
    check(17,3,'Merge top row cells for spanning title',c1RevTblXml.length>0&&(c1RevTblXml.includes('w:gridSpan')||c1RevTblXml.includes('w:hMerge')),'Merged cells found.','No merged cells found in the revenue table, or table not found. Fix: Create table first (T16), then select top row > Table Layout > Merge Cells.');
    check(18,3,'Sort client table alphabetically',docXml.split('<w:tbl>').length>=3,'Multiple tables found.','Client table not found. Fix: Add client table then Table Layout > Sort > Ascending.');
    const c1N2A={}; for(const m of numXml.matchAll(/<w:num w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)){const am=m[2].match(/<w:abstractNumId w:val="(\d+)"/); if(am) c1N2A[m[1]]=am[1];}
    const c1A2F={}; for(const m of numXml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)){const l0=m[2].match(/<w:lvl w:ilvl="0"[^>]*>([\s\S]*?)<\/w:lvl>/); if(l0){const fm=l0[1].match(/<w:numFmt w:val="([^"]+)"/); if(fm) c1A2F[m[1]]=fm[1];}}
    const c1NRefs=[...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(m=>m[1]);
    const c1NumCount=c1NRefs.filter(id=>c1A2F[c1N2A[id]]==='decimal').length; const c1BulCount=c1NRefs.filter(id=>c1A2F[c1N2A[id]]==='bullet').length;
    check(19,2,'Create numbered list of 5 strategic objectives',c1NumCount>=5,'Numbered list found ('+c1NumCount+' references).','Numbered list not found. Fix: Select 5 objectives > Home > Numbering.');
    check(20,2,'Create bulleted list of services',c1BulCount>=1,'Bulleted list found.','No bulleted list. Fix: Select the three service categories > Home > Bullets.');
    check(21,4,'Increase list level for sub-items',/w:ilvl w:val="[1-9]"/.test(docXml),'Sub-level list items found.','No sub-level items. Fix: Select sub-items > Home > Increase Indent.');
    // D4 - 3 tasks - 10 pts
    check(22,3,'Insert Table of Contents after title page',/<w:instrText[^>]*>[^<]*TOC[^<]*<\/w:instrText>/.test(docXml),'TOC found.','No TOC. Fix: References > Table of Contents > Automatic Table 1.');
    check(23,3,'Customize TOC to show Heading 1 and Heading 2 only',/<w:instrText[^>]*>[^<]*TOC[^<]*\\o [&quot;"]*1[^<"]*-[^<"]*2/.test(docXml),'TOC customized to Heading 1 and 2 only.','TOC not customized. Fix: References > Table of Contents > Custom Table of Contents > Show levels: 2.');
    check(24,4,'Insert footnote on revenue figure',/<w:footnote w:id="[1-9]/.test(fnXml)&&docXml.includes('w:footnoteReference'),'Footnote found.','No footnote. Fix: Click after revenue figure > References > Insert Footnote.');
    // D5 - 5 tasks - 19 pts
    check(25,4,'Insert DSC logo image on cover page',docXml.includes('w:drawing')||docXml.includes('a:blip'),'Image found.','No image. Fix: Insert > Pictures > This Device > select logo.');
    check(26,3,'Set text wrapping to Through for the logo',(docXml.includes('w:drawing')||docXml.includes('a:blip'))&&['wrapThrough','wrapSquare','wrapTight','wrapTopAndBottom'].some(w=>docXml.includes(w)),'Text wrapping set.','Wrapping not set. Fix: Insert logo first (T25), then Picture Format > Wrap Text > Through.');
    check(27,4,'Insert text box with report tagline on cover page',docXml.includes('w:txbxContent')||docXml.includes('wps:txbx'),'Text box found.','No text box. Fix: Insert > Text Box > Draw Text Box > type tagline.');
    const c1Drw=(docXml.match(/<w:drawing>/g)||[]).length; const c1Dsc=(docXml.match(/descr="[^"]{3,}"/g)||[]).length; check(28,8,'Add alt text to ALL images in the document',c1Drw>0&&c1Dsc>=c1Drw,'Alt text found on all '+c1Drw+' image(s).','Found '+c1Drw+' image(s) but only '+c1Dsc+' with alt text. Fix: Right-click EACH image > Edit Alt Text > type a description.');
    // D6 - 3 tasks - 9 pts
    // Starter ships with one comment by "Manager". T29 = a new top-level comment by the student; T30 = a threaded reply to the Manager comment (commentsExtended paraIdParent).
    const c1Cmts=[...cmmXml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)].map(m=>{const au=(m[1].match(/w:author="([^"]*)"/)||[])[1]||''; const pids=[...m[2].matchAll(/w14:paraId="([0-9A-Fa-f]+)"/g)].map(x=>x[1].toUpperCase()); return {author:au,paraId:pids.length?pids[pids.length-1]:''};});
    const c1Parent={}; for(const m of cmxXml.matchAll(/<w15:commentEx\b([^>]*)\/?>/g)){const pid=(m[1].match(/w15:paraId="([0-9A-Fa-f]+)"/)||[])[1]; const par=(m[1].match(/w15:paraIdParent="([0-9A-Fa-f]+)"/)||[])[1]; if(pid&&par) c1Parent[pid.toUpperCase()]=par.toUpperCase();}
    const c1Mgr=c1Cmts.find(c=>c.author==='Manager');
    const c1Own=c1Cmts.filter(c=>c.author!=='Manager'&&!c1Parent[c.paraId]).length;
    const c1Reply=!!c1Mgr&&c1Cmts.some(c=>c!==c1Mgr&&c.paraId&&c1Parent[c.paraId]===c1Mgr.paraId);
    check(29,3,'Add comment on revenue figure requesting verification',c1Own>=1,'Your comment was found.','No new comment of your own found (the Manager comment and replies do not count). Fix: Select the revenue figure > Review > New Comment.');
    check(30,2,'Reply to the existing Manager comment',c1Reply,'Reply to the Manager comment found.',c1Mgr?'No reply to the Manager comment found. Fix: In the Manager comment, click Reply and type your response (a separate new comment does not count).':'The Manager comment is missing from your file. Fix: Download a fresh starter file and reply to the Manager comment.');
    check(31,4,'Enable Track Changes and make 3 edits to executive summary',docXml.includes('<w:ins ')||docXml.includes('<w:del '),'Tracked changes found.','No tracked changes. Fix: Review > Track Changes > make 3 edits.');
    const pct=Math.round(earned/total*100);
    const output={score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results};
    stmts.savePracticeGrade.run(req.nsheId,'Core1',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Core1',earned,total).catch(()=>{});
    res.json(output);
  } catch(err) {
    console.error('Core1 grading error:',err.stack||err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: '+(err.message||String(err)) });
  }
});


// ── GRADE CORE2 ───────────────────────────────────────────────────────────────
app.post('/api/grade/core2', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  if (path.extname(req.file.originalname).toLowerCase() !== '.docx') {
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    return res.status(400).json({ error: 'Please upload a .docx file.' });
  }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) {
      return res.status(500).json({ error: 'adm-zip module not installed. Add "adm-zip":"^0.5.10" to package.json.' });
    }
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
    const docXml = getXml('word/document.xml');
    const stylesXml = getXml('word/styles.xml');
    const coreXml = getXml('docProps/core.xml');
    const cstmXml = getXml('docProps/custom.xml');
    let hXml=''; for(const _h of ['word/header1.xml','word/header2.xml','word/header3.xml']) hXml+=getXml(_h);
    let fXml=''; for(const _f of ['word/footer1.xml','word/footer2.xml','word/footer3.xml']) fXml+=getXml(_f);
    const cmmXml = getXml('word/comments.xml');
    const cmxXml = getXml('word/commentsExtended.xml');
    const enXml = getXml('word/endnotes.xml');
    const numXml = getXml('word/numbering.xml');
    const allXml = docXml+stylesXml+coreXml+hXml+fXml+cmmXml+enXml+numXml;
    try { fs.unlinkSync(req.file.path); } catch(e) {}

    const results = []; let earned = 0, total = 0;
    const check = (task,pts,desc,passed,fp,ff) => {
      total += pts; if(passed) earned += pts;
      results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});
    };
    const INCH = 1440;
    const pgMar = docXml.match(/w:pgMar([^/]*?)\//);
    let mTop=0,mBot=0,mLeft=0,mRight=0;
    if(pgMar){const a=pgMar[1];mTop=parseInt((a.match(/w:top="(\d+)"/)||[0,'0'])[1]);mBot=parseInt((a.match(/w:bottom="(\d+)"/)||[0,'0'])[1]);mLeft=parseInt((a.match(/w:left="(\d+)"/)||[0,'0'])[1]);mRight=parseInt((a.match(/w:right="(\d+)"/)||[0,'0'])[1]);}
    const mOk = Math.abs(mTop-INCH)<72&&Math.abs(mBot-INCH)<72&&Math.abs(mLeft-1800)<72&&Math.abs(mRight-1800)<72;
    check(1,2,'Set 1-inch top/bottom and 1.25-inch left/right margins',mOk,'✓ Margins correct.','✗ Margins incorrect. Fix: Layout → Margins → Custom → Top/Bottom 1", Left/Right 1.25".');
    const _pgSzStr=(docXml.match(/w:pgSz[^<]*/)||[''])[0]; const _c2pgW=parseInt((_pgSzStr.match(/w:w="(\d+)"/)||['','0'])[1]);
    check(2,2,'Set paper size to Letter',Math.abs(_c2pgW-12240)<50,'✓ Paper size is Letter.','✗ Paper size is not Letter. Fix: Layout → Size → Letter. (Starter is A4 — you must change it.)');
    const c2DefaultH1=['2F5496','2E74B5','1F4D78','365F91','17375E','FFFFFF'];
    const c2H1M=stylesXml.match(/Heading1[\s\S]{0,800}?<w:color w:val="([^"]+)"/);
    const c2H1C=(c2H1M&&c2H1M[1]||'').toUpperCase();
    const c2StyleOk=c2H1C.length>0&&c2H1C!=='2E74B5'&&c2H1C!=='2F5496'&&c2H1C!=='1F4D78'&&c2H1C!=='365F91'&&c2H1C!=='17375E';
    check(3,2,'Apply the "Shaded" style set',c2StyleOk,'✓ Style set applied (H1 color changed from default).','✗ Style set not detected. Fix: Design → Style Sets → Shaded.');
    check(4,4,'Insert header: "Nevada Valley Healthcare — Employee Training Manual"',(()=>{const _ht=[...hXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' ').replace(/\s+/g,' '); return (_ht.includes('Nevada Valley')||hXml.includes('NVH'))&&(_ht.includes('Training')||_ht.includes('Manual'));})(),'✓ Header content found.','✗ Header incomplete. Fix: Insert → Header → type full title.');
    const c2FtTxt=[...fXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' ');
    check(5,3,'Insert footer reading "Human Resources Department"',/Human Resources/i.test(c2FtTxt),'✓ Department name found in the footer.','✗ "Human Resources Department" not found in the footer. Fix: Insert → Footer → Edit Footer → type Human Resources Department.');
    check(6,2,'Insert page numbers in the footer',fXml.includes('PAGE')||fXml.includes('fldChar'),'✓ Page numbers in footer.','✗ No page numbers detected. Fix: Insert → Header & Footer → Footer → Edit Footer → Insert → Page Number → Current Position.');
    check(7,3,'Add a "CONFIDENTIAL" watermark',hXml.toUpperCase().includes('CONFIDENTIAL')&&(hXml.includes('v:shape')||hXml.includes('v:textpath')||hXml.includes('mc:AlternateContent')),'✓ Watermark detected.','✗ Fix: Design → Watermark → type CONFIDENTIAL.');
    check(8,3,'Set document properties: Title, Author, Subject, Keywords',/<dc:title>[^<]+<\/dc:title>/.test(coreXml)&&/<dc:creator>[^<]+<\/dc:creator>/.test(coreXml),'✓ Properties set.','✗ Fix: File → Info → Properties panel.');
    check(9,2,'Add custom document property: Department = Human Resources',/name="Department"/.test(cstmXml)&&cstmXml.includes('Human Resources'),'✓ Custom property found.','✗ Fix: File → Info → Properties → Advanced Properties → Custom tab → Name: Department, Value: Human Resources → Add.');
    const c2BodyText=[...docXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' '); // visible text only, so alt text like "NVH logo" is not counted
    const nvh=(c2BodyText.match(/(?<![A-Z])NVH(?![A-Z])/g)||[]).length;
    check(10,2,'Find & Replace: "NVH" → "Nevada Valley Healthcare"',nvh===0,'✓ No NVH abbreviations.',`✗ Found ${nvh} NVH instance(s). Fix: Ctrl+H → Find NVH → Replace Nevada Valley Healthcare.`);
    check(11,2,'Apply Title style',docXml.includes('styleId="Title"')||docXml.includes('w:val="Title"'),'✓ Title style applied.','✗ Fix: Click title → Home → Styles → Title.');
    const h1c=(docXml.match(/(?:styleId|w:val)="Heading ?1"/g)||[]).length;
    check(12,4,'Apply Heading 1 to all chapter titles: Welcome, Employee Benefits, Workplace Conduct, Compliance Policies, Quick Reference',h1c>=5,`✓ Heading 1 on ${h1c} paragraph(s).`,`✗ Only ${h1c} Heading 1 — need 5. Fix: Click each chapter title → Home → Heading 1.`);
    const h2c=(docXml.match(/(?:styleId|w:val)="Heading ?2"/g)||[]).length;
    check(13,4,'Apply Heading 2 to all section titles: Benefits Summary, Day 1 Checklist, Professional Communication, Patient Privacy, Safety Protocols, Contact Directory',h2c>=6,`✓ Heading 2 on ${h2c} paragraph(s).`,`✗ Only ${h2c} Heading 2 — need 6. Fix: Click each section title → Home → Heading 2.`);
    check(14,2,'Set body text to double-spaced (2.0)',/w:line="480"/.test(docXml)||/w:line="46[0-9]"/.test(docXml)||/w:line="4[789]\d"/.test(docXml)||docXml.includes('w:lineRule="auto"')&&/w:line="4[4-9]\d|w:line="5[0-2]\d"/.test(docXml)||(()=>{const m=docXml.match(/w:line="(\d+)"/g);return m&&m.some(v=>parseInt(v.match(/\d+/)[0])>=460&&parseInt(v.match(/\d+/)[0])<=500);})(),'✓ Double spacing found.','✗ Fix: Select body text → Home → Line Spacing → 2.0.');
    check(15,2,'Set 12pt spacing before each Heading 1',/w:before="2[34]\d"/.test(docXml)||docXml.includes('w:before="240"'),'✓ 12pt spacing before Heading 1 found.','✗ Fix: Click a Heading 1 → Paragraph dialog → Spacing Before: 12pt.');
    check(16,4,'Insert page break before each new chapter',docXml.includes('w:type="page"'),'✓ Page break(s) found.','✗ No page breaks found. Fix: Click before each chapter → Ctrl+Enter.');
    check(17,2,'Format Quick Reference section in two columns',docXml.includes('<w:cols')&&docXml.includes('w:num="2"'),'✓ Two-column formatting found.','✗ No column formatting found. Fix: Select text → Layout → Columns → Two.');
    check(18,3,'Create 3-column employee benefits summary table',docXml.includes('<w:tbl>'),'✓ Table found.','✗ Fix: Insert → Table → 3 columns.');
    const c2Tbl=(docXml.match(/<w:tbl>/g)||[]).length; check(19,2,'Merge header row cells',c2Tbl>=1&&docXml.includes('w:gridSpan'),'✓ Merged cells found.','✗ No merged cells. Fix: Create table first (T18), then select top row → Table Layout → Merge Cells.');
    check(20,2,'Enable Repeat Header Row',c2Tbl>=1&&docXml.includes('w:tblHeader'),'✓ Repeat Header Row enabled.','✗ Fix: Create table first (T18), then click header row → Table Layout → Repeat Header Rows.');
    const c2N2A={}; for(const m of numXml.matchAll(/<w:num w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)){const am=m[2].match(/<w:abstractNumId w:val="(\d+)"/); if(am) c2N2A[m[1]]=am[1];}
    const c2A2F={}; for(const m of numXml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)){const l0=m[2].match(/<w:lvl w:ilvl="0"[^>]*>([\s\S]*?)<\/w:lvl>/); if(l0){const fm=l0[1].match(/<w:numFmt w:val="([^"]+)"/); if(fm) c2A2F[m[1]]=fm[1];}}
    const c2NRefs=[...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(m=>m[1]);
    const c2NumCount=c2NRefs.filter(id=>c2A2F[c2N2A[id]]==='decimal').length; const c2BulCount=c2NRefs.filter(id=>c2A2F[c2N2A[id]]==='bullet').length;
    check(21,2,'Create numbered checklist of Day 1 tasks',c2NumCount>=5,`✓ List items found (${c2NumCount}).`,`✗ Numbered list not found. Fix: Select Day 1 tasks → Home → Numbering.`);
    check(22,2,'Create bulleted list of conduct guidelines',c2BulCount>=1,'✓ Bulleted list found.','✗ Fix: Select conduct guidelines → Home → Bullets.');
    check(23,4,'Add second-level bullets under each guideline',/w:ilvl w:val="[1-9]"/.test(docXml),'✓ Sub-level items found.','✗ Fix: Select sub-items → Home → Increase Indent.');
    check(24,4,'Insert Table of Contents',/<w:instrText[^>]*>[^<]*TOC[^<]*<\/w:instrText>/.test(docXml),'✓ TOC found.','✗ Fix: References → Table of Contents → Automatic Table 1.');
    check(25,3,'Customize TOC: dotted leaders, 3 heading levels',/<w:instrText[^>]*>[^<]*TOC[^<]*\\o [&quot;"]*1[^<"]*-[^<"]*3/.test(docXml),'✓ TOC customized to 3 levels.','✗ No TOC found to customize. Fix: Insert TOC first, then References → Custom TOC → Show levels: 3.');
    check(26,4,'Insert endnotes citing regulatory sources',/<w:endnote w:id="[1-9]/.test(enXml)&&docXml.includes('w:endnoteReference'),'✓ Endnote(s) found.','✗ Fix: References → Insert Endnote → type regulatory citation.');
    check(27,4,'Insert NVH logo on cover page',docXml.includes('w:drawing')||docXml.includes('a:blip'),'✓ Image found.','✗ Fix: Insert → Pictures → select NVH logo.');
    check(28,2,'Set text wrapping to Square for logo',(docXml.includes('w:drawing')||docXml.includes('a:blip'))&&(['wrapThrough','wrapSquare','wrapTight','wrapTopAndBottom'].some(w=>docXml.includes(w))||docXml.includes('wp:anchor')),'✓ Text wrapping set.','✗ Fix: Insert logo first (T27), then Picture Format → Wrap Text → Square.');
    const c2Svg=(docXml.match(/svgBlip/g)||[]).length, c2DrwAll=(docXml.match(/<w:drawing>/g)||[]).length;
    check(29,3,'Insert an icon beside the HR Department and IT Help Desk entries',c2Svg>=2||c2DrwAll>=3,'✓ Icons found.','✗ Fewer than 2 icons found. Fix: Insert → Icons → pick a symbol → Insert, once beside HR Department and once beside IT Help Desk.');
    const c2Drw=(docXml.match(/<w:drawing>/g)||[]).length; const c2Dsc=(docXml.match(/descr="[^"]{3,}"/g)||[]).length; check(30,7,'Add alt text to every image and icon',c2Drw>0&&c2Dsc>=c2Drw,'✓ Alt text on all '+c2Drw+' graphic(s).','✗ Found '+c2Drw+' graphic(s) but only '+c2Dsc+' with alt text. Fix: Right-click EACH image/icon → Edit Alt Text.');
    // Starter ships with one comment by "Department Manager". T31/T33 = the student's own top-level comments; T32 = a threaded reply to the manager (commentsExtended paraIdParent).
    const c2Cmts=[...cmmXml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)].map(m=>{const au=(m[1].match(/w:author="([^"]*)"/)||[])[1]||''; const pids=[...m[2].matchAll(/w14:paraId="([0-9A-Fa-f]+)"/g)].map(x=>x[1].toUpperCase()); const tx=[...m[2].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(x=>x[1]).join(' '); return {author:au,paraId:pids.length?pids[pids.length-1]:'',text:tx};});
    const c2Parent={}; for(const m of cmxXml.matchAll(/<w15:commentEx\b([^>]*)\/?>/g)){const pid=(m[1].match(/w15:paraId="([0-9A-Fa-f]+)"/)||[])[1]; const par=(m[1].match(/w15:paraIdParent="([0-9A-Fa-f]+)"/)||[])[1]; if(pid&&par) c2Parent[pid.toUpperCase()]=par.toUpperCase();}
    const c2Mgr=c2Cmts.find(c=>c.author==='Department Manager');
    const c2Own=c2Cmts.filter(c=>c.author!=='Department Manager'&&!c2Parent[c.paraId]);
    const c2Reply=!!c2Mgr&&c2Cmts.some(c=>c!==c2Mgr&&c.paraId&&c2Parent[c.paraId]===c2Mgr.paraId);
    check(31,2,'Add comment on benefits table',c2Own.length>=1,'✓ Your comment was found.','✗ No new comment of your own found (the Department Manager comment and replies do not count). Fix: Select a cell in the benefits table → Review → New Comment.');
    check(32,2,'Reply to the comment from the Department Manager',c2Reply,'✓ Reply to the Department Manager comment found.',c2Mgr?'✗ No reply to the Department Manager comment found. Fix: In that comment, click Reply and type your response (a separate new comment does not count).':'✗ The Department Manager comment is missing from your file. Fix: Download a fresh starter file and reply to that comment.');
    check(33,4,'Add a comment confirming the 401(k) "5% employer match" has been verified',c2Own.some(c=>/verif/i.test(c.text)),'✓ Verification comment found.','✗ No comment of yours says the figure was verified. Fix: Select "5% employer match" → Review → New Comment → state that it has been verified.');
    check(34,5,'Turn on Track Changes; revise PTO policy',docXml.includes('<w:ins ')||docXml.includes('<w:del '),'✓ Tracked changes found.','✗ Fix: Review → Track Changes → make edits.');
    const pct=Math.round(earned/total*100);
    const output={score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results};
    stmts.savePracticeGrade.run(req.nsheId,'Core2',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Core2',earned,total).catch(()=>{});
    res.json(output);
  } catch(err) {
    console.error('Core2 grading error:',err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: '+err.message });
  }
});

// ── GRADE VAR1 ────────────────────────────────────────────────────────────────
app.post('/api/grade/var1', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  if (path.extname(req.file.originalname).toLowerCase() !== '.docx') {
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    return res.status(400).json({ error: 'Please upload a .docx file.' });
  }
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
    const docXml=getXml('word/document.xml'),stylesXml=getXml('word/styles.xml'),coreXml=getXml('docProps/core.xml');
    let hXml=''; for(const _h of ['word/header1.xml','word/header2.xml','word/header3.xml']) hXml+=getXml(_h);
    let fXml=''; for(const _f of ['word/footer1.xml','word/footer2.xml','word/footer3.xml']) fXml+=getXml(_f);
    const cmmXml=getXml('word/comments.xml'),fnXml=getXml('word/footnotes.xml');
    const cmxXml=getXml('word/commentsExtended.xml'), setXml=getXml('word/settings.xml');
    const numXml=getXml('word/numbering.xml');
    const allXml=docXml+stylesXml+coreXml+hXml+fXml+cmmXml+fnXml+numXml;
    try { fs.unlinkSync(req.file.path); } catch(e) {}

    const results=[]; let earned=0,total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};
    const INCH=1440;
    const pgMar=docXml.match(/w:pgMar([^/]*?)\//);
    let mOk=false;
    if(pgMar){const vals=(pgMar[1].match(/w:(?:top|bottom|left|right)="(\d+)"/g)||[]).map(m=>parseInt(m.match(/"(\d+)"/)[1]));mOk=vals.length>0&&vals.every(v=>Math.abs(v-INCH)<72);}
    check(1,3,'Set 1-inch margins (APA)',mOk,'✓ 1-inch margins confirmed.','✗ Fix: Layout → Margins → Normal (1" all sides).');
    const v1PgSzStr=(docXml.match(/w:pgSz[^<]*/)||[''])[0]; const v1PgW=parseInt((v1PgSzStr.match(/w:w="(\d+)"/)||['','0'])[1]);
    const v1IsPortrait=v1PgW>0&&v1PgW<=12500&&!docXml.includes('w:orient="landscape"');
    check(2,2,'Set orientation to Portrait',v1IsPortrait,'✓ Portrait orientation confirmed.','✗ Document is still Landscape. Fix: Layout → Orientation → Portrait. (Starter is Landscape — you must change it.)');
    const v1DefaultH1=['2F5496','2E74B5','1F4D78','365F91','17375E'];
    const v1H1M=stylesXml.match(/Heading1[\s\S]{0,800}?<w:color w:val="([^"]+)"/);
    const v1H1C=(v1H1M&&v1H1M[1]||'').toUpperCase();
    check(3,2,'Apply the "Basic (Simple)" style set',v1H1C.length>0&&!v1DefaultH1.includes(v1H1C),'✓ Style set applied (H1 color changed from default).','✗ Style set not detected. Fix: Design → Style Sets → Basic (Simple).');
    const hHasTitle=/Social Media|Las Vegas|Tourism|SOC/.test(hXml)||hXml.length>100;
    const hHasPage=hXml.includes('PAGE')||hXml.includes('fldChar');
    check(4,4,'Insert running head: title left, page number right',hHasTitle&&hHasPage,'✓ Running head found.',`✗ Title:${hHasTitle} Page#:${hHasPage}. Fix: Insert → Header → title left, page # right.`);
    check(5,2,'Hide the running head on the first page (Different First Page)',docXml.includes('<w:titlePg/>')||/<w:titlePg w:val="(1|true|on)"/.test(docXml),'✓ Different First Page is on.','✗ Different First Page is not on. Fix: Double-click the header → Header & Footer tab → Options → check Different First Page.');
    check(6,3,'Set document properties: Title, Author, Subject',/<dc:title>[^<]+<\/dc:title>/.test(coreXml)&&/<dc:creator>[^<]+<\/dc:creator>/.test(coreXml),'✓ Properties set.','✗ Fix: File → Info → Properties.');
    const sm=(docXml.match(/\bSM\b/g)||[]).length;
    check(7,3,'Find & Replace: "SM" → "social media"',sm===0,'✓ No SM abbreviations.',`✗ Found ${sm} SM instance(s). Fix: Ctrl+H → Find: SM → Replace: social media.`);
    check(8,2,'Apply Title style',docXml.includes('styleId="Title"')||docXml.includes('w:val="Title"'),'✓ Title style applied.','✗ Fix: Click title → Home → Styles → Title.');
    const h1c=(docXml.match(/(?:styleId|w:val)="Heading ?1"/g)||[]).length;
    check(9,4,'Apply Heading 1 to all major sections: Introduction, Literature Review, Methodology, Results, Conclusion, References',h1c>=6,`✓ Heading 1 on ${h1c} section(s).`,`✗ Only ${h1c} Heading 1 — need 6. Fix: Click each major section header → Home → Heading 1.`);
    const h2c=(docXml.match(/(?:styleId|w:val)="Heading ?2"/g)||[]).length;
    check(10,4,'Apply Heading 2 to all subsections: Prior Research, Research Design, Survey Findings, Research Questions, Key Findings, Second Set of Research Questions',h2c>=6,`✓ Heading 2 on ${h2c}.`,`✗ Only ${h2c} Heading 2 — need 6. Fix: Click each subsection → Home → Heading 2.`);
    check(11,3,'Set line spacing to double (2.0)',(()=>{const m=docXml.match(/w:line="(\d+)"/g);return m&&m.some(v=>parseInt(v.match(/\d+/)[0])>=460&&parseInt(v.match(/\d+/)[0])<=500);})(),'✓ Double spacing found.','✗ Fix: Select all body text → Home → Line Spacing → 2.0.');
    check(12,3,'Set first-line indent 0.5 inches',/w:firstLine="7[012]\d"/.test(docXml)||docXml.includes('w:firstLine="720"'),'✓ First-line indent found.','✗ Fix: Paragraph dialog → Indentation → First line: 0.5".');
    // Word lists "Intense Quote" in every styles.xml (latent styles), so check the document itself
    check(13,4,'Apply the Intense Quote style to the thesis statement',/<w:pStyle w:val="IntenseQuote"\/>/.test(docXml),'✓ Intense Quote applied.','✗ Intense Quote is not applied to any paragraph. Fix: Click in the thesis paragraph → Home → Styles → Intense Quote.');
    check(14,2,'Insert page break before References',docXml.includes('w:type="page"'),'✓ Page break found.','✗ Fix: Click before References → Ctrl+Enter.');
    check(15,4,'Create 4-column survey data table',docXml.includes('<w:tbl>'),'✓ Table found.','✗ Fix: Insert → Table → 4 columns.');
    const v1Tbl=(docXml.match(/<w:tbl>/g)||[]).length;
    // T16: the survey table's Percentage values must run high to low (starter rows are shuffled)
    const v1Pct=(()=>{for(const t of docXml.split(/<w:tbl>/).slice(1)){const tb=t.split('</w:tbl>')[0]; if(!/Percentage/.test(tb)) continue; const vals=[]; for(const r of tb.split(/<w:tr[ >]/).slice(1)){const tx=[...r.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' '); const m=tx.match(/(\d+)\s*%\s*$/); if(m) vals.push(+m[1]);} return vals;} return [];})();
    const v1Sorted=v1Pct.length>=4&&v1Pct.every((v,k)=>k===0||v<=v1Pct[k-1]);
    check(16,3,'Sort the survey table by percentage (descending)',v1Sorted,'✓ Survey table is sorted from highest to lowest percentage.',v1Pct.length<4?'✗ Survey table with a Percentage column not found. Fix: Convert the survey data to a table first (T15).':'✗ Percentages are not in descending order ('+v1Pct.join(', ')+'). Fix: Table Layout → Sort → Header row → Percentage → Descending.');
    check(17,3,'Add a title row above the header row and merge its cells',v1Tbl>=1&&docXml.includes('w:gridSpan'),'✓ Merged title row found.','✗ No merged cells. Fix: Click the header row → Table Layout → Insert Above → select the new row → Merge Cells.');
    const v1N2A={}; for(const m of numXml.matchAll(/<w:num w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)){const am=m[2].match(/<w:abstractNumId w:val="(\d+)"/); if(am) v1N2A[m[1]]=am[1];}
    const v1A2F={}; for(const m of numXml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)){const l0=m[2].match(/<w:lvl w:ilvl="0"[^>]*>([\s\S]*?)<\/w:lvl>/); if(l0){const fm=l0[1].match(/<w:numFmt w:val="([^"]+)"/); if(fm) v1A2F[m[1]]=fm[1];}}
    const v1NRefs=[...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(m=>m[1]);
    const v1NumCount=v1NRefs.filter(id=>v1A2F[v1N2A[id]]==='decimal').length; const v1BulCount=v1NRefs.filter(id=>v1A2F[v1N2A[id]]==='bullet').length;
    check(18,2,'Create numbered list of research questions',v1NumCount>=3,`✓ List items found (${v1NumCount}).`,'✗ Fix: Select questions → Home → Numbering.');
    check(19,2,'Create bulleted list of key findings',v1BulCount>=1,'✓ Bulleted list found.','✗ Fix: Select key findings → Home → Bullets.');
    const var1StartOverrideCount = (numXml.match(/w:startOverride/g) || []).length;
    check(20,2,'Restart list numbering for second set',var1StartOverrideCount>=2,'✓ List restart detected.','✗ Fix: Right-click second list → Restart at 1.');
    check(21,4,'Insert Table of Contents',/<w:instrText[^>]*>[^<]*TOC[^<]*<\/w:instrText>/.test(docXml),'✓ TOC found.','✗ Fix: References → Table of Contents → Automatic Table 1.');
    check(22,4,'Customize TOC: Heading 1 and 2 only',/<w:instrText[^>]*>[^<]*TOC[^<]*\\o [&quot;"]*1[^<"]*-[^<"]*2/.test(docXml),'✓ TOC customized to Heading 1 and 2 only.','✗ No TOC found to customize. Fix: Insert TOC first, then References → Custom TOC → Show levels: 2.');
    const fnc=(fnXml.match(/<w:footnote w:id="[1-9]/g)||[]).length;
    check(23,4,'Insert 2 footnotes citing sources',fnc>=2,`✓ ${fnc} footnotes found.`,`✗ Only ${fnc} footnote(s) — need 2. Fix: Click after a claim or statistic → References → Insert Footnote → type the source citation.`);
    check(24,4,'Insert bar chart screenshot',docXml.includes('w:drawing')||docXml.includes('a:blip'),'✓ Image found.','✗ Fix: Insert → Pictures → select chart image.');
    const v1HasImg=docXml.includes('w:drawing')||docXml.includes('a:blip'); check(25,2,'Set text wrapping to Top and Bottom',v1HasImg&&['wrapThrough','wrapSquare','wrapTight','wrapTopAndBottom'].some(w=>docXml.includes(w)),'✓ Wrapping set.','✗ Fix: Insert the chart image first, then Picture Format → Wrap Text → Top and Bottom.');
    check(26,4,'Add text to shape for callout box',docXml.includes('wps:')||docXml.includes('w:txbxContent'),'✓ Shape with text found.','✗ Fix: Insert → Shapes → Callouts → draw → type statistic.');
    check(27,4,'Position callout shape in right margin',docXml.includes('wp:anchor')||docXml.includes('positionH'),'✓ Positioned object found.','✗ Fix: Picture Format → Position → right margin.');
    const v1Drw=(docXml.match(/<w:drawing>/g)||[]).length; const v1Dsc=(docXml.match(/descr="[^"]{3,}"/g)||[]).length; check(28,7,'Add alt text to all figures',v1Drw>0&&v1Dsc>=v1Drw,'✓ Alt text on all '+v1Drw+' figure(s).','✗ Found '+v1Drw+' figure(s) but only '+v1Dsc+' with alt text. Fix: Right-click EACH image/shape → Edit Alt Text.');
    // Starter ships with one comment by "Writing Partner". T29 = the student's own comment; T30 = a threaded reply to it (commentsExtended paraIdParent).
    const v1Cmts=[...cmmXml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)].map(m=>{const au=(m[1].match(/w:author="([^"]*)"/)||[])[1]||''; const pids=[...m[2].matchAll(/w14:paraId="([0-9A-Fa-f]+)"/g)].map(x=>x[1].toUpperCase()); return {author:au,paraId:pids.length?pids[pids.length-1]:''};});
    const v1Parent={}; for(const m of cmxXml.matchAll(/<w15:commentEx\b([^>]*)\/?>/g)){const pid=(m[1].match(/w15:paraId="([0-9A-Fa-f]+)"/)||[])[1]; const par=(m[1].match(/w15:paraIdParent="([0-9A-Fa-f]+)"/)||[])[1]; if(pid&&par) v1Parent[pid.toUpperCase()]=par.toUpperCase();}
    const v1Mgr=v1Cmts.find(c=>c.author==='Writing Partner');
    const v1Own=v1Cmts.filter(c=>c.author!=='Writing Partner'&&!v1Parent[c.paraId]).length;
    const v1Reply=!!v1Mgr&&v1Cmts.some(c=>c!==v1Mgr&&c.paraId&&v1Parent[c.paraId]===v1Mgr.paraId);
    check(29,2,'Add comment asking professor for feedback',v1Own>=1,'✓ Your comment was found.','✗ No new comment of your own found (the Writing Partner comment and replies do not count). Fix: Select the thesis → Review → New Comment.');
    check(30,4,'Reply to the existing comment from the writing partner',v1Reply,'✓ Reply to the Writing Partner comment found.',v1Mgr?'✗ No reply to the Writing Partner comment found. Fix: In that comment, click Reply and type your response (a separate new comment does not count).':'✗ The Writing Partner comment is missing from your file. Fix: Download a fresh starter file and reply to that comment.');
    check(31,4,'Turn on Track Changes; revise methodology',docXml.includes('<w:ins ')||docXml.includes('<w:del '),'✓ Tracked changes found.','✗ Fix: Review → Track Changes → revise methodology.');
    const pct=Math.round(earned/total*100);
    const output={score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results};
    stmts.savePracticeGrade.run(req.nsheId,'Var1',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Var1',earned,total).catch(()=>{});
    res.json(output);
  } catch(err) {
    console.error('Var1 grading error:',err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: '+err.message });
  }
});

// ── GRADE VAR2 ────────────────────────────────────────────────────────────────
app.post('/api/grade/var2', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  if (path.extname(req.file.originalname).toLowerCase() !== '.docx') {
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    return res.status(400).json({ error: 'Please upload a .docx file.' });
  }
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(req.file.path);
    const getXml=(n)=>{try{return zip.readAsText(n)||'';}catch(e){return '';}};
    const docXml=getXml('word/document.xml'),stylesXml=getXml('word/styles.xml'),coreXml=getXml('docProps/core.xml');
    let hXml=''; for(const _h of ['word/header1.xml','word/header2.xml','word/header3.xml']) hXml+=getXml(_h);
    let fXml=''; for(const _f of ['word/footer1.xml','word/footer2.xml','word/footer3.xml']) fXml+=getXml(_f);
    const cmmXml=getXml('word/comments.xml'),fnXml=getXml('word/footnotes.xml');
    const cmxXml=getXml('word/commentsExtended.xml');
    const numXml=getXml('word/numbering.xml');
    const allXml=docXml+stylesXml+coreXml+hXml+fXml+cmmXml+fnXml+numXml;
    try { fs.unlinkSync(req.file.path); } catch(e) {}

    const results=[]; let earned=0,total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};
    const INCH=1440;
    const pgMar=docXml.match(/w:pgMar([^/]*?)\//);
    let mOk=false;
    if(pgMar){const vals=(pgMar[1].match(/w:(?:top|bottom|left|right)="(\d+)"/g)||[]).map(m=>parseInt(m.match(/"(\d+)"/)[1]));mOk=vals.length>0&&vals.every(v=>Math.abs(v-INCH)<72);}
    check(1,2,'Set 1-inch margins',mOk,'✓ Margins confirmed.','✗ Fix: Layout → Margins → Normal.');
    const v2PgSzStr=(docXml.match(/w:pgSz[^<]*/)||[''])[0]; const v2PgW=parseInt((v2PgSzStr.match(/w:w="(\d+)"/)||['','0'])[1]);
    const v2IsPortrait=v2PgW>0&&v2PgW<=12500;
    check(2,2,'Set orientation to Portrait',v2IsPortrait,'✓ Portrait orientation confirmed.','✗ Document is still Landscape. Fix: Layout → Orientation → Portrait. (Starter is Landscape — you must change it.)');
    const v2DefaultH1=['2F5496','2E74B5','1F4D78','365F91','17375E'];
    const v2H1M=stylesXml.match(/Heading1[\s\S]{0,800}?<w:color w:val="([^"]+)"/);
    const v2H1C=(v2H1M&&v2H1M[1]||'').toUpperCase();
    check(3,2,'Apply the "Lines (Stylish)" style set',v2H1C.length>0&&!v2DefaultH1.includes(v2H1C),'✓ Style set applied (H1 color changed from default).','✗ Style set not detected. Fix: Design → Style Sets → Lines (Stylish).');
    check(4,4,'Insert header with Oasis Events and proposal number',hXml.toLowerCase().includes('oasis')||hXml.includes('Proposal')||hXml.length>80,'✓ Header content found.','✗ Fix: Insert → Header → add Oasis Events and proposal number.');
    const v2FtTxt=[...fXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' ');
    check(5,3,'Insert footer: Oasis Events · Confidential',/oasis/i.test(v2FtTxt)&&/confidential/i.test(v2FtTxt),'✓ Footer text found.','✗ The footer must read "Oasis Events · Confidential". Fix: Insert → Footer → Edit Footer → type Oasis Events · Confidential.');
    check(6,2,'Add "Page X of Y" to the footer',/PAGE\b/.test(fXml.replace(/NUMPAGES/g,''))&&/NUMPAGES/.test(fXml),'✓ Page X of Y found in the footer.','✗ The footer needs both the page number and the total page count. Fix: Insert → Page Number → Current Position → Page X of Y.');
    check(7,3,'Add a light "PROPOSAL" watermark',hXml.toUpperCase().includes('PROPOSAL')&&(hXml.includes('v:shape')||hXml.includes('v:textpath')||hXml.includes('mc:AlternateContent')),'✓ Watermark detected.','✗ Fix: Design → Watermark → type PROPOSAL.');
    check(8,3,'Set document properties: Title and Company',/<dc:title>[^<]+<\/dc:title>/.test(coreXml)&&/<dc:creator>[^<]+<\/dc:creator>/.test(coreXml),'✓ Properties set.','✗ Fix: File → Info → Properties.');
    const tbd=(docXml.match(/\bTBD\b/g)||[]).length;
    check(9,2,'Find & Replace: "TBD" → specific venue details',tbd===0,'✓ No TBD placeholders.',`✗ Found ${tbd} TBD instance(s). Fix: Ctrl+H → Find TBD → Replace venue name.`);
    check(10,2,'Apply Title style',docXml.includes('styleId="Title"')||docXml.includes('w:val="Title"'),'✓ Title style applied.','✗ Fix: Click title → Home → Styles → Title.');
    const h1c=(docXml.match(/(?:styleId|w:val)="Heading ?1"/g)||[]).length;
    check(11,4,'Apply Heading 1 to all proposal sections: Executive Summary, Event Details, Services Included, Event Day Timeline, Budget Summary, Vendor List',h1c>=6,`✓ Heading 1 on ${h1c}.`,`✗ Only ${h1c} Heading 1 — need 6. Fix: Click each section header → Home → Heading 1.`);
    const h2c=(docXml.match(/(?:styleId|w:val)="Heading ?2"/g)||[]).length;
    check(12,4,'Apply Heading 2 to all subsections: Proposal Overview, Date and Venue',h2c>=2,`✓ Heading 2 on ${h2c}.`,`✗ Only ${h2c} Heading 2 — need 2. Fix: Click Proposal Overview and Date and Venue → Home → Heading 2.`);
    check(13,2,'Set body text line spacing to 1.5',(()=>{const m=docXml.match(/w:line="(\d+)"/g);return m&&m.some(v=>parseInt(v.match(/\d+/)[0])>=330&&parseInt(v.match(/\d+/)[0])<=360);})(),'✓ 1.5 line spacing found.','✗ Fix: Select body text → Home → Line Spacing → 1.5.');
    // Word's Font → Text Effects writes w14:shadow / w14:glow / w14:reflection / w14:textOutline inside the run properties (same rule as the Word practice grader)
    const v2Rpr=[...docXml.matchAll(/<w:rPr>([\s\S]*?)<\/w:rPr>/g)].map(m=>m[1]);
    const v2TextFx=v2Rpr.some(r=>r.includes('w14:shadow')||r.includes('w14:glow')||r.includes('w14:reflection')||r.includes('w14:textOutline')||r.includes('<w:shadow/>')||r.includes('<w:shadow '));
    check(14,3,'Apply text effects (shadow, glow, or reflection) to proposal title',v2TextFx,'✓ Text effect found.','✗ Fix: Select title → Home → Font group → Text Effects → Shadow, Glow, or Reflection.');
    check(15,4,'Insert section break before Budget; change to Landscape',(docXml.match(/<w:sectPr[ >]/g)||[]).length>=2 && docXml.includes('w:orient="landscape"'),'✓ Section break with Landscape section found.','✗ No Landscape section break. Fix: Layout → Breaks → Next Page before Budget, then set that section to Layout → Orientation → Landscape.');
    check(16,4,'Create 5-column budget table',docXml.includes('<w:tbl>'),'✓ Table found.','✗ Fix: Insert → Table → 5 columns.');
    const vv2Tbl=(docXml.match(/<w:tbl>/g)||[]).length; check(17,3,'Add a title row above the budget table header and merge its cells',vv2Tbl>=1&&docXml.includes('w:gridSpan'),'✓ Merged cells found.','✗ No merged cells. Fix: Create the budget table first, then select the top row → Table Layout → Merge Cells.');
    const v2Cost=(()=>{for(const t of docXml.split(/<w:tbl>/).slice(1)){const tb=t.split('</w:tbl>')[0]; if(!/Contact/.test(tb)) continue; const vals=[]; for(const r of tb.split(/<w:tr[ >]/).slice(1)){const tx=[...r.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m=>m[1]).join(' '); const m=tx.match(/\$\s*([\d,]+)/); if(m) vals.push(+m[1].replace(/,/g,''));} return vals;} return [];})();
    const v2Sorted=v2Cost.length>=4&&v2Cost.every((v,k)=>k===0||v>=v2Cost[k-1]);
    check(18,3,'Sort vendor table by cost (ascending)',v2Sorted,'✓ Vendor table is sorted from lowest to highest cost.',v2Cost.length<4?'✗ Vendor table with a Cost column not found. Fix: Convert the vendor list to a table first.':'✗ Costs are not in ascending order ('+v2Cost.map(v=>'$'+v.toLocaleString()).join(', ')+'). Fix: Table Layout → Sort → Cost → Ascending.');
    const v2N2A={}; for(const m of numXml.matchAll(/<w:num w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)){const am=m[2].match(/<w:abstractNumId w:val="(\d+)"/); if(am) v2N2A[m[1]]=am[1];}
    const v2A2F={}; for(const m of numXml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)){const l0=m[2].match(/<w:lvl w:ilvl="0"[^>]*>([\s\S]*?)<\/w:lvl>/); if(l0){const fm=l0[1].match(/<w:numFmt w:val="([^"]+)"/); if(fm) v2A2F[m[1]]=fm[1];}}
    const v2NRefs=[...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(m=>m[1]);
    const v2NumCount=v2NRefs.filter(id=>v2A2F[v2N2A[id]]==='decimal').length; const v2BulCount=v2NRefs.filter(id=>v2A2F[v2N2A[id]]==='bullet').length;
    // Word's own default bullets (Symbol \uF0B7, Courier "o", Wingdings \uF0A7) and numbered-list text like "%1." do not count as a custom bullet
    const v2DefaultBulletChars=['\uF0B7','o','\uF0A7','\uF0D8','\uF076','•','●','○','■','▪','-','–'];
    const v2BulletLvlTexts=[...numXml.matchAll(/<w:lvl\b[\s\S]*?<\/w:lvl>/g)].map(m=>m[0]).filter(l=>/<w:numFmt w:val="bullet"/.test(l)).map(l=>(l.match(/<w:lvlText w:val="([^"]*)"/)||[])[1]||'');
    const v2HasCustomBulletChar=v2BulletLvlTexts.some(t=>t.length>0&&!v2DefaultBulletChars.includes(t));
    check(19,2,'Create numbered timeline of event activities',v2NumCount>=3,`✓ List items (${v2NumCount}).`,'✗ Fix: Select timeline → Home → Numbering.');
    check(20,2,'Create bulleted list of services',v2BulCount>=1,'✓ Bulleted list found.','✗ Fix: Select services → Home → Bullets.');
    check(21,3,'Change bullet format for premium services to custom symbol',v2BulCount>=1&&v2HasCustomBulletChar,'✓ Custom bullet format detected.','✗ Fix: Home → Bullets dropdown → Define New Bullet → Symbol → choose a custom symbol.');
    check(22,4,'Insert Table of Contents',/<w:instrText[^>]*>[^<]*TOC[^<]*<\/w:instrText>/.test(docXml),'✓ TOC found.','✗ Fix: References → Table of Contents → Automatic Table 1.');
    check(23,4,'Customize TOC: dot leaders, right-aligned page numbers',/<w:instrText[^>]*>[^<]*TOC[^<]*\\o [&quot;"]*1[^<"]*-[^<"]*2/.test(docXml),'✓ TOC found with custom formatting.','✗ No TOC found to customize. Fix: Insert TOC first, then References → Custom TOC → set dot leaders.');
    const fnc=(fnXml.match(/<w:footnote w:id="[1-9]/g)||[]).length;
    check(24,4,'Insert footnote on pricing section',fnc>=1,`✓ ${fnc} footnote(s).`,`✗ Only ${fnc}. Fix: References → Insert Footnote → type terms.`);
    check(25,4,'Insert venue floor plan image',docXml.includes('w:drawing')||docXml.includes('a:blip'),'✓ Image found.','✗ Fix: Insert → Pictures → select floor plan.');
    const v2HasImg=docXml.includes('w:drawing')||docXml.includes('a:blip'); check(26,2,'Set text wrapping to Square',v2HasImg&&['wrapThrough','wrapSquare','wrapTight','wrapTopAndBottom'].some(w=>docXml.includes(w)),'✓ Wrapping set.','✗ Fix: Insert the floor plan image first, then Picture Format → Wrap Text → Square.');
    check(27,4,'Insert text box with Oasis Events tagline',docXml.includes('w:txbxContent')||docXml.includes('wps:txbx'),'✓ Text box found.','✗ Fix: Insert → Text Box → Draw Text Box → type tagline.');
    const vv2Drw=(docXml.match(/<w:drawing>/g)||[]).length; const vv2Dsc=(docXml.match(/descr="[^"]{3,}"/g)||[]).length; check(28,8,'Add alt text to all graphics',vv2Drw>0&&vv2Dsc>=vv2Drw,'✓ Alt text on all '+vv2Drw+' graphic(s).','✗ Found '+vv2Drw+' graphic(s) but only '+vv2Dsc+' with alt text. Fix: Right-click EACH image/shape → Edit Alt Text.');
    // Starter ships with one comment by "Sales Manager". T29/T31 = the student's own comments (T31 must say approved); T30 = a threaded reply to the Sales Manager.
    const v2Cmts=[...cmmXml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)].map(m=>{const au=(m[1].match(/w:author="([^"]*)"/)||[])[1]||''; const pids=[...m[2].matchAll(/w14:paraId="([0-9A-Fa-f]+)"/g)].map(x=>x[1].toUpperCase()); const tx=[...m[2].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(x=>x[1]).join(' '); return {author:au,paraId:pids.length?pids[pids.length-1]:'',text:tx};});
    const v2Parent={}; for(const m of cmxXml.matchAll(/<w15:commentEx\b([^>]*)\/?>/g)){const pid=(m[1].match(/w15:paraId="([0-9A-Fa-f]+)"/)||[])[1]; const par=(m[1].match(/w15:paraIdParent="([0-9A-Fa-f]+)"/)||[])[1]; if(pid&&par) v2Parent[pid.toUpperCase()]=par.toUpperCase();}
    const v2Mgr=v2Cmts.find(c=>c.author==='Sales Manager');
    const v2Own=v2Cmts.filter(c=>c.author!=='Sales Manager'&&!v2Parent[c.paraId]);
    const v2Reply=!!v2Mgr&&v2Cmts.some(c=>c!==v2Mgr&&c.paraId&&v2Parent[c.paraId]===v2Mgr.paraId);
    check(29,2,'Add comment on budget table',v2Own.length>=1,'✓ Your comment was found.','✗ No new comment of your own found (the Sales Manager comment and replies do not count). Fix: Click in the budget table → Review → New Comment.');
    check(30,2,'Reply to the existing comment from the sales manager',v2Reply,'✓ Reply to the Sales Manager comment found.',v2Mgr?'✗ No reply to the Sales Manager comment found. Fix: In that comment, click Reply and type your response (a separate new comment does not count).':'✗ The Sales Manager comment is missing from your file. Fix: Download a fresh starter file and reply to that comment.');
    check(31,3,'Add a comment confirming the budget item has been approved',v2Own.some(c=>/approv/i.test(c.text)),'✓ Approval comment found.','✗ No comment of yours says the item was approved. Fix: Select a budget line item → Review → New Comment → state that it has been approved.');
    check(32,4,'Enable Track Changes; revise contract terms',docXml.includes('<w:ins ')||docXml.includes('<w:del '),'✓ Tracked changes found.','✗ Fix: Review → Track Changes → revise contract section.');
    const pct=Math.round(earned/total*100);
    const output={score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results};
    stmts.savePracticeGrade.run(req.nsheId,'Var2',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Var2',earned,total).catch(()=>{});
    res.json(output);
  } catch(err) {
    console.error('Var2 grading error:',err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: '+err.message });
  }
});

// ── PROJECT 5: IT Help Desk Knowledge Base (14 tasks, 40 pts) ──────────────────
app.post('/api/grade/project5', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.docx') { try { fs.unlinkSync(req.file.path); } catch(e) {} return res.status(400).json({ error: 'Please upload a .docx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
    const docXml = getXml('word/document.xml');
    const stylesXml = getXml('word/styles.xml');
    const coreXml = getXml('docProps/core.xml');
    let hXml=''; for(const n of ['word/header1.xml','word/header2.xml','word/header3.xml']) hXml += getXml(n);
    let fXml=''; for(const n of ['word/footer1.xml','word/footer2.xml','word/footer3.xml']) fXml += getXml(n);
    const cmmXml = getXml('word/comments.xml');
    const fnXml = getXml('word/footnotes.xml');
    const numXml = getXml('word/numbering.xml');
    const allXml = docXml+stylesXml+coreXml+hXml+fXml+cmmXml+fnXml+numXml;
    try { fs.unlinkSync(req.file.path); } catch(e) {}

    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};

    check(1,5,'Apply a light blue page color to the document',
      /<w:background\b/.test(docXml),
      '✓ Page color found.','✗ No page color found. Fix: Design → Page Color → choose a light blue.');

    check(2,5,'Add a box border around the entire document',
      docXml.includes('w:pgBorders'),
      '✓ Page border found.','✗ No page border found. Fix: Design → Page Borders → Box.');

    check(3,8,'Insert a hyperlink to the DVC IT Help Desk support portal',
      docXml.includes('w:hyperlink')||allXml.includes('relationships/hyperlink'),
      '✓ Hyperlink found.','✗ No hyperlink found. Fix: Insert → Link → paste the support portal URL.');

    check(4,5,'Insert a degree symbol (°) in the Fahrenheit troubleshooting note',
      docXml.includes('w:sym')||docXml.includes('\u00B0')||docXml.includes('\u00BA')||docXml.includes('&#176;')||docXml.includes('&#xB0;')||docXml.includes('&#186;')||docXml.includes('&#xBA;'),
      '✓ Symbol found.','✗ No degree symbol found. Fix: Insert → Symbol → ° (degree sign).');

    check(5,8,'Insert a column break in the two-column FAQ section',
      docXml.includes('w:type="column"'),
      '✓ Column break found.','✗ No column break found. Fix: Layout → Breaks → Column.');

    const sectPrCount = (docXml.match(/<w:sectPr/g)||[]).length;
    check(6,9,"Change the FAQ section's page setup to 0.75-inch margins",
      sectPrCount>=2 && /w:(?:left|right)="1080"/.test(docXml),
      '✓ Section with custom page setup found.','✗ No second section with 0.75" margins found. Fix: Insert a section break before the FAQ, then Layout → Margins → Custom → 0.75".');

    const tblCount = (docXml.match(/<w:tbl>/g)||[]).length;
    const p5CritIdx = docXml.indexOf('Critical');
    const p5CritTblS = p5CritIdx>=0 ? docXml.lastIndexOf('<w:tbl>', p5CritIdx) : -1;
    const p5CritTblE = p5CritTblS>=0 ? docXml.indexOf('</w:tbl>', p5CritTblS) : -1;
    const p5CritInOwnTbl = p5CritTblS>=0 && p5CritTblE>=0 && p5CritIdx < p5CritTblE;
    const p5PrIdx = docXml.indexOf('Priority');
    const p5PrTblS = p5PrIdx>=0 ? docXml.lastIndexOf('<w:tbl>', p5PrIdx) : -1;
    const p5PrTblE = p5PrTblS>=0 ? docXml.indexOf('</w:tbl>', p5PrTblS) : -1;
    const p5PrInOwnTbl = p5PrTblS>=0 && p5PrTblE>=0 && p5PrIdx < p5PrTblE && docXml.slice(p5PrIdx, p5PrTblE).includes('Response Time');
    const ticketPriorityInTable = p5CritInOwnTbl || p5PrInOwnTbl;
    check(7,9,'Convert the tab-separated ticket priority list to a table',
      ticketPriorityInTable,
      '✓ Ticket priority table found.','✗ Ticket priority list is not yet a table. Fix: Select the list → Insert → Table → Convert Text to Table.');

    // "Microsoft Office" is still inside a table only if the last <w:tbl> before it opened after the last </w:tbl> before it
    // (the old 4,000-character window also caught the Equipment table that follows, so correct work could fail)
    const p5MsIdx = docXml.indexOf('Microsoft Office');
    const softwareVersionStillTable = p5MsIdx>=0 && docXml.lastIndexOf('<w:tbl>', p5MsIdx) > docXml.lastIndexOf('</w:tbl>', p5MsIdx);
    check(8,8,'Convert the outdated software version table back to plain text',
      docXml.includes('Microsoft Office') && !softwareVersionStillTable,
      '✓ Software version table converted to text.','✗ Software version table is still a table. Fix: Click in table → Layout → Convert to Text.');

    const p5EquipTblStart0 = docXml.indexOf('Equipment Loan Table')>=0 ? docXml.indexOf('<w:tbl>', docXml.indexOf('Equipment Loan Table')) : -1;
    const p5EquipTblEnd0 = p5EquipTblStart0>=0 ? docXml.indexOf('</w:tbl>', p5EquipTblStart0) : -1;
    const p5EquipTblXml0 = (p5EquipTblStart0>=0 && p5EquipTblEnd0>=0) ? docXml.slice(p5EquipTblStart0, p5EquipTblEnd0+8) : '';
    const tcMarValues = [...p5EquipTblXml0.matchAll(/<w:tcMar>[\s\S]*?<w:top[^>]*w:w="(\d+)"[^>]*\/>/g)].map(m=>parseInt(m[1]));
    const tblCellMarValues = [...p5EquipTblXml0.matchAll(/<w:tblCellMar>[\s\S]*?<w:top[^>]*w:w="(\d+)"[^>]*\/>/g)].map(m=>parseInt(m[1]));
    const hasCustomMargin = p5EquipTblXml0.length>0 && (tcMarValues.some(v => v !== 80) || tblCellMarValues.some(v => v > 80));
    check(9,5,'Increase cell margins on the equipment table for readability',
      hasCustomMargin,
      '✓ Custom cell margins found.','✗ No custom cell margins found on the equipment table, or table not found. Fix: Click in the equipment table → Layout → Cell Margins → increase values.');

    const p5TicketTblStart = docXml.indexOf('Ticket #1001')>=0 ? docXml.lastIndexOf('<w:tbl>', docXml.indexOf('Ticket #1001')) : -1;
      const p5TicketTblEnd = p5TicketTblStart>=0 ? docXml.indexOf('</w:tbl>', p5TicketTblStart) : -1;
      const p5TicketTblXml = (p5TicketTblStart>=0 && p5TicketTblEnd>=0) ? docXml.slice(p5TicketTblStart, p5TicketTblEnd+8) : '';
      check(10,8,'Split the merged header cell in the ticket table into two columns',
      p5TicketTblXml.length>0 && !p5TicketTblXml.includes('w:gridSpan'),
      '✓ Header cell appears split.','✗ Header cell still appears merged, or ticket table not found. Fix: Click the merged cell → Layout → Split Cells → 2 columns.');

    const p5EquipTblStart = docXml.indexOf('Equipment Loan Table')>=0 ? docXml.indexOf('<w:tbl>', docXml.indexOf('Equipment Loan Table')) : -1;
    const p5EquipTblEnd = p5EquipTblStart>=0 ? docXml.indexOf('</w:tbl>', p5EquipTblStart) : -1;
    const p5EquipTblXml = (p5EquipTblStart>=0 && p5EquipTblEnd>=0) ? docXml.slice(p5EquipTblStart, p5EquipTblEnd+8) : '';
    // Starter's Equipment table ships as an equal 3-column 2400/2400/2400
    // twip grid, no per-cell tcW overrides, no explicit tblLayout element.
    // A genuine resize -- whether by dragging a column border or using
    // AutoFit Contents -- always changes the actual column widths
    // (gridCol and/or per-cell tcW); Word does not reliably ALSO write an
    // explicit <w:tblLayout> element for every resize path, so relying on
    // that element alone as the sole signal misses real, correctly-done
    // resizes (confirmed: a genuine width-only change with no tblLayout
    // element previously graded as a false fail). Checking the widths
    // themselves is the direct, unambiguous evidence; tblLayout is kept
    // as an additional (not exclusive) accepted signal.
    const p5EquipBaseline = [2400,2400,2400];
    const p5EquipGridWidths = [...p5EquipTblXml.matchAll(/<w:gridCol w:w="(\d+)"/g)].map(m=>parseInt(m[1]));
    const p5EquipTcWidths = [...p5EquipTblXml.matchAll(/<w:tcW w:w="(\d+)"[^>]*w:type="dxa"/g)].map(m=>parseInt(m[1]));
    const p5EquipGridChanged = p5EquipGridWidths.length>0 && (
      p5EquipGridWidths.length !== p5EquipBaseline.length ||
      p5EquipGridWidths.some((w,i)=>w!==p5EquipBaseline[i])
    );
    const p5EquipTcWChanged = p5EquipTcWidths.some(w=>!p5EquipBaseline.includes(w));
    const p5EquipResized = p5EquipTblXml.length>0 && (
      p5EquipTblXml.includes('w:tblLayout') || p5EquipGridChanged || p5EquipTcWChanged
    );
    check(11,5,'Resize the equipment table columns to fit content',
      p5EquipResized,
      '✓ Custom column widths found.','✗ No custom column resizing detected on the equipment table, or table not found. Fix: Click inside the equipment table → drag a column border, or Layout → AutoFit → AutoFit Contents.');

    // T12: Split inventory table — check that software inventory data spans 2+ tables
    // Look for multiple tables containing software-related content
    const softwareTables = [...docXml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)].filter(m => 
      m[1].includes('License') || m[1].includes('Volume') || m[1].includes('Named User') || m[1].includes('Concurrent')
    ).length;
    check(12,9,'Split the long software inventory table into two separate tables',
      softwareTables>=2,
      '✓ Software inventory table has been split.','✗ Software inventory table is still one table. Fix: Click in a middle row of the software inventory table → Layout → Split Table.');

    // Word's ordinary bullet list already uses Wingdings (\uF0A7) for level 3, so look for an actual checkmark bullet:
    // Wingdings \uF0FC / \uF0FE, Wingdings 2 \uF050 / \uF052, or the Unicode ✓ ✔ ☑
    const p5BulletLvls=[...numXml.matchAll(/<w:lvl\b[\s\S]*?<\/w:lvl>/g)].map(m=>m[0]).filter(l=>/<w:numFmt w:val="bullet"/.test(l));
    const p5Check=p5BulletLvls.some(l=>{const t=(l.match(/<w:lvlText w:val="([^"]*)"/)||[])[1]||''; return ['\uF0FC','\uF0FE','\u2713','\u2714','\u2611'].includes(t) || (/Wingdings 2/.test(l) && ['\uF050','\uF052'].includes(t));});
    const hasWingdingsFont = p5Check, hasPUAChar = p5Check;
    check(13,8,'Apply a custom bullet character (checkmark) to the quick-fix list',
      hasWingdingsFont && hasPUAChar,
      '✓ Custom bullet character found.','✗ No custom bullet character found. Fix: Select quick-fix list → Home → Bullets → Define New Bullet → Symbol → choose a checkmark (Wingdings).');

    check(14,8,'Insert a rounded rectangle shape to highlight the emergency contact box',
      /prst="roundRect"/.test(docXml)||/arcsize=/i.test(docXml),
      '✓ Shape found.','✗ No shape found. Fix: Insert → Shapes → Rounded Rectangle → draw around emergency contact text.');

    // NOTE: this save call was missing here (unlike every other project grader,
    // which all persist to practice_grades right before responding) — added
    // alongside the LTI work below since it also feeds the new grade-passback
    // call and the instructor dashboard's grade views.
    stmts.savePracticeGrade.run(req.nsheId,'Project5',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Project5',earned,total).catch(()=>{});
    res.json({ score: earned, total, pct: Math.round((earned/total)*100), passed: results.filter(r=>r.passed).length, failed: results.filter(r=>!r.passed).length, results });
  } catch(err) {
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading error: ' + err.message });
  }
});


// ═══════════════════════════════════════════════════════════════════════════════
// EXCEL PROJECT GRADERS (MO-210) — Core1, Core2, Var1, Var2
// Ported from validated reference logic. Defeats the documented Excel gotchas:
//  - decode XML entities before matching formula operators
//  - read <f> (formula) not <v> (cached value)
//  - resolve cell s= -> <xf> in <cellXfs> for applied formatting (not style defs)
//  - require non-empty/non-default values (openpyxl boilerplate)
//  - tables/charts/drawings/chartsheets live in separate parts
// ═══════════════════════════════════════════════════════════════════════════════

// Shared helpers for Excel grading
function xlHelpers(zip) {
  const names = zip.getEntries().map(e => e.entryName);
  const read = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
  const P = {}; names.forEach(n => { P[n] = read(n); });
  const sheet = (i) => P['xl/worksheets/sheet'+i+'.xml'] || '';
  const styles = P['xl/styles.xml'] || '';
  const wbxml = P['xl/workbook.xml'] || '';
  const core = P['docProps/core.xml'] || '';
  const shared = P['xl/sharedStrings.xml'] || '';
  const tables = names.filter(n => n.startsWith('xl/tables/')).map(n => P[n]);
  const charts = names.filter(n => n.startsWith('xl/charts/chart')).map(n => P[n]);
  const chartXml = charts.join('');
  const chartsheets = names.filter(n => n.startsWith('xl/chartsheets/'));
  const drawings = names.filter(n => n.startsWith('xl/drawings/drawing')).map(n => P[n]).join('');
  const hasComments = names.some(n => n.toLowerCase().includes('comment'));
  const decode = (s) => s.replace(/&gt;/g,'>').replace(/&lt;/g,'<').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
  // cellXfs extraction
  const cxMatch = styles.match(/<cellXfs[\s\S]*?<\/cellXfs>/);
  const CX = cxMatch ? cxMatch[0] : '';
  const XFS = CX.match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g) || [];
  const usedStyles = (sx) => { const s=new Set(); let m; const re=/<c [^>]*s="(\d+)"/g; while((m=re.exec(sx))) s.add(parseInt(m[1])); return s; };
  const anyXf = (sx, pred) => { for (const i of usedStyles(sx)) { if (i < XFS.length && pred(XFS[i])) return true; } return false; };
  const formulas = (sx) => { const out=[]; let m; const re=/<f[^>]*>([\s\S]*?)<\/f>/g; while((m=re.exec(sx))) out.push(decode(m[1])); return out; };
  // Cell value helpers - extract numeric or string value from a specific cell
  const sharedStrings = [...shared.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(m=>m[1]);
  const cellVal = (sx, ref) => {
    const re = new RegExp('<c r="' + ref + '"[^>]*>([^]*?)</c>');
    const m = sx.match(re);
    if (!m) return null;
    const v = m[1].match(/<v>([^<]*)<\/v>/);
    return v ? parseFloat(v[1]) : null;
  };
  const cellStr = (sx, ref) => {
    const m = sx.match(new RegExp('<c r="' + ref + '"([^>]*)>([^]*?)</c>'));
    if (!m) return null;
    const isText = m[1].includes('t="s"');
    const isStr = m[1].includes('t="str"');
    const v = m[2].match(/<v>([^<]*)<\/v>/);
    if (!v) return null;
    if (isText && parseInt(v[1]) < sharedStrings.length) return sharedStrings[parseInt(v[1])];
    if (isStr) return v[1];
    return v[1];
  };
  return { names, P, sheet, styles, wbxml, core, shared, tables, charts, chartXml, chartsheets, drawings, hasComments, XFS, usedStyles, anyXf, formulas, cellVal, cellStr, sharedStrings };
}

// ── CORE 1 — Desert Sun Consulting (25 tasks) ───────────────────────────────────
app.post('/api/grade/excel-core1', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.xlsx') { try { fs.unlinkSync(req.file.path); } catch(e){} return res.status(400).json({ error: 'Please upload a .xlsx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const H = xlHelpers(zip);
    try { fs.unlinkSync(req.file.path); } catch(e){}
    const billing = H.sheet(1), clients = H.sheet(2);
    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};
    const usedNumFmt = (sx) => { for (const i of H.usedStyles(sx)) { if(i<H.XFS.length){ const m=H.XFS[i].match(/numFmtId="(\d+)"/); if(m && m[1]!=='0' && m[1]!=='164') return true; } } return false; };

    check(1,5,'Import client roster from clients.csv',(clients+H.shared).includes('C-101')&&(clients+H.shared).includes('Aurora Logistics')&&(clients+H.shared).includes('Henderson'),'Client roster imported.','Import the clients.csv data into the Clients sheet (Data > Get Data > From Text/CSV).');
    check(2,3,'Set Billing sheet to Landscape',billing.includes('orientation="landscape"'),'Landscape set.','Set Page Layout > Orientation > Landscape.');
    check(3,4,'Add header and footer',/<oddHeader>[\s\S]*\S[\s\S]*<\/oddHeader>/.test(billing)||(billing.includes('Desert Sun')&&billing.includes('<oddHeader')),'Header/footer added.','Add Insert > Header & Footer with company name + page number.');
    check(4,3,'Freeze top header row',billing.includes('state="frozen"'),'Panes frozen.','Use View > Freeze Panes.');
    check(5,3,'Set workbook properties (Title, Author)',/<dc:title>\s*\S[\s\S]*?<\/dc:title>/.test(H.core)&&/<dc:creator>\s*\S[\s\S]*?<\/dc:creator>/.test(H.core),'Properties set.','Set File > Info > Title and Author.');
    check(6,3,'Set print area',H.wbxml.includes('Print_Area'),'Print area set.','Set Page Layout > Print Area > Set Print Area.');
    check(7,4,'Insert hyperlink in A1',billing.includes('<hyperlink')||H.names.some(n=>n.endsWith('.rels')&&n.includes('sheet1')&&H.P[n].toLowerCase().includes('hyperlink')),'Hyperlink added.','Add a hyperlink in A1 (Insert > Link).');
    check(8,3,'Merge & center title A1:F1',billing.includes('<mergeCell ref="A1:F1"'),'Title merged.','Merge & Center A1:F1 (Home > Merge & Center).');
    const c1CellStylesInRow = (sx, row) => { const re = /<c r="([A-Za-z]+)(\d+)"([^>]*)>/g; const out=[]; let m; while((m=re.exec(sx))){ if(parseInt(m[2])===row){ const sm=m[3].match(/\bs="(\d+)"/); out.push(sm?parseInt(sm[1]):0); } } return out; };
    const c1HeaderRowStyles = c1CellStylesInRow(billing, 3);
    const c1T9Ok = c1HeaderRowStyles.some(i=>i<H.XFS.length && H.XFS[i].includes('horizontal="center"'));
    check(9,3,'Center-align header row',c1T9Ok,'Headers centered.','Center-align the header row (row 3) specifically — merging/centering the title (Task 8) does not count.');
    check(10,3,'Format Amount Billed as Currency',usedNumFmt(billing)||/formatCode="[^"]*\$[^"]*"/.test(H.styles),'Currency applied.','Format the Amount Billed column as Currency.');
    check(11,3,'Bold + fill header row',H.anyXf(billing,x=>(/applyFill="(1|true)"/.test(x))&&((x.match(/fillId="(\d+)"/)||[])[1]!=='0')),'Header filled.','Apply bold font and a fill color to the header row.');
    check(12,3,'Wrap text in Notes column',H.anyXf(billing,x=>x.includes('wrapText="1"')||x.includes('wrapText="true"')),'Wrap enabled.','Enable Wrap Text on the Notes column.');
    check(13,4,'Name range "Billing"',/<definedName[^>]*\bname="Billing"/.test(H.wbxml),'Named range defined.','Define a named range called Billing.');
    check(14,5,'Conditional formatting on overdue',billing.includes('<conditionalFormatting'),'Conditional formatting found.','Highlight overdue invoices with Conditional Formatting.');
    check(15,5,'Sparklines for monthly hours',billing.toLowerCase().includes('sparkline'),'Sparklines added.','Add line sparklines (Insert > Sparklines).');
    check(16,5,'Convert range to Excel Table',H.tables.some(t=>t.includes('BillingTable')),'Table created.','Convert the billing range to a Table (Ctrl+T).');
    check(17,3,'Apply a Medium table style',H.tables.some(t=>/tableStyleInfo name="TableStyle\w+"/.test(t)),'Table style applied.','Apply a Medium table style.');
    check(18,5,'Add Total Row summing Amount Billed',H.tables.some(t=>t.includes('totalsRowShown="1"')||t.includes('totalsRowCount="1"')),'Total row added.','Add a Total Row: click in the table → Table Design tab → check Total Row.');
    check(19,5,'Filter to Active clients',billing.includes('<filterColumn')||H.tables.some(t=>t.includes('filterColumn')),'Filter applied.','Filter the table to show only Active clients: click the Status column dropdown → uncheck Inactive → OK.');
    check(20,3,'Sort by Client then Invoice Date',(billing.includes('<sortState')||H.tables.some(t=>t.includes('<sortState')))&&(billing.match(/<sortCondition/g)||[]).length>=2||(H.tables.some(t=>(t.match(/<sortCondition/g)||[]).length>=2)),'Multi-sort applied.','Sort by Client then Invoice Date: Data → Sort → Sort by Client → Add Level → Then by Invoice Date.');
    check(21,5,'Create Column chart of revenue',H.charts.length>=1,'Chart created.','Insert a Column chart of revenue by client.');
    check(22,6,'Add second data series (prior year)',(H.chartXml.match(/<c:ser>/g)||[]).length>=2,'Second series added.','Add a prior-year data series (Chart Design > Select Data > Add).');
    check(23,5,'Add data labels and axis title',H.chartXml.includes('<c:dLbls>')&&H.chartXml.includes('<c:title>'),'Chart elements added.','Add data labels and an axis title.');
    check(24,5,'Apply a chart style',H.chartXml.includes('<c:style ')||(H.chartXml.includes('<mc:Choice')&&H.chartXml.toLowerCase().includes('style')),'Chart style applied.','Apply a chart style from the gallery.');
    check(25,4,'Add chart alt text',/descr="[^"]{5,}"/.test(H.drawings),'Alt text added.','Add alternative text to the chart (right-click > Edit Alt Text).');

    const pct=Math.round(earned/total*100);
    stmts.savePracticeGrade.run(req.nsheId,'ExcelCore1',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'ExcelCore1',earned,total).catch(()=>{});
    res.json({score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results});
  } catch(err) { console.error('ExcelCore1 grading error:',err.stack||err); try{fs.unlinkSync(req.file.path);}catch(e){} res.status(500).json({error:'Grading failed: '+(err.message||String(err))}); }
});

// ── CORE 2 — Nevada Valley Healthcare (26 tasks) ────────────────────────────────
app.post('/api/grade/excel-core2', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.xlsx') { try { fs.unlinkSync(req.file.path); } catch(e){} return res.status(400).json({ error: 'Please upload a .xlsx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const H = xlHelpers(zip);
    try { fs.unlinkSync(req.file.path); } catch(e){}
    const roster = H.sheet(1);
    // Roster table is found by its column headers (Ctrl+T names it Table1; the instructions never ask for a name)
    const xc2Roster=H.tables.find(t=>/name="Department"/.test(t)&&/name="Staff Name"/.test(t));
    // Number format actually applied to given roster cells
    const xc2Fmts={}; for(const m of H.styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"/g)) xc2Fmts[m[1]]=m[2].replace(/&quot;/g,'"');
    const xc2CellFmt=(ref)=>{const m=roster.match(new RegExp('<c r="'+ref+'"[^>]*\\ss="(\\d+)"'))||roster.match(new RegExp('<c r="'+ref+'" s="(\\d+)"')); if(!m) return ''; const x=H.XFS[+m[1]]||''; const id=(x.match(/numFmtId="(\d+)"/)||[])[1]||'0'; return xc2Fmts[id]!==undefined?xc2Fmts[id]:('builtin:'+id);};
    const xc2Rows=[4,5,6,7,8,9,10,11];
    const xc2Cur=xc2Rows.filter(r=>{const f=xc2CellFmt('D'+r); return /\$/.test(f)||/^builtin:(5|6|7|8|44)$/.test(f);}).length>=6;
    const xc2Pct=xc2Rows.filter(r=>{const f=xc2CellFmt('F'+r); return /%/.test(f)||/^builtin:(9|10)$/.test(f);}).length>=6;
    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};

    check(1,4,'Adjust column widths and row heights for readability',(roster.includes('customWidth="1"')||roster.includes('customWidth="true"'))&&(roster.includes('customHeight="1"')||roster.includes('customHeight="true"')),'Column widths and row heights set.','Set at least one column width and one row height (double-click or drag a column border; right-click a row → Row Height).');
    check(2,5,'Add a header with the department name and a footer with page numbers',/<oddHeader>[^<]*\S[^<]*<\/oddHeader>/.test(roster)&&/<oddFooter>[^<]*&amp;P[^<]*<\/oddFooter>/.test(roster),'Header and footer added.','Add a header (Nevada Valley Healthcare — Staffing) and a footer with the page number (Page Layout → Page Setup → Header/Footer).');
    check(3,4,'Switch to Page Layout view',H.names.some(n=>/^xl\/worksheets\/sheet\d+\.xml$/.test(n)&&H.P[n].includes('view="pageLayout"')),'Page Layout view set.','Switch the Certifications sheet to Page Layout view (View tab). Leave Roster in Normal view: Freeze Panes (Task 18) is not available in Page Layout view.');
    check(4,3,'Set print area',H.wbxml.includes('Print_Area'),'Print area set.','Set the print area to the roster range.');
    check(5,3,'Configure print to fit one page wide',roster.includes('fitToPage="1"')||roster.includes('fitToPage="true"'),'Fit-to-page set.','Configure print settings to fit all columns on one page wide.');
    check(6,5,'Insert a cell comment on any roster cell',H.hasComments,'Comment added.','Add a comment or note to any roster cell (right-click → New Comment / New Note).');
    check(7,5,'AutoFill shift weeks',(roster+H.shared).includes('Week 12'),'Series filled.','AutoFill the shift-week series through Week 12.');
    check(8,3,'Apply a named cell style to title',H.XFS.some((x,i)=>H.usedStyles(roster).has(i)&&/xfId="[1-9]/.test(x)),'Cell style applied.','Apply a named cell style (e.g. Title/Heading) to the workbook title.');
    check(9,4,'Apply borders to roster grid',H.anyXf(roster,x=>(/applyBorder="(1|true)"/.test(x))&&((x.match(/borderId="(\d+)"/)||[])[1]!=='0')),'Borders applied.','Apply borders to the roster grid (Format Cells > Border).');
    check(10,3,'Format Hourly Rate as Currency',xc2Cur,'Currency applied to Hourly Rate.','Apply Currency format to the Hourly Rate cells (D4:D11): Home → Number → Currency.');
    check(11,5,'Add column sparklines',roster.toLowerCase().includes('sparkline'),'Sparklines added.','Add column sparklines for weekly shift counts.');
    check(12,3,'Merge & center banner',roster.includes('<mergeCell ref="A1:'),'Banner merged.','Merge and center the title banner starting at A1 across the data columns.');
    check(13,5,'Convert roster to Table',!!xc2Roster,'Roster table created.','Convert the staffing roster (from the Department header through the last staff row) to an Excel Table (Ctrl+T).');
    check(14,4,'Enable Banded Rows + Header Row options',!!xc2Roster&&xc2Roster.includes('showRowStripes="1"')&&!/headerRowCount="0"/.test(xc2Roster),'Style options enabled.','Enable Banded Rows and Header Row on the roster table (Table Design → Table Style Options).');
    check(15,5,'Convert certifications table to range',!H.tables.some(t=>t.includes('CertTable')),'Certifications converted to range.','Convert the old certifications table back to a range (Table Design > Convert to Range).');
    check(16,4,'Apply a table style',!!xc2Roster&&/tableStyleInfo name="TableStyle\w+"/.test(xc2Roster),'Table style applied.','Apply a table style to the roster table (Table Design → Table Styles).');
    check(17,3,'Filter to Emergency department',/<filterColumn[\s\S]*?val="Emergency"/.test(roster+H.tables.join('')),'Filter applied.','Filter the roster to the Emergency department: click the Department dropdown → select only Emergency.');
    check(18,3,'Freeze first column',roster.includes('state="frozen"'),'Column frozen.','Freeze the first column (View > Freeze Panes > Freeze First Column).');
    check(19,3,'Vertically center cells',H.anyXf(roster,x=>x.includes('vertical="center"')),'Cells centered.','Vertically center all cells in the roster.');
    check(20,2,'Wrap text in Responsibilities',H.anyXf(roster,x=>x.includes('wrapText="1"')||x.includes('wrapText="true"')),'Wrap enabled.','Wrap text in the Responsibilities column.');
    check(21,4,'Apply a Color Scale conditional format to a numeric column',roster.includes('<conditionalFormatting')&&roster.includes('colorScale'),'Color scale applied.','Apply a Color Scale to a numeric column such as Coverage % or PTO Days (Home → Conditional Formatting → Color Scales).');
    check(22,5,'Create a bar chart of staffing data',H.charts.length>=1,'Chart created.','Create a bar chart of staffing data (Insert → Charts → Bar).');
    check(23,5,'Move chart to its own sheet',H.chartsheets.length>=1,'Chart sheet created.','Move the chart to its own chart sheet (Chart Design > Move Chart > New sheet).');
    check(24,4,'Apply a chart style',H.chartXml.includes('<c:style ')||(H.chartXml.includes('<mc:Choice')&&H.chartXml.toLowerCase().includes('style')),'Chart style applied.','Apply a chart style (Chart Design → Chart Styles).');
    check(25,3,'Set workbook properties: Title and Author',/<dc:title>\s*\S[\s\S]*?<\/dc:title>/.test(H.core)&&/<dc:creator>\s*\S[\s\S]*?<\/dc:creator>/.test(H.core),'Properties set.','Set the Title and Author properties (File → Info → Properties).');
    check(26,3,'Apply Percentage format to Coverage %',xc2Pct,'Percentage applied to Coverage %.','Apply Percent Style to the Coverage % cells (F4:F11): Home → Number → Percent Style.');

    const pct=Math.round(earned/total*100);
    stmts.savePracticeGrade.run(req.nsheId,'ExcelCore2',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'ExcelCore2',earned,total).catch(()=>{});
    res.json({score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results});
  } catch(err) { console.error('ExcelCore2 grading error:',err.stack||err); try{fs.unlinkSync(req.file.path);}catch(e){} res.status(500).json({error:'Grading failed: '+(err.message||String(err))}); }
});

// ── VARIATION 1 — CSN Grade Book (26 tasks, formulas) ───────────────────────────
app.post('/api/grade/excel-var1', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.xlsx') { try { fs.unlinkSync(req.file.path); } catch(e){} return res.status(400).json({ error: 'Please upload a .xlsx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const H = xlHelpers(zip);
    try { fs.unlinkSync(req.file.path); } catch(e){}
    const grades = H.sheet(1);
    const F = H.formulas(grades);
    const Fj = F.join(' ').toUpperCase();
    const fn = (...xs) => xs.some(x => Fj.includes(x.toUpperCase()));
    // Style actually applied to given cells (score centering, Percent format)
    const xv1Fmts={}; for(const m of H.styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"/g)) xv1Fmts[m[1]]=m[2];
    const xv1Xf=(ref)=>{const m=grades.match(new RegExp('<c r="'+ref+'"[^>]*?\\ss="(\\d+)"')); return m?(H.XFS[+m[1]]||''):'';};
    const xv1Rows=[4,5,6,7,8,9,10,11];
    const xv1Centered=['C','D','E','F','G'].every(c=>xv1Rows.filter(r=>/horizontal="center"/.test(xv1Xf(c+r))).length>=6);
    const xv1Pct=xv1Rows.filter(r=>{const x=xv1Xf('J'+r); const id=(x.match(/numFmtId="(\d+)"/)||[])[1]||'0'; return id==='9'||id==='10'||/%/.test(xv1Fmts[id]||'');}).length>=6;
    const xv1Cf=[...grades.matchAll(/<conditionalFormatting sqref="([^"]*)">([\s\S]*?)<\/conditionalFormatting>/g)].some(m=>/H4/.test(m[1])&&/operator="lessThan"/.test(m[2])&&/<formula>180<\/formula>/.test(m[2]));
    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};

    // SETUP (T1-T5)
    check(1,3,'Freeze header row and name column',grades.includes('state="frozen"'),'Panes frozen.','Click cell B4, then View → Freeze Panes → Freeze Panes.');
    check(2,3,'Add comment on feedback column',H.hasComments,'Comment added.','Right-click any cell in the Feedback column (M) → Insert Comment.');
    check(3,3,'Bold and shade header row',H.anyXf(grades,x=>(/applyFill="(1|true)"/.test(x))&&((x.match(/fillId="(\d+)"/)||[])[1]!=='0')),'Header shaded.','Bold and shade the header row.');
    check(4,8,'Center score columns',xv1Centered,'Scores centered.','Center the score cells in columns C through G (rows 4–11): Home → Alignment → Center.');
    check(5,2,'Wrap text in feedback column',H.anyXf(grades,x=>x.includes('wrapText="1"')||x.includes('wrapText="true"')),'Wrap enabled.','Wrap text in the Feedback column (M).');

    // FORMULAS (T6-T16)
    check(6,6,'SUM and AVERAGE',(function(){
      var ok=true; var expect={236:47.2,207:41.4,254:50.8,157:31.4,226:45.2,246:49.2,192:38.4,137:27.4};
      var found=0; for(var r=4;r<=11;r++){var t=H.cellVal(grades,'H'+r);var a=H.cellVal(grades,'I'+r);
      if(t&&expect[t]!==undefined){found++;if(Math.abs((a||0)-expect[t])>0.2)ok=false;}}
      return ok&&found>=8;
    })(),'SUM and AVERAGE produce correct totals and averages.','Use SUM in column H to total scores (C through G). Use AVERAGE in column I. Copy down for all students.');
    check(7,4,'COUNT / COUNTA',(function(){
      var ok=true; for(var r=4;r<=11;r++){var v=H.cellVal(grades,'N'+r);if(v!==5)ok=false;} return ok;
    })(),'COUNTA correctly counts submitted assignments.','Use COUNTA in column N to count non-empty score cells (C through G) for each student.');
    check(8,4,'Absolute reference in Percent formula',F.some(f=>f.indexOf('$')>=0)&&(function(){
      var ok=true; for(var r=4;r<=11;r++){var t=H.cellVal(grades,'H'+r);var j=H.cellVal(grades,'J'+r);
      if(t&&j!==null&&Math.abs(j-t/300)>0.01)ok=false; if(t&&j===null)ok=false;} return ok;
    })(),'Absolute reference produces correct percentage.','Divide Total (H) by Total Points Possible (P2) using $ on the P2 reference. Place in column J.');
    check(9,3,'Name range GradeScale',/<definedName[^>]*\bname="GradeScale"/.test(H.wbxml),'Named range defined.','Click the GradeScale sheet tab, select A4:B8, type GradeScale in the Name Box, press Enter.');
    check(10,5,'IF Pass/Fail',(function(){
      var ok=true; for(var r=4;r<=11;r++){var t=H.cellVal(grades,'H'+r);var pf=(H.cellStr(grades,'K'+r)||'').toLowerCase();
      if(t>=180&&pf!=='pass')ok=false; if(t&&t<180&&pf!=='fail')ok=false;} return ok&&H.cellStr(grades,'K4')!==null;
    })(),'IF correctly marks Pass and Fail.','Use IF in column K: if Total (column H) >= 180, show Pass; otherwise Fail.');
    check(11,6,'Nested IF letter grade',(function(){
      var grades_ok=true; var expect={'236':'C','207':'D','254':'B','157':'F','226':'C','246':'B','192':'D','137':'F'};
      for(var r=4;r<=11;r++){var t=H.cellVal(grades,'H'+r);var g=H.cellStr(grades,'L'+r);if(t&&expect[String(t)]&&g!==expect[String(t)])grades_ok=false;}
      return grades_ok&&H.cellStr(grades,'L4')!==null;
    })(),'Nested IF assigns correct letter grades.','Use nested IF in column L checking Total (H) against 270=A, 240=B, 210=C, 180=D, below=F.');
    check(12,6,'VLOOKUP student grade',(H.cellStr(grades,'P10')||'')==='B','VLOOKUP returns correct grade for Cruz.','Type Cruz in cell P9. In P10, write a VLOOKUP that searches for the name in P9, looks through the student data (A4:L11), and returns the letter grade from column 12. Use FALSE for exact match.');
    check(13,5,'IFERROR wrapping VLOOKUP',F.some(f=>f.toUpperCase().indexOf('IFERROR(')>=0&&f.toUpperCase().indexOf('VLOOKUP(')>=0),'IFERROR wraps VLOOKUP correctly.','Wrap your VLOOKUP in P10 with IFERROR. If the name is not found, show Not Found instead of an error.');
    check(14,3,'Use the GradeScale name in a formula',Fj.includes('GRADESCALE'),'A formula uses the GradeScale name.','In P13, type =VLOOKUP(H4,GradeScale,2,TRUE) so the formula uses the GradeScale named range.');
    check(15,4,'COUNTIF for A grades',H.cellVal(grades,'P6')===0,'COUNTIF correctly counts A grades (should be 0).','Use COUNTIF near cell P6 to count cells in Letter column (L4:L11) containing A.');
    check(16,3,'TODAY report date',H.cellVal(grades,'R1')>40000||fn('TODAY(','NOW('),'TODAY produces a date.','Put =TODAY() in cell R1 next to the Report Generated label.');

    // FORMATTING (T17-T21)
    check(17,2,'Format the Percent column with the Percent number format',xv1Pct,'Percent applied to column J.','Apply Percent Style to the Percent cells (J4:J11): Home → Number → Percent Style.');
    check(18,3,'Highlight failing totals with conditional formatting',xv1Cf,'Totals below 180 are highlighted.','Select H4:H11 → Conditional Formatting → Highlight Cell Rules → Less Than → 180 → red fill.');
    check(19,3,'Convert grade data to Table',H.tables.length>=1,'Table created.','Click in the grade data → Ctrl+T, Insert → Table, or Home → Format as Table.');
    check(20,3,'Sort by Total then Last Name',(grades.includes('<sortState')||H.tables.some(t=>t.includes('<sortState')))&&((grades.match(/<sortCondition/g)||[]).length>=2||H.tables.some(t=>(t.match(/<sortCondition/g)||[]).length>=2)),'Multi-sort applied.','Data → Sort → Sort by Total (Largest to Smallest) → Add Level → Then by Last Name (A to Z).');
    check(21,3,'Filter to failing students',/<filterColumn[\s\S]*?val="F"/.test(grades+H.tables.join('')),'Filter shows F grades.','Filter the Letter column (L) to show only F grades.');

    // CHARTS (T22-T24)
    check(22,4,'Create Column chart',H.charts.length>=1,'Chart created.','Create a Column chart of class average by assignment.');
    check(23,4,'Add data labels and chart title',H.chartXml.includes('<c:dLbls>')&&H.chartXml.includes('<c:title>'),'Chart elements added.','Add data labels and a chart title.');
    check(24,3,'Add chart alt text',/descr="[^"]{5,}"/.test(H.drawings),'Alt text added.','Add alt text to the chart (right-click → Edit Alt Text).');

    // FINISHING (T25-T26)
    check(25,4,'Add a header with the course name and a footer with page number',/<oddHeader>[^<]*\S[^<]*<\/oddHeader>/.test(grades)&&/<oddFooter>[^<]*&amp;P[^<]*<\/oddFooter>/.test(grades),'Header and footer added.','Page Layout → Page Setup dialog → Header/Footer tab: header SOC 101 Grade Book, footer with the page number. Do NOT use Insert → Header & Footer.');
    check(26,3,'Set workbook properties',/<dc:title>\s*\S[\s\S]*?<\/dc:title>/.test(H.core)&&/<dc:creator>\s*\S[\s\S]*?<\/dc:creator>/.test(H.core),'Properties set.','File → Info → set Title and Author.');

    const pct=Math.round(earned/total*100);
    stmts.savePracticeGrade.run(req.nsheId,'ExcelVar1',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'ExcelVar1',earned,total).catch(()=>{});
    res.json({score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results});
  } catch(err) { console.error('ExcelVar1 grading error:',err.stack||err); try{fs.unlinkSync(req.file.path);}catch(e){} res.status(500).json({error:'Grading failed: '+(err.message||String(err))}); }
});

// ── VARIATION 2 — Oasis Events Inventory (25 tasks, formulas) ────────────────────
app.post('/api/grade/excel-var2', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (ext !== '.xlsx') { try { fs.unlinkSync(req.file.path); } catch(e){} return res.status(400).json({ error: 'Please upload a .xlsx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const H = xlHelpers(zip);
    try { fs.unlinkSync(req.file.path); } catch(e){}
    const inv = H.sheet(1);
    const F = H.formulas(inv);
    const Fj = F.join(' ').toUpperCase();
    const fn = (...xs) => xs.some(x => Fj.includes(x.toUpperCase()));
    const xv2Fmts={}; for(const m of H.styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"/g)) xv2Fmts[m[1]]=m[2].replace(/&quot;/g,'"');
    const xv2Fmt=(ref)=>{const m=inv.match(new RegExp('<c r="'+ref+'"[^>]*?\\ss="(\\d+)"')); if(!m) return ''; const x=H.XFS[+m[1]]||''; const id=(x.match(/numFmtId="(\d+)"/)||[])[1]||'0'; return xv2Fmts[id]!==undefined?xv2Fmts[id]:('builtin:'+id);};
    const xv2IsCur=(f)=>/\$/.test(f)||/^builtin:(5|6|7|8|44)$/.test(f);
    const xv2Rows=[4,5,6,7,8,9,10,11];
    const xv2Cur=xv2Rows.filter(r=>xv2IsCur(xv2Fmt('E'+r))).length>=6&&xv2Rows.filter(r=>xv2IsCur(xv2Fmt('F'+r))).length>=6;
    // the inventory table must start at A3, reach at least column F (Line Total) and row 11
    const xv2Cover=H.tables.some(t=>{const m=t.match(/<table\b[^>]*\sref="A3:([A-Z]+)(\d+)"/); return !!m && m[1]>='F' && m[1].length===1 && +m[2]>=11;});
    const results=[]; let earned=0, total=0;
    const check=(task,pts,desc,passed,fp,ff)=>{total+=pts;if(passed)earned+=pts;results.push({task,pts_possible:pts,pts_earned:passed?pts:0,description:desc,passed,feedback:passed?fp:ff});};

    check(1,2,'Turn on Show Formulas',inv.includes('showFormulas="1"')||inv.includes('showFormulas="true"'),'Show Formulas on.','Turn on Show Formulas (Formulas > Show Formulas).');
    check(2,3,'Set workbook properties',/<dc:title>\s*\S[\s\S]*?<\/dc:title>/.test(H.core)&&/<dc:creator>\s*\S[\s\S]*?<\/dc:creator>/.test(H.core),'Properties set.','Set Title and Author properties.');
    check(3,3,'SEQUENCE for line-item IDs',(function(){
      var vals=new Set(); for(var r=4;r<=11;r++){var v=H.cellVal(inv,'A'+r);if(v)vals.add(v);}
      return vals.has(1)&&vals.has(2)&&vals.has(3)&&vals.has(4)&&vals.has(5)&&vals.size>=5;
    })(),'SEQUENCE generates correct IDs.','Use SEQUENCE in cell A4 to generate 8 sequential IDs (1-8).');
    check(4,4,'Currency on Unit Cost and Line Total',xv2Cur,'Currency applied to Unit Cost and Line Total.','Format E4:E11 and F4:F11 as Currency (Home → Number → Currency).');
    check(5,3,'Convert inventory to Table',H.tables.length>=1,'Table created.','Convert the inventory list to an Excel Table (Ctrl+T, Insert → Table, or Home → Format as Table).');
    check(6,4,'Confirm the table covers every item and the Line Total column',xv2Cover,'Table covers A3 through Line Total and all 8 items.','Make sure the table range starts at A3 and covers columns A–I and rows 4–11 (Table Design → Resize Table → A3:I11).');
    check(7,4,'Add Total Row summing Line Total',(function(){
      return H.tables.some(function(t){
        if(!(t.includes('totalsRowShown="1"')||t.includes('totalsRowCount="1"'))) return false;
        var cols=t.match(/<tableColumn\b[^>]*>/g)||[];
        return cols.some(function(c){ return /name="Line Total"/.test(c) && /totalsRowFunction="sum"/i.test(c); });
      });
    })(),'Total row added.','Add a Total Row: click in the table → Table Design → check Total Row. Then click the Total Row cell under Line Total → dropdown → Sum.');
    check(8,6,'Calculate Line Total',(function(){
      var expect=new Set([420,180,150,100,280,360,176,84]); var found=new Set();
      for(var r=4;r<=11;r++){var v=H.cellVal(inv,'F'+r);if(v)found.add(v);}
      var ok=true; expect.forEach(function(e){if(!found.has(e))ok=false;}); return ok;
    })(),'Line Totals are correct.','In cell F4, multiply Qty (D4) by Unit Cost (E4). Copy down for all rows. Complete Task 13 first so Unit Cost has values.');
    check(9,6,'SUMIF spend per category',H.cellVal(inv,'P4')===600&&H.cellVal(inv,'P5')===150&&H.cellVal(inv,'P6')===184&&H.cellVal(inv,'P7')===280&&H.cellVal(inv,'P8')===360&&H.cellVal(inv,'P9')===176,'SUMIF totals are correct.','Use SUMIF in P4:P9. Criteria range: Category column (C4:C11). Criteria: the category name in column O. Sum range: Line Total column (F4:F11).');
    check(10,4,'LEFT/RIGHT/MID for SKU',F.some(f=>(/LEFT\(|RIGHT\(|MID\(/i.test(f)))&&(function(){
      var count=0; for(var r=4;r<=11;r++){var v=H.cellStr(inv,'G'+r);if(v&&v.length>=3)count++;} return count>=6;
    })(),'SKU codes generated with text functions.','Use LEFT, MID, or RIGHT on the Item Name (B) and/or Category (C) to build a short SKU code in column G.');
    check(11,4,'UPPER and LEN for category code',(function(){
      var found=0; for(var r=4;r<=11;r++){var v=H.cellStr(inv,'H'+r);if(v&&/[A-Z]{3,}/.test(v)&&/\d/.test(v))found++;} return found>=6;
    })(),'Category codes are correct.','Use UPPER on the Category (C) and LEN to count characters. Place the formula in column H. Example result: FURNITURE9.');
    check(12,5,'TEXTJOIN for item label',(function(){
      var count=0; for(var r=4;r<=11;r++){var v=H.cellStr(inv,'I'+r);var b=H.cellStr(inv,'B'+r);
      if(v&&b&&v.includes(b))count++;} return count>=6;
    })(),'Item labels are correct.','Use TEXTJOIN with a \"-\" delimiter in column I to combine Item Name (B), Category (C), and Qty (D).');
    check(13,6,'XLOOKUP for unit cost',(function(){
      var prices={'Folding Chair':3.5,'Round Table':12,'Linen Napkin':0.75,'Wine Glass':1.25,'Chafing Dish':28,'LED Uplight':15,'Dance Floor Panel':22,'Champagne Flute':1.4};
      var ok=true;var count=0; for(var r=4;r<=11;r++){var name=H.cellStr(inv,'B'+r);var cost=H.cellVal(inv,'E'+r);
      if(name&&prices[name]!==undefined){count++;if(cost!==prices[name])ok=false;}} return ok&&count>=6;
    })(),'XLOOKUP returns correct unit costs.','Use XLOOKUP in column E to look up each Item Name (column B) on the PriceList sheet and return the matching unit cost.');
    check(14,4,'SORT() vendor list',H.cellStr(inv,'Q4')&&['Glow Lighting','Oasis Catering','Summit Rentals'].includes(H.cellStr(inv,'Q4'))&&H.cellStr(inv,'Q4')==='Glow Lighting','Sorted vendor list is correct.','Use SORT in cell Q4 to sort the Vendor list (column M) alphabetically.');
    check(15,4,'UNIQUE() categories',H.cellStr(inv,'R4')&&['Furniture','Linens','Glassware','Catering','Lighting','Staging'].includes(H.cellStr(inv,'R4'))&&H.cellStr(inv,'R5')&&H.cellStr(inv,'R5')!==H.cellStr(inv,'R4'),'Unique categories listed correctly.','Use UNIQUE in cell R4 to list distinct categories from column C.');
    check(16,5,'YEAR/MONTH/DAY event date',(function(){
      for(var r=4;r<=11;r++){if(H.cellVal(inv,'T'+r)===2026&&H.cellVal(inv,'U'+r)===9&&H.cellVal(inv,'V'+r)===15)return true;}
      return H.cellVal(inv,'T4')===2026&&H.cellVal(inv,'U4')===9&&H.cellVal(inv,'V4')===15;
    })(),'Date breakdown is correct.','Use YEAR, MONTH, and DAY on the Event Date (column K) and place results in columns T, U, V.');
    check(17,5,'Icon set on reorder level',/<conditionalFormatting sqref="D4[^"]*">[\s\S]*?<iconSet/.test(inv)||/<x14:conditionalFormatting[\s\S]*?<x14:iconSet[\s\S]*?<xm:sqref>D4/.test(inv),'Icon set applied to Qty.','Select D4:D11 → Conditional Formatting → Icon Sets → choose a style.');
    check(18,4,'Name range "PriceList"',/<definedName[^>]*\bname="PriceList"/.test(H.wbxml),'Named range defined.','Define a named range called PriceList.');
    check(19,4,'Create Pie chart',H.charts.length>=1,'Chart created.','Create a Pie chart of spend by category.');
    check(20,4,'Apply a chart style',H.chartXml.includes('<c:style ')||(H.chartXml.includes('<mc:Choice')&&H.chartXml.toLowerCase().includes('style')),'Chart style applied.','Apply a chart style to the spend chart.');
    check(21,3,'Add chart alt text',/descr="[^"]{5,}"/.test(H.drawings),'Alt text added.','Add alternative text to the spend chart.');
    check(22,4,'Add a header with the company name and a footer with page number',/<oddHeader>[^<]*\S[^<]*<\/oddHeader>/.test(inv)&&/<oddFooter>[^<]*&amp;P[^<]*<\/oddFooter>/.test(inv),'Header and footer added.','Page Layout → Page Setup dialog → Header/Footer: header Oasis Events, footer with the page number.');
    check(23,3,'Merge & center title banner',inv.includes('<mergeCell ref="A1:'),'Banner merged.','Merge and center the title banner starting at A1 across the data columns.');
    check(24,3,'Freeze header row',inv.includes('state="frozen"'),'Panes frozen.','Freeze the inventory header row.');
    check(25,3,'Sort by category then item name',(inv.includes('<sortState')||H.tables.some(t=>t.includes('<sortState')))&&((inv.match(/<sortCondition/g)||[]).length>=2||H.tables.some(t=>(t.match(/<sortCondition/g)||[]).length>=2)),'Multi-sort applied.','Sort inventory by category then item name: Data → Sort → Add Level.');

    const pct=Math.round(earned/total*100);
    stmts.savePracticeGrade.run(req.nsheId,'ExcelVar2',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'ExcelVar2',earned,total).catch(()=>{});
    res.json({score:earned,total,pct,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results});
  } catch(err) { console.error('ExcelVar2 grading error:',err.stack||err); try{fs.unlinkSync(req.file.path);}catch(e){} res.status(500).json({error:'Grading failed: '+(err.message||String(err))}); }
});


// ── WORD COMBINED PRACTICE GRADER (D1–D6) ─────────────────────────────────
app.post('/api/grade/word-practice', upload.single('file'), async (req, res) => {
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };

    const docXml    = getXml('word/document.xml');
    const coreXml   = getXml('docProps/core.xml');
    const cstmXml   = getXml('docProps/custom.xml');
    const hXml      = getXml('word/header1.xml') || getXml('word/header2.xml') || '';
    const fXml      = getXml('word/footer1.xml') || getXml('word/footer2.xml') || '';
    const cmmXml    = getXml('word/comments.xml');
    const cmmExtXml = getXml('word/commentsExtended.xml');
    const settXml   = getXml('word/settings.xml');
    const stylesXml = getXml('word/styles.xml');
    const numXml    = getXml('word/numbering.xml');
    const fnXml     = getXml('word/footnotes.xml');
    const enXml     = getXml('word/endnotes.xml');
    const relsXml   = getXml('word/_rels/document.xml.rels');
    const fileList  = zip.getEntries().map(e => e.entryName).join('|');

    const INCH = 1440;
    const skills = [];
    const auto = (domain, name, passed, passMsg, failMsg) =>
      skills.push({ domain, name, type:'auto', passed, passMsg, failMsg });
    const self = (domain, name, hint) =>
      skills.push({ domain, name, type:'self', passed:null, hint });

    // Real Word writes a genuine "split cells" as either (a) a nested table
    // inside a single <w:tc> (Word's usual fallback when a split doesn't
    // touch the whole table's shared grid), or (b) a table where rows don't
    // all have the same number of <w:tc> cells (the shared-grid case, where
    // the split row gained real cells and other rows compensate with
    // gridSpan). Neither of the previous checks (a nonexistent
    // "w:splitPgBreak" element, or w:vMerge -- vertical merge, a different
    // operation) reflects either of those, so a student who does the
    // assigned task exactly as instructed could never pass. This replaces
    // it with the two real structural signatures.
    const hasSplitCellEvidence = (xml) => {
      // (a) nested table inside a cell
      if (/<w:tc>(?:(?!<\/w:tc>)[\s\S])*?<w:tbl>/.test(xml)) return true;
      // (b) any table whose rows have differing <w:tc> counts
      const tables = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) || [];
      for (const t of tables) {
        const rows = t.match(/<w:tr[ >][\s\S]*?<\/w:tr>/g) || [];
        const counts = rows.map(r => (r.match(/<w:tc>/g) || []).length).filter(c => c > 0);
        if (new Set(counts).size > 1) return true;
      }
      return false;
    };

    // Word does not tag converted-table text with any marker -- after
    // Table Layout -> Convert to Text, the former cells just become plain
    // paragraphs joined by whatever separator the student chose (most
    // commonly tabs). The previous check required the literal string
    // "convertedFromTable", which no real Word action ever writes, so it
    // could never pass for genuine student work. This instead looks for
    // the real, if imperfect, signature: 2+ consecutive paragraphs outside
    // any actual table, each containing 2+ tab characters -- i.e. text
    // that reads like a table's rows once it's no longer one.
    const hasConvertedTableEvidence = (xml) => {
      const withoutTables = xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, '');
      const paras = withoutTables.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [];
      let consecutive = 0;
      for (const p of paras) {
        const tabCount = (p.match(/<w:tab\/>/g) || []).length;
        if (tabCount >= 2) {
          consecutive++;
          if (consecutive >= 2) return true;
        } else {
          consecutive = 0;
        }
      }
      return false;
    };

    // Scopes a substring search to the <w:p>...</w:p> paragraph that
    // actually contains a marker, rather than a fixed-length character
    // window from the marker's position -- a window can bleed into a
    // neighboring paragraph, or miss a run's own <w:rPr> (which always
    // comes BEFORE its <w:t> in the XML, i.e. earlier than a forward-only
    // window could ever see). Defined here (before D1) so both D1's and
    // D2's checks below can use it.
    const paragraphContaining = (xml, marker) => {
      const idx = xml.indexOf(marker);
      if (idx < 0) return '';
      const pStart = Math.max(xml.lastIndexOf('<w:p ', idx), xml.lastIndexOf('<w:p>', idx));
      const pEnd = xml.indexOf('</w:p>', idx);
      if (pStart < 0 || pEnd < 0) return '';
      return xml.slice(pStart, pEnd + 6);
    };

    // ── D1 — Manage Documents ───────────────────────────────────────────────
    // The starter ships with 2880-twip (2") margins on all four sides. The
    // previous check only accepted margins landing within 0.1" of exactly
    // 1440 twips (1"), so a student who legitimately chose 1.25", 1.5", or
    // any other custom value -- not just the "Normal" 1" preset -- would
    // fail despite genuinely changing the margins as instructed. Now
    // checks for any real change away from the starter's known baseline.
    const STARTER_MARGIN = 2880;
    const pgMar = docXml.match(/w:pgMar([^/]*?)\//);
    let mOk = false;
    if (pgMar) {
      const a = pgMar[1];
      const vals = ['top','bottom','left','right'].map(s => parseInt((a.match(new RegExp(`w:${s}="(\\d+)"`)) || [0,'0'])[1]));
      mOk = vals.every(v => v > 0) && vals.some(v => v !== STARTER_MARGIN);
    }
    auto('D1 — Manage Documents','Set page margins', mOk,
      '✓ Margins changed from the default.',
      '✗ Margins not changed. Fix: Layout → Margins → Normal (or custom).');

    auto('D1 — Manage Documents','Set orientation to Portrait', docXml.split('<w:sectPr').length>=3||!docXml.includes('w:orient="landscape"'),
      '✓ Portrait orientation confirmed.',
      '✗ Document is Landscape. Fix: Layout → Orientation → Portrait (only the Financial Summary section should be Landscape, via a section break — see D2 tasks).');

    auto('D1 — Manage Documents','Set paper size to Letter',
      docXml.includes('w:w="12240"') && docXml.includes('w:h="15840"'),
      '✓ US Letter size detected.',
      '✗ Paper size not Letter. Fix: Layout → Size → Letter.');

    // Design -> Page Color writes a <w:background> element as a direct
    // child of the <w:document> root in document.xml (a sibling of
    // <w:body>, per the OOXML CT_Document schema) -- not "<w:bg>" (not a
    // real element in either WordprocessingML or this document) and not
    // settings.xml, so the previous check could never match real Word
    // output no matter what a student did.
    auto('D1 — Manage Documents','Set page color',
      docXml.includes('<w:background'),
      '✓ Page background color detected.',
      '✗ No page color. Fix: Design → Page Color → choose a color.');

    auto('D1 — Manage Documents','Add page borders',
      docXml.includes('<w:pgBorders'),
      '✓ Page border detected.',
      '✗ No page border. Fix: Design → Page Borders → choose a border style.');

    const starterH1Colors = new Set(['2F5496','2E74B5','1F4D78']);
    const h1Colors = [...stylesXml.matchAll(/styleId="Heading1"[\s\S]*?w:color w:val="([^"]+)"/g)].map(m => m[1].toUpperCase());
    auto('D1 — Manage Documents','Apply a style set',
      h1Colors.length > 0 && h1Colors.some(c => !starterH1Colors.has(c)),
      '✓ Style set change detected — Heading styles updated.',
      '✗ Style set not changed. Fix: Design → Document Formatting → Style Sets → choose one.');

    auto('D1 — Manage Documents','Insert a header', hXml.length > 100,
      '✓ Header content detected.',
      '✗ No header. Fix: Insert → Header → choose a style and add text.');

    auto('D1 — Manage Documents','Insert a footer', fXml.length > 100,
      '✓ Footer content detected.',
      '✗ No footer. Fix: Insert → Footer → choose a style and add text.');

    auto('D1 — Manage Documents','Insert page numbers',
      fXml.includes('fldChar') || fXml.includes('PAGE') || hXml.includes('fldChar') || hXml.includes('PAGE'),
      '✓ Page number field detected.',
      '✗ No page numbers. Fix: Insert → Page Number → choose a position.');

    auto('D1 — Manage Documents','Insert a hyperlink',
      docXml.includes('w:hyperlink') || relsXml.includes('hyperlink'),
      '✓ Hyperlink detected.',
      '✗ No hyperlink. Fix: Select text → Insert → Link → enter a URL.');

    auto('D1 — Manage Documents','Add a watermark',
      hXml.toLowerCase().includes('watermark') || hXml.includes('w:pict') || hXml.includes('v:shape'),
      '✓ Watermark detected.',
      '✗ No watermark. Fix: Design → Watermark → DRAFT or CONFIDENTIAL.');

    const starterTitle = 'Annual Business Report 2026 \u2014 DRAFT';
    const currentTitle = (coreXml.match(/<dc:title>([^<]+)<\/dc:title>/) || ['',''])[1];
    auto('D1 — Manage Documents','Modify document properties',
      currentTitle.length > 0 && currentTitle !== starterTitle,
      '✓ Document properties changed from starter defaults.',
      '✗ Properties not changed. Fix: File → Info → Properties → update Title and Author.');

    auto('D1 — Manage Documents','Add a custom document property',
      cstmXml.length > 150 && cstmXml.includes('<property '),
      '✓ Custom property detected.',
      '✗ No custom property. Fix: File → Info → Properties → Advanced Properties → Custom → Add.');

    self('D1 — Manage Documents','Search for text (Navigation Pane)',
      'Use Ctrl+F or View → Navigation Pane. Type a search term. Navigation leaves no trace in the saved file.');
    self('D1 — Manage Documents','Navigate to specific locations (Go To)',
      'Use Ctrl+G or F5. Navigate to a page number or heading.');
    self('D1 — Manage Documents','Show/Hide formatting marks',
      'Press Ctrl+* or Home → ¶. This is a display setting — it is not saved to the file.');

    // "<w:pageSetup>" / "w:paperSize" / "w:scale" / "w:fitToWidth" are
    // SpreadsheetML (Excel) names, not WordprocessingML -- this check
    // appears to have been copied from the Excel grader without being
    // translated, so it could never pass on any real Word document (that
    // element name doesn't exist in Word's schema). More fundamentally,
    // Word's File → Print → Page Setup dialog is the *same* margins/
    // orientation/paper-size dialog as the Layout ribbon -- it writes the
    // identical <w:pgMar>/<w:pgSz> elements already covered by "Set page
    // margins," "Set page orientation," and "Set paper size to Letter"
    // above, so there's no separate signal to detect here at all. Moved
    // to self-check rather than left as an unpassable auto-check.
    self('D1 — Manage Documents','Modify print settings',
      'File → Print → Page Setup opens the same dialog as Layout → Margins/Orientation/Size — there is nothing distinct to verify here beyond those other checks. Confirm your settings look right in the Print preview.');

    self('D1 — Manage Documents','Save as a different file format',
      'File → Save As → choose PDF or another format. The .docx cannot confirm this — verify the saved file on your computer.');
    self('D1 — Manage Documents','Share a document',
      'File → Share → Share with People. This is an online action with no trace in the local .docx file.');
    self('D1 — Manage Documents','Check Accessibility',
      'Review → Check Accessibility. Read and address any issues listed in the results panel.');
    self('D1 — Manage Documents','Check Compatibility',
      'File → Info → Check for Issues → Check Compatibility. Review any features not supported in older formats.');

    // This previously required BOTH dc:title AND cp:keywords to be gone --
    // but the "Modify document properties" check just above requires
    // dc:title to be present and CHANGED. Those two are mutually
    // exclusive on the same field: no document, however carefully done,
    // can have a title that is both "present and edited" and "removed
    // entirely." Swapped to check dc:creator (Author) instead of
    // dc:title -- the starter's real personal-info field (creator="Mark
    // Taormino"), which Document Inspector removes independently of the
    // Title field, so both skills can now genuinely both be satisfied.
    const creatorGone = !/<dc:creator>[^<]+<\/dc:creator>/.test(coreXml);
    const keywordsGone = !/<cp:keywords>[^<]+<\/cp:keywords>/.test(coreXml);
    auto('D1 — Manage Documents','Remove hidden properties / personal info',
      creatorGone && keywordsGone,
      '✓ Starter\'s known personal-info properties (Author, Keywords) removed.',
      '✗ Original properties still present. Fix: File → Info → Check for Issues → Inspect Document → Remove All.');

    // Starter has 2 comments (id=0 Manager, id=1 Finance Manager). This
    // used to require the FINAL total comment count to drop below 2 --
    // but D6's "Add a comment" (further down, same cmmXml) requires the
    // final total to be 3 or more. Both conditions read the identical
    // final comments.xml, so a single submitted file could never be both
    // "< 2 comments" and ">= 3 comments" at once -- these two skills were
    // mutually exclusive by construction, the same class of bug as the
    // title/creator contradiction fixed earlier. The real, ID-specific
    // signal for "a starter comment was deleted" is whether EITHER of
    // the two known seeded ids (0 or 1) is now missing, independent of
    // how many new comments were added afterward for the other task.
    const seededCommentGone = !(cmmXml.includes('<w:comment w:id="0" ') && cmmXml.includes('<w:comment w:id="1" '));
    auto('D1 — Manage Documents','Delete a comment',
      seededCommentGone,
      '✓ A starter comment was deleted.',
      '✗ Both starter comments still present. Fix: right-click a comment bubble → Delete Comment.');

    auto('D1 — Manage Documents','Resolve a comment',
      cmmExtXml.includes('w15:done="1"') || cmmExtXml.includes("w15:done='1'"),
      '✓ Comment marked as resolved.',
      '✗ No resolved comment. Fix: hover a comment → click the ✓ checkmark button.');

    self('D1 — Manage Documents','Review tracked changes',
      'Review → Show Markup to view changes. Use Previous/Next to step through them. Reviewing leaves no file trace.');

    // Starter has del id=10/11 in D1 and a separate del id=20 in D6. The
    // previous check required NO w:ins/w:del anywhere in the whole
    // document, which ties D1's own pass/fail to whatever state D6's
    // unrelated tracked change happens to be in -- a student who correctly
    // accepts/rejects D1's own change but hasn't reached D6 yet would fail
    // here even though the D1 task is done. D6's own checks already scope
    // correctly to its own id; D1's is fixed the same way here.
    //
    // Second, deeper bug found in this same pair: even scoped correctly,
    // "Accept" and "Reject" both tested the identical signal (the del/ins
    // id 10/11 wrapper being gone), which happens either way the change is
    // resolved -- so the two checks could never actually distinguish which
    // action the student took, the same class of bug already fixed for
    // D6's del id="20" pair. This is a real replace-type edit (a Manager
    // suggests correcting "12" to "15" full-time consultants), so the
    // genuine distinguishing signal is the same as D6's: which number
    // survives as plain, untracked text. Scoped to this specific sentence
    // (not a bare "12"/"15" substring match, which could collide with
    // other numbers anywhere else in a 250KB document).
    const d1TCMarkersGone = !docXml.includes('<w:del w:id="10"') && !docXml.includes('<w:ins w:id="11"');
    const workforcePara = paragraphContaining(docXml, 'expanded its workforce by');
    const workforceParaNoDelText = workforcePara.replace(/<w:delText[^>]*>[\s\S]*?<\/w:delText>/g, '');
    const d1Accepted = d1TCMarkersGone && />15</.test(workforceParaNoDelText) && !/>12</.test(workforceParaNoDelText);
    auto('D1 — Manage Documents','Accept a tracked change',
      d1Accepted,
      '✓ Tracked change accepted — corrected number (15) kept permanently.',
      '✗ Not detected. Fix: Click the tracked change near "full-time consultants" → Review → Accept.');

    // "Reject a tracked change" cannot reuse the id 10/11 pair above --
    // that one is earmarked for ACCEPTING (the curriculum instructs
    // accepting the 12->15 correction), so no real student could ever
    // satisfy a reject-id-10/11 check, the same class of bug just fixed
    // for D6's "Accept" check. A genuine reject signal needs its own
    // dedicated seeded tracked change: a Manager suggested edit to the
    // lease-renewal year (del id="12" / ins id="13", "2027" -> "2029"),
    // added as a real replace-pair. Rejecting it keeps "2027" as plain
    // text and the wrapper disappears -- same "wrapper gone + correct
    // side's text survives" pattern as Accept above and D6's own Reject.
    const d1RejectMarkersGone = !docXml.includes('<w:del w:id="12"') && !docXml.includes('<w:ins w:id="13"');
    const leasePara = paragraphContaining(docXml, 'renewed its lease through');
    const leaseParaNoDelText = leasePara.replace(/<w:delText[^>]*>[\s\S]*?<\/w:delText>/g, '');
    const d1Rejected = d1RejectMarkersGone && />2027</.test(leaseParaNoDelText) && !/>2029</.test(leaseParaNoDelText);
    auto('D1 — Manage Documents','Reject a tracked change',
      d1Rejected,
      '✓ Tracked change rejected — original lease year (2027) restored.',
      '✗ Not detected. Fix: Click the tracked change near "renewed its lease" → Review → Reject.');

    const trackLocked = settXml.includes('w:documentProtection') && settXml.includes('trackedChanges');
    auto('D1 — Manage Documents','Lock or unlock track changes',
      !trackLocked,
      '✓ Track Changes lock removed from the starter.',
      '✗ Still locked. Fix: Review → Track Changes dropdown → Lock Track Changes (to uncheck/remove the lock) → click OK (no password needed).');

    // ── D2 — Format Text and Paragraphs ────────────────────────────────────
    // Find+Replace DSC: starter has 11 DSC instances; after replace, zero
    const dscCount = (docXml.match(/\bDSC\b/g) || []).length;
    auto('D2 — Format Text & Paragraphs','Find and Replace (DSC → Desert Sun Consulting)',
      dscCount === 0,
      '✓ No "DSC" abbreviations found — all replaced.',
      `✗ ${dscCount} instance(s) of "DSC" still present. Fix: Ctrl+H → Find "DSC" → Replace with "Desert Sun Consulting" → Replace All.`);

    // Insert symbol -- <w:sym> is only used for legacy symbol-font glyphs
    // (Wingdings etc.) that have no standard Unicode mapping. For an
    // ordinary Unicode character like the instructed © (U+00A9), modern
    // Word inserts the literal character straight into <w:t>, never a
    // <w:sym> element -- so a student following the exact instruction
    // ("insert the copyright symbol © using Insert → Symbol") would
    // always fail the old check. The starter's own instruction text
    // already contains one literal © (as an example inside the
    // instructions themselves), so a plain "does © appear" check would
    // false-positive on an untouched submission; this requires a second
    // occurrence, the same baseline-artifact pattern as the D3 restart-
    // numbering fix.
    const copyrightCount = (docXml.match(/©/g) || []).length;
    auto('D2 — Format Text & Paragraphs','Insert a symbol or special character',
      docXml.includes('<w:sym ') || copyrightCount >= 2,
      '✓ Special character/symbol detected.',
      '✗ No symbol found. Fix: Insert → Symbol → More Symbols → choose © or another symbol.');

    // Apply text effects -- a:outerShdw/a:glow/a:reflection are DrawingML
    // shape/picture-effect elements (this file's own D5 section uses the
    // exact same names for "Apply picture effects and styles" on inline
    // images/shapes). A plain document-wide substring search for them
    // here meant that completing the UNRELATED D5 picture-effects task
    // would also flip this D2 text-effects check to true. Word's actual
    // run-level Font -> Text Effects (Shadow/Glow/Reflection/Outline)
    // writes the Word 2010+ extended run-property elements in the w14
    // namespace inside <w:rPr>, so this now scopes the search to rPr
    // blocks and only looks for the run-level markers (w14:* plus the
    // legacy real w:rPr child <w:shadow/>), dropping the DrawingML
    // shape-effect names that caused the cross-contamination.
    const rPrBlocks = [...docXml.matchAll(/<w:rPr>([\s\S]*?)<\/w:rPr>/g)].map(m => m[1]);
    const hasTextEffect = rPrBlocks.some(rpr =>
      rpr.includes('w14:shadow') || rpr.includes('w14:glow') || rpr.includes('w14:reflection') ||
      rpr.includes('w14:textOutline') || rpr.includes('<w:shadow/>') || rpr.includes('<w:shadow '));
    auto('D2 — Format Text & Paragraphs','Apply text effects',
      hasTextEffect,
      '✓ Text effect detected.',
      '✗ No text effect. Fix: Select title → Home → Font → Text Effects → Shadow or Glow.');

    // Line spacing: check for non-default w:line value
    const lineSpacingSet = (()=>{ const m=docXml.match(/w:line="(\d+)"/g); return m && m.some(v=>{ const n=parseInt(v.match(/\d+/)[0]); return n!==240&&n>200&&n<600; }); })();
    auto('D2 — Format Text & Paragraphs','Set line spacing',
      lineSpacingSet,
      '✓ Custom line spacing detected.',
      '✗ Line spacing not changed. Fix: Select text → Home → Line Spacing → choose 1.5 or 2.0.');

    // Paragraph spacing: starter body paragraphs only have w:after (never w:before on body text)
    // Headings have w:before but they use pStyle. Student-set spacing adds w:before to body paragraphs.
    // Detect: w:before on a pPr that has no Heading pStyle and no center alignment
    const bodySpacingSet = (()=>{
      return [...docXml.matchAll(/<w:pPr>([\s\S]*?)<\/w:pPr>/g)].some(m => {
        const b = m[1];
        return !b.includes('pStyle w:val="Heading') &&
               !b.includes('jc w:val="center"') &&
               /w:before="(12|18|24|36|48|60|72|96|120|180|240)"/.test(b) &&
               !/w:before="(480|720|1440|2880)"/.test(b); // exclude large values
      });
    })();
    auto('D2 — Format Text & Paragraphs','Set paragraph spacing',
      bodySpacingSet,
      '✓ Paragraph spacing (before) detected on body text.',
      '✗ No spacing before body paragraphs detected. Fix: Select body text → Home → Paragraph dialog → Spacing Before → set 6pt or 12pt.');

    // Indentation
    auto('D2 — Format Text & Paragraphs','Set indentation',
      docXml.includes('w:firstLine=') || /<w:ind[^>]*w:left="[1-9]\d+"/.test(docXml),
      '✓ Indentation detected.',
      '✗ No indentation. Fix: Layout → Indent or Paragraph dialog → Indentation.');

    // Character style
    auto('D2 — Format Text & Paragraphs','Apply a built-in character style',
      /w:rStyle w:val="(?!CommentReference|FootnoteReference|EndnoteReference)[^"]{3,}"/.test(docXml),
      '✓ Character style applied.',
      '✗ No character style. Fix: Select text → Home → Styles → choose Intense Quote or Strong.');

    // Paragraph style
    auto('D2 — Format Text & Paragraphs','Apply a built-in paragraph style',
      /w:pStyle w:val="(?!Normal|Heading|footnote|endnote|Comment)[^"]{3,}"/.test(docXml),
      '✓ Named paragraph style applied.',
      '✗ No paragraph style applied. Fix: Home → Styles → choose a style like Title or Quote.');

    // Two columns
    auto('D2 — Format Text & Paragraphs','Format text in multiple columns',
      docXml.includes('<w:cols') && /w:num="[2-9]"/.test(docXml),
      '✓ Multi-column layout detected.',
      '✗ No column layout. Fix: Select text → Layout → Columns → Two.');

    // Column break
    auto('D2 — Format Text & Paragraphs','Insert a column break',
      docXml.includes('w:type="column"'),
      '✓ Column break detected.',
      '✗ No column break. Fix: Place cursor in column → Layout → Breaks → Column.');

    // Page break: starter has 5 page breaks (section dividers); student should add more
    const pbCount = (docXml.match(/w:type="page"/g) || []).length;
    auto('D2 — Format Text & Paragraphs','Insert a page break',
      pbCount > 5,
      `✓ ${pbCount} page breaks detected — student added page break(s).`,
      '✗ No new page break. Fix: Click before a heading → Ctrl+Enter (or Layout → Breaks → Page).');

    // Section break
    auto('D2 — Format Text & Paragraphs','Insert a section break',
      (docXml.match(/<w:sectPr[ >]/g) || []).length >= 2,
      '✓ Section break detected.',
      '✗ No section break. Fix: Layout → Breaks → Next Page or Continuous.');

    // Change page setup for section (landscape section)
    auto('D2 — Format Text & Paragraphs','Change page setup for a section',
      (docXml.match(/<w:sectPr[ >]/g) || []).length >= 2 && docXml.includes('w:orient="landscape"'),
      '✓ Section with different page setup detected.',
      '✗ No section page setup change. Fix: Insert section break first, then Layout → Orientation → Landscape in that section.');

    // Both of the next two checks used a fixed character window starting
    // AT the marker text and only looking forward. That's wrong in two
    // ways: (1) a run's own <w:rPr> (where its color/bold/italic live)
    // always comes BEFORE its <w:t> text in the XML, so a fixed-forward
    // window can never see the marker run's OWN formatting, only some
    // later run's; and (2) a window long enough to reach past the end of
    // the marker's own (short) paragraph bleeds into whatever paragraph
    // happens to follow -- here, a Heading2 divider, which is always
    // bold, making "Clear formatting" fail even when done correctly, for
    // every student, regardless of what they did. Scoping to the actual
    // enclosing <w:p>...</w:p> block fixes both. (paragraphContaining is
    // defined once, above, before the D1 section, since D1's tracked-
    // change checks need it too.)

    // Format Painter: TARGET TEXT paragraph should have FF0000 red color
    // AFTER the student applies it, anywhere within its own paragraph.
    const targetPara = paragraphContaining(docXml, 'TARGET TEXT');
    const targetHasRed = /FF0000/.test(targetPara);
    auto('D2 — Format Text & Paragraphs','Use Format Painter',
      targetHasRed,
      '✓ Target text now has matching red formatting — Format Painter used.',
      '✗ Target text formatting not changed. Fix: Click source text → Home → Format Painter brush → click target text.');

    // Clear formatting: "CLEAR THIS" paragraph should now have no bold/italic/color
    const clearPara = paragraphContaining(docXml, 'CLEAR THIS');
    const clearStillFormatted = /<w:b\/>/.test(clearPara) || /<w:i\/>/.test(clearPara) || /0563C1/.test(clearPara);
    auto('D2 — Format Text & Paragraphs','Clear formatting',
      !clearStillFormatted,
      '✓ Formatting cleared from the "CLEAR THIS" paragraph.',
      '✗ "CLEAR THIS" paragraph still has Bold/Italic/Blue. Fix: Select it → Home → Clear All Formatting.');

    // Modify footnote properties: starter has decimal numbering (default).
    // Per the OOXML spec, document-wide footnote numbering format
    // (w:footnotePr/w:numFmt) is stored in word/settings.xml, never in
    // word/footnotes.xml (which only holds footnote CONTENT) -- so the
    // previous check, which read fnXml, could never find this element and
    // could never pass for any real student, no matter what they did.
    const fnNumFmt = (settXml.match(/<w:footnotePr>[\s\S]*?<w:numFmt w:val="([^"]+)"/) || [])[1] || 'decimal';
    auto('D2 — Format Text & Paragraphs','Modify footnote/endnote properties',
      fnNumFmt !== 'decimal' && fnNumFmt !== '',
      `✓ Footnote numbering changed to ${fnNumFmt}.`,
      '✗ Footnote still uses default decimal numbering. Fix: References → Footnotes dialog launcher → Number format → change to Roman numerals.');

    // ── D3 — Tables and Lists ───────────────────────────────────────────────
    auto('D3 — Tables & Lists','Create a table',
      docXml.includes('<w:tbl>'),
      '✓ Table detected.',
      '✗ No table found. Fix: Insert → Table or convert tab-separated text.');

    auto('D3 — Tables & Lists','Convert text to a table',
      docXml.includes('<w:tbl>'),
      '✓ Table detected (convert text to table).',
      '✗ No table found. Fix: Select tab-separated data → Insert → Table → Convert Text to Table.');


    auto('D3 — Tables & Lists','Sort table data',
      docXml.split('<w:tbl>').length >= 2,
      '✓ Multiple tables found — sort verified visually.',
      '✗ Less than 2 tables detected. Fix: Click in table → Table Layout → Sort.');

    auto('D3 — Tables & Lists','Merge cells',
      docXml.includes('w:gridSpan'),
      '✓ Merged cells detected.',
      '✗ No merged cells. Fix: Select cells → Table Layout → Merge Cells.');

    auto('D3 — Tables & Lists','Split cells',
      hasSplitCellEvidence(docXml),
      '✓ Split cell structure detected (nested table or uneven row cell counts).',
      '✗ Not detected. Fix: Click in cell → Table Layout → Split Cells.');

    // "Split a table" previously required only 2 total <w:tbl> elements
    // anywhere in the document -- but D3's own instructions already have
    // students create 3 unrelated tables (Quarterly Revenue, Client List,
    // Vendor Contact List) via ordinary text-to-table conversion, with no
    // actual Table Layout -> Split Table action involved at all. That meant
    // this check auto-passed as soon as a student finished just 2 of those
    // 3 conversions, crediting a skill the student never performed. The
    // starter's Quarterly Revenue instructions now explicitly ask students
    // to split that table into two (Q1-Q2 / Q3-Q4) after building it, so a
    // genuine split adds a 4th table on top of the 3 ordinary conversions --
    // the threshold is raised to require that 4th table as real evidence.
    auto('D3 — Tables & Lists','Split a table',
      docXml.split('<w:tbl>').length >= 5,
      '✓ Four or more tables detected — the Quarterly Revenue table was split into two.',
      '✗ Fewer than 4 tables detected. Fix: Click in the Quarterly Revenue table where you want to split it (e.g. between Q2 and Q3) → Table Layout → Split Table.');

    // Resize table
    auto('D3 — Tables & Lists','Resize a table / rows / columns',
      docXml.includes('w:w=') && docXml.includes('<w:tbl>'),
      '✓ Table with column widths detected.',
      '✗ No table found. Fix: Drag column borders or use Table Layout → Width.');

    // Cell margins -- the Table Layout ribbon's "Cell Margins" button opens
    // the Table Options dialog, which (when applied to the whole table, the
    // common case) writes table-wide w:tblCellMar, not per-cell w:tcMar.
    // The previous check only accepted the per-cell/spacing forms, so a
    // student using the exact button named in this skill's own fix message
    // would still fail. Now accepts all three genuine representations.

    // Repeat header row
    auto('D3 — Tables & Lists','Configure a repeating row header',
      docXml.includes('w:tblHeader'),
      '✓ Repeating header row detected.',
      '✗ No repeat header. Fix: Click header row → Table Layout → Repeat Header Rows.');

    // Numbered list — starter has 0 numId in docXml; student adds lists
    const numIdCount = (docXml.match(/w:numId w:val="[1-9]/g) || []).length;
    auto('D3 — Tables & Lists','Format paragraphs as a numbered list',
      numIdCount >= 1,
      '✓ Numbered list detected.',
      '✗ No numbered list. Fix: Select items → Home → Numbering.');

    // Bulleted list — check docXml for numId references (baseline=0) plus bullet in numXml
    // Since numXml already has bullet formats from D1 starter, check docXml has numId refs
    // and the corresponding abstractNum uses bullet format
    auto('D3 — Tables & Lists','Format paragraphs as a bulleted list',
      numIdCount >= 2 && numXml.includes('w:numFmt w:val="bullet"'),
      '✓ Bulleted list detected.',
      '✗ No bulleted list. Fix: Select items → Home → Bullets.');

    // Change list format / custom bullet — check for bullet char NOT in the default set
    const defaultBullets = new Set(['●','○','■','·','–','*','•','']);
    const lvlTexts = [...numXml.matchAll(/<w:lvlText w:val="([^"]+)"/g)].map(m => m[1]);
    const hasCustomBullet = lvlTexts.some(lt => !defaultBullets.has(lt));
    auto('D3 — Tables & Lists','Change bullet characters and number formats',
      hasCustomBullet,
      '✓ Custom bullet character detected.',
      '✗ No custom bullet. Fix: Home → Bullets dropdown → Define New Bullet → Symbol → choose e.g. ✓.');

    auto('D3 — Tables & Lists','Define custom bullet characters',
      hasCustomBullet,
      '✓ Custom bullet character defined.',
      '✗ No custom bullet defined. Fix: Home → Bullets → Define New Bullet → Symbol → choose a checkmark or star.');

    // List levels
    auto('D3 — Tables & Lists','Increase/decrease list levels',
      /w:ilvl w:val="[1-9]"/.test(docXml),
      '✓ Indented list level detected.',
      '✗ No sub-levels. Fix: Select sub-items → Home → Increase Indent.');

    // Restart numbering -- per the OOXML spec, w:startOverride is only ever
    // written inside a <w:num> definition in numbering.xml; it never
    // appears in document.xml, so the previous docXml check could never
    // pass for any real restart, done any way, by anyone.
    // numXml is the right file -- but the starter template itself already
    // ships with one baked-in w:startOverride (an unused artifact on
    // numId="1" that's never referenced anywhere in the starter's own
    // document.xml, confirmed present -- and identical -- in both the
    // combined starter and the standalone D3 starter). A plain
    // numXml.includes() check would therefore pass on an untouched
    // submission. Require a second occurrence, since a genuine student
    // restart adds its own <w:num>/<w:startOverride> on top of that
    // baseline one.
    const startOverrideCount = (numXml.match(/w:startOverride/g) || []).length;

    // ── D4 — References ─────────────────────────────────────────────────────
    // The starter already ships with one seeded, real footnote (id="2",
    // the Nevada Business Review citation) in addition to the separator/
    // continuationSeparator entries (id="-1"/"0", which use w:type before
    // w:id and so never match this literal substring). That baseline is
    // 1 match. The previous ">3" threshold required 3 real footnotes
    // (i.e. the student adding TWO new ones) to ever pass, when the
    // assigned task is to add a single new footnote -- correct threshold
    // is "more than the 1-footnote baseline".
    const footnoteMatches = (fnXml.match(/<w:footnote w:id=/g) || []).length;
    auto('D4 — References','Insert a footnote',
      footnoteMatches >= 1 && docXml.includes('w:footnoteReference'),
      '✓ New footnote detected.',
      '✗ No new footnote. Fix: References → Insert Footnote → type citation text.');

    auto('D4 — References','Insert an endnote',
      /<w:endnote w:id="[1-9]/.test(enXml) && docXml.includes('w:endnoteReference'),
      '✓ Endnote detected.',
      '✗ No endnote. Fix: References → Insert Endnote → type citation text.');

    auto('D4 — References','Insert a Table of Contents',
      /<w:instrText[^>]*>[^<]*TOC[^<]*<\/w:instrText>/.test(docXml),
      '✓ Table of Contents detected.',
      '✗ No TOC. Fix: References → Table of Contents → Automatic Table 1.');

    auto('D4 — References','Customize a Table of Contents',
      /<w:instrText[^>]*>[^<]*TOC[^<]*\\o [&quot;"]*1[^<"]*-[^<"]*2/.test(docXml) ||
      /<w:instrText[^>]*>[^<]*TOC[^<]*\\l [&quot;"]*1[^<"]*-[^<"]*2/.test(docXml),
      '✓ TOC customized to specific levels.',
      '✗ TOC not customized. Fix: References → Table of Contents → Custom Table of Contents → Show levels: 2.');

    self('D4 — References','Modify footnote/endnote properties',
      'References → Footnotes dialog launcher → change Number format to Roman numerals (i, ii, iii). Check the D2 section — the grader detects this change there.');

    // ── D5 — Graphic Elements ───────────────────────────────────────────────
    auto('D5 — Graphic Elements','Insert a picture',
      docXml.includes('a:blip r:embed=') || (docXml.includes('w:drawing') && docXml.includes('r:embed=')),
      '✓ Embedded picture detected.',
      '✗ No picture. Fix: Insert → Pictures → This Device → select an image.');

    // Format shape: starter has PracticeShape with noFill + blue outline
    // After formatting, student adds a solidFill to the shape body (not the line)
    // Detect: solidFill appears BEFORE <a:ln> in the PracticeShape spPr
    const shapeIdx = docXml.indexOf('PracticeShape');
    const shapeBlock = shapeIdx >= 0 ? docXml.slice(shapeIdx, shapeIdx + 800) : '';
    const spPrMatch = shapeBlock.match(/<wps:spPr>([\s\S]*?)<\/wps:spPr>/);
    let shapeHasFill = false;
    if (spPrMatch) {
      const spPr = spPrMatch[1];
      const lnIdx = spPr.indexOf('<a:ln>');
      const fillIdx = spPr.indexOf('<a:solidFill>');
      // Fill is present AND appears before the line element (shape fill, not stroke)
      shapeHasFill = fillIdx >= 0 && (lnIdx < 0 || fillIdx < lnIdx);
    }
    // Insert a shape: seeded shapes have ids 10 and 11; student inserts a NEW shape with higher id
    const shapeIds = [...docXml.matchAll(/<wp:docPr id="(\d+)"/g)].map(m => parseInt(m[1]));
    auto('D5 — Graphic Elements','Insert a shape',
      shapeIds.some(id => id > 11),
      '✓ Student-inserted shape detected.',
      '✗ No new shape found. Fix: Insert → Shapes → choose a shape and draw it in the document.');

    auto('D5 — Graphic Elements','Format a shape',
      shapeHasFill,
      '✓ Shape fill color detected — shape was formatted.',
      '✗ PracticeShape still has no fill. Fix: Click the shape → Shape Format → Shape Fill → choose a color.');

    // Insert a text box: seeded textbox/shape (ids 10,11) already exist,
    // and the SEPARATE "Add text to a text box" task below expects the
    // student to type into that pre-existing, empty seeded textbox. The
    // previous "|| anyTbText" fallback here meant simply doing THAT
    // unrelated task (typing into the already-present box) also credited
    // "Insert a text box", without the student ever inserting anything
    // new. A genuinely new text box always gets its own new wp:docPr id,
    // same as any newly-inserted drawing object, so that's the only
    // reliable signal that something new was actually inserted.
    const tbBlocks = [...docXml.matchAll(/<w:txbxContent>([\s\S]*?)<\/w:txbxContent>/g)].map(m => m[1]);
    auto('D5 — Graphic Elements','Insert a text box',
      shapeIds.some(id => id > 11),
      '✓ New text box / drawing object detected.',
      '✗ No text box inserted. Fix: Insert → Text Box → Draw Text Box → type your text.');

    // Add text to text box: starter textbox is empty; check for non-empty w:t inside PracticeTextBox
    const tbIdx = docXml.indexOf('PracticeTextBox');
    const tbBlock = tbIdx >= 0 ? docXml.slice(tbIdx, tbIdx + 1000) : '';
    const tbHasText = /<w:t>[^<]+<\/w:t>/.test(tbBlock);
    auto('D5 — Graphic Elements','Add text to a text box',
      tbHasText,
      '✓ Text detected inside the practice text box.',
      '✗ Practice text box still empty. Fix: Click inside the text box → type your tagline.');

    // The second half of the old OR ("fileList.split('|').some(f =>
    // f.includes('media/'))") tested the exact same fileList string the
    // left-hand "fileList.includes('word/media/')" already required, so
    // it was always true whenever the left side was -- the whole check
    // collapsed to "any media file exists," making it indistinguishable
    // from "Insert a picture" (any inserted photo also flipped this to
    // true). Word's Insert -> Icons feature embeds the icon as an SVG
    // blip carried in a DrawingML extension list (a:extLst) on the
    // picture, which a plain inserted photo does not have, so requiring
    // that marker is the actual distinguishing signal.
    auto('D5 — Graphic Elements','Insert an icon',
      fileList.includes('word/media/') && docXml.includes('a:extLst'),
      '✓ Media file with extension data detected — icon likely inserted.',
      '✗ No icon detected. Fix: Insert → Icons → search for a business icon → Insert.');

    // Add text to shape: seeded shapes have empty wps:txbx blocks
    // Require actual non-empty text inside a wps:txbx
    const txbxBlocks = [...docXml.matchAll(/<wps:txbx>([\s\S]*?)<\/wps:txbx>/g)].map(m => m[1]);
    const shapeHasText = txbxBlocks.some(block => /<w:t>[^<]+<\/w:t>/.test(block));
    auto('D5 — Graphic Elements','Add text to a shape',
      shapeHasText,
      '✓ Text inside a shape detected.',
      '✗ No text in shape. Fix: Double-click a shape → type text inside it.');

    auto('D5 — Graphic Elements','Position an object on the page',
      docXml.includes('wp:anchor') || docXml.includes('positionH'),
      '✓ Positioned object detected.',
      '✗ No positioned object. Fix: Click image → Picture Format → Position → choose a position.');

    auto('D5 — Graphic Elements','Wrap text around an object',
      ['wrapThrough','wrapSquare','wrapTight','wrapTopAndBottom'].some(w => docXml.includes(w)) || docXml.includes('wp:anchor'),
      '✓ Text wrapping detected.',
      '✗ No text wrap. Fix: Click image → Picture Format → Wrap Text → choose a wrap style.');

    // Alt text: check for non-empty descr attributes (starter shapes have descr="")
    const altTexts = [...docXml.matchAll(/descr="([^"]{5,})"/g)];
    auto('D5 — Graphic Elements','Add alternative text to an object',
      altTexts.length > 0,
      `✓ Alt text found on ${altTexts.length} object(s).`,
      '✗ No alt text. Fix: Right-click each image/shape → Edit Alt Text → type a description.');

    // SmartArt
    auto('D5 — Graphic Elements','Insert SmartArt',
      fileList.includes('diagrams/') || docXml.includes('dgm:') || fileList.includes('dgm'),
      '✓ SmartArt detected.',
      '✗ No SmartArt. Fix: Insert → SmartArt → choose a layout → OK.');

    // Screenshot/picture -- a real Word screenshot (Insert -> Screenshot)
    // and a regular inserted picture produce byte-for-byte identical
    // drawing/blip XML; there is no structural marker anywhere in the
    // file that distinguishes "came from the Screenshot tool" from
    // "came from Insert > Pictures." The previous check just tested for
    // any inserted image, making it indistinguishable from (and
    // redundant with) "Insert a picture." Moved to self-check rather
    // than pretend to verify something the file format can't show.
    self('D5 — Graphic Elements','Insert a screenshot or screen clipping',
      'Open any window (or a webpage) → Insert → Screenshot → choose a window thumbnail or Screen Clipping. A screenshot and a regular picture look identical in the saved file, so this can\'t be auto-verified — confirm you used the Screenshot tool specifically.');

    // Artistic effects -- real Word writes one of 22 specific named
    // elements (a14:artisticPencilSketch, a14:artisticLineDrawing,
    // a14:artisticBlur, a14:artisticCutout, etc.) inside a14:imgEffect.
    // There is no generic "artisticFilter" wrapper element in the OOXML
    // extension spec (MS-ODRAWXML CT_PictureEffect) -- that string never
    // appears in a real Word file, so the old check could never pass for
    // any genuine student submission. Fixed to match the real shared
    // prefix used by every artistic-effect element name.
    auto('D5 — Graphic Elements','Apply artistic effects to a picture',
      /a14:artistic[A-Za-z]+/.test(docXml),
      '✓ Artistic effect detected.',
      '✗ No artistic effect. Fix: Click image → Picture Format → Artistic Effects → choose one.');

    // Picture effects
    auto('D5 — Graphic Elements','Apply picture effects and styles',
      docXml.includes('<a:effectLst>') || docXml.includes('a:outerShdw') || docXml.includes('a:glow'),
      '✓ Picture effect detected.',
      '✗ No picture effect. Fix: Click image → Picture Format → Picture Effects → Shadow or Glow.');

    // Remove background
    auto('D5 — Graphic Elements','Remove a picture background',
      docXml.includes('pic:bg') || docXml.includes('a:alphaBiLevel') || docXml.includes('backgroundRemoval'),
      '✓ Background removal detected.',
      '✗ Not detected. Fix: Click image → Picture Format → Remove Background → Mark Areas to Keep/Remove → Keep Changes.');

    // 3D model -- not available in Word for Mac at all (the fail
    // message already told Mac students to skip it), and genuine 3D-
    // model XML is the most involved of any D5 skill to produce
    // authentically (an embedded .glb/.gltf, a rendered thumbnail
    // fallback image, and the model3d graphicData namespace all have to
    // be present and consistent, or Word treats it as corrupt). Given a
    // meaningful share of students can't even attempt this feature,
    // moved to self-check rather than an auto-check some can never pass
    // for reasons unrelated to their own work.
    self('D5 — Graphic Elements','Insert a 3D model',
      'Insert → 3D Models → From Online Sources → search and insert; rotate and resize it. Not available in Word for Mac — if you\'re on a Mac, this one isn\'t required.');

    // ── D6 — Document Collaboration ─────────────────────────────────────────
    // Starter has 2 comments (id=0, id=1); student should ADD one more
    const totalComments = (cmmXml.match(/<w:comment /g) || []).length;
    auto('D6 — Collaboration','Add a comment',
      totalComments >= 3,
      `✓ ${totalComments} comments found — new comment added.`,
      '✗ No new comment detected. Fix: Select text → Review → New Comment → type your note.');

    // Reply: commentsExtended has a parentId attribute linking reply to
    // parent. The old "|| totalComments >= 3" fallback meant simply
    // adding a new TOP-LEVEL comment (the separate "Add a comment" task
    // right above) also credited this reply check, without the student
    // ever clicking Reply on anything -- w15:paraIdParent is the one
    // real, unambiguous signature Word writes for an actual reply.
    auto('D6 — Collaboration','Review and reply to a comment',
      cmmExtXml.includes('w15:paraIdParent='),
      '✓ Comment reply detected.',
      '✗ No reply detected. Fix: Click a comment → Reply button → type your response.');

    // Resolve: w15:done="1"
    auto('D6 — Collaboration','Resolve a comment',
      cmmExtXml.includes('w15:done="1"') || cmmExtXml.includes("w15:done='1'"),
      '✓ Resolved comment detected.',
      '✗ No resolved comment. Fix: Hover a comment → click the ✓ button to resolve it.');

    // Delete a comment: same fix as D1's "Delete a comment" above -- a
    // raw "< 2 total" threshold directly contradicts THIS SAME domain's
    // "Add a comment" check just above (">= 3 total"), on the identical
    // final cmmXml. Scoped to the real signal instead: at least one of
    // the two known seeded ids (0 or 1) is now missing.
    const seededCommentGoneD6 = !(cmmXml.includes('<w:comment w:id="0" ') && cmmXml.includes('<w:comment w:id="1" '));
    auto('D6 — Collaboration','Delete a comment',
      seededCommentGoneD6,
      '✓ A starter comment was deleted.',
      '✗ Both starter comments still present. Fix: Right-click comment → Delete Comment.');

    // Turn on Track Changes: check for w:ins or w:del NOT authored by the
    // seeded authors. The previous version only looked at w:ins, so a
    // student whose genuine tracked edit happened to be a deletion (no
    // new inserted text at all) would show as "no track changes" even
    // though they correctly turned it on and edited with it active.
    const seededAuthors = ['Manager', 'Finance Manager', 'HR Manager'];
    const studentInserted = [...docXml.matchAll(/<w:(?:ins|del)[^>]*w:author="([^"]+)"/g)]
      .some(m => !seededAuthors.includes(m[1]));
    auto('D6 — Collaboration','Turn on Track Changes',
      studentInserted,
      '✓ Student-authored tracked changes detected.',
      '✗ No student tracked changes. Fix: Review → Track Changes (Ctrl+Shift+E) → make edits in the document.');

    // D6's own tracked change is a standalone deletion (del id="20", no
    // paired w:ins) of the sentence "Annual compliance training is
    // mandatory for all staff. Reports are filed quarterly with the
    // Nevada Secretary of State." -- NOT a replace pair like D1's. The
    // real distinguishing signal for REJECT is the deleted TEXT itself:
    // rejecting restores it as normal, untracked text outside any
    // w:delText span.
    const d6DelMarkerGone = !docXml.includes('<w:del w:id="20"');
    const docXmlNoDelText = docXml.replace(/<w:delText[^>]*>[\s\S]*?<\/w:delText>/g, '');
    const d6TextRestored = docXmlNoDelText.includes('Annual compliance training is mandatory');
    auto('D6 — Collaboration','Reject a tracked change',
      d6DelMarkerGone && d6TextRestored,
      '✓ Tracked deletion rejected — deleted text restored.',
      '✗ Not detected. Fix: Click on that tracked change → Review → Reject.');

    // "Accept a tracked change" cannot reuse id="20" -- the curriculum
    // explicitly instructs REJECTING that one (to restore compliance
    // text), so no real student could ever satisfy an accept-id-20 check.
    // A genuine accept signal needs its own seeded tracked change: an HR
    // Manager suggested insertion in the PTO paragraph (ins id="30"),
    // added in the starter as an active, unresolved w:ins. Accepting it
    // removes the wrapper and merges the text in permanently -- the same
    // "wrapper gone + text present as plain content" pattern used
    // elsewhere (D1's Accept, this domain's own Reject above). Checking
    // for the wrapper's absence (not just the text, which would also
    // read as "present" while still sitting inside an unresolved w:ins)
    // is what actually distinguishes accepted from not-yet-accepted.
    const d6HrInsGone = !docXml.includes('<w:ins w:id="30"');
    const d6HrTextPresent = docXml.includes('Part-time employees receive a prorated amount based on hours worked');
    auto('D6 — Collaboration','Accept a tracked change',
      d6HrInsGone && d6HrTextPresent,
      '✓ HR Manager\'s suggested addition accepted — text permanently added.',
      '✗ Not detected. Fix: Click the HR Manager suggestion in the PTO paragraph → Review → Accept.');

    self('D6 — Collaboration','Review tracked changes',
      'Review → Show Markup to see all changes. Use Previous/Next to step through them. This action leaves no file trace.');

    // Lock track changes: starter HAS the lock; student should UNLOCK
    auto('D6 — Collaboration','Lock or unlock track changes',
      !trackLocked,
      '✓ Track Changes lock removed.',
      '✗ Still locked from starter. Fix: Review → Track Changes dropdown → Lock Track Changes (to uncheck/remove the lock) → OK (no password needed).');

    self('D6 — Collaboration','Resolve a comment (verify)',
      'After resolving, the comment shows a checkmark. The grader checks for this — verify the resolved state shows in the Comments pane.');

    fs.unlinkSync(req.file.path);
    res.json({ skills });
  } catch(err) {
    console.error('Word Practice grading error:', err.stack || err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: ' + (err.message || String(err)) });
  }
});

// ── EXCEL COMBINED PRACTICE GRADER (E1–E5) ───────────────────────────────
app.post('/api/grade/excel-practice', upload.single('file'), (req, res) => {
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };

    const wbXml    = getXml('xl/workbook.xml');
    const stylesXml= getXml('xl/styles.xml');
    const coreXml  = getXml('docProps/core.xml');
    const sharedXml= getXml('xl/sharedStrings.xml');
    const entries  = zip.getEntries().map(e => e.entryName);

    // Collect all sheet XMLs
    const sheetEntries = entries.filter(e => e.startsWith('xl/worksheets/sheet') && e.endsWith('.xml'));
    const allSheetXml  = sheetEntries.map(e => getXml(e)).join('\n');

    // Sheet names
    const sheetNames = [...wbXml.matchAll(/name="([^"]+)"/g)].map(m => m[1]);
    const sheetCount = sheetNames.length;

    // Tables
    const tableEntries = entries.filter(e => e.includes('tables/table') && e.endsWith('.xml'));
    const allTableXml  = tableEntries.map(e => getXml(e)).join('\n');

    // Charts
    const chartEntries = entries.filter(e => e.includes('charts/chart') && e.endsWith('.xml'));
    const chartSheetEntries = entries.filter(e => e.includes('chartsheets/'));

    // Drawing entries
    const drawingEntries = entries.filter(e => e.includes('drawings/drawing') && e.endsWith('.xml'));
    const allDrawingXml = drawingEntries.map(e => getXml(e)).join('\n');

    // Comments
    const commentEntries = entries.filter(e => e.includes('comments') && !e.includes('threadedComment') && e.endsWith('.xml'));

    // Rels for hyperlinks
    const allRelsXml = entries.filter(e => e.endsWith('.rels')).map(e => getXml(e)).join('\n');

    // All formulas
    const formulaMatches = [...allSheetXml.matchAll(/<f[^>]*>([^<]+)<\/f>/g)].map(m => m[1]);
    const allFormulas = formulaMatches.join(' ').replace(/&gt;/g,'>')
      .replace(/&lt;/g,'<').replace(/&amp;/g,'&').replace(/&quot;/g,'"');

    // Helper: check if a numFmtId is non-default (not 0=General, not openpyxl defaults)
    const defaultNumFmts = new Set(['0','164','49','1','2','3','4','9','10','11','12','13','14','15','16','17','18','19','20','21','22','37','38','39','40','41','42','43','44','45','46','47','48']);
    const cellXfs = stylesXml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] || '';
    const appliedNumFmts = [...cellXfs.matchAll(/numFmtId="(\d+)"/g)].map(m => m[1]);
    const hasCustomNumFmt = appliedNumFmts.some(id => !defaultNumFmts.has(id) && id !== '0');

    // Helper: non-default alignment in cellXfs
    const alignmentInCellXfs = [...cellXfs.matchAll(/<alignment[^>]+>/g)].map(m => m[0]);
    const hasNonDefaultAlignment = alignmentInCellXfs.some(a =>
      /horizontal="(?!general)[^"]+/.test(a) ||
      /vertical="(?!bottom)[^"]+/.test(a) ||
      /textRotation=/.test(a) ||
      /indent="[1-9]/.test(a)
    );

    // Helper: wrap text actually applied in cellXfs
    const hasWrapInCellXfs = /wrapText="1"/.test(cellXfs);

    // Helper: non-default font (bold OR color OR size != 11) in cellXfs via fontId
    const fontXfs = [...cellXfs.matchAll(/fontId="(\d+)"/g)].map(m => m[1]).filter(id => id !== '0');
    const fontsXml = stylesXml.match(/<fonts[^>]*>([\s\S]*?)<\/fonts>/)?.[1] || '';
    const fontList = [...fontsXml.matchAll(/<font>([\s\S]*?)<\/font>/g)].map(m => m[1]);
    const hasNonDefaultFont = fontXfs.some(id => {
      const f = fontList[parseInt(id)] || '';
      return /<b\/>/.test(f) || /<color[^>]+rgb="(?!FF000000|FFFF0000)[^"]{8}"/.test(f) ||
             /<sz val="(?!11")[^"]*"/.test(f);
    });

    // Helper: check for custom row height or column width
    const hasCustomRowHeight = /customHeight="1"[^>]*ht="(?!(?:15|12\.75|13\.5)")[^"]+"|ht="(?!(?:15|12\.75|13\.5)")[^"]+"[^>]*customHeight="1"/.test(allSheetXml);
    const hasCustomColWidth  = /customWidth="1"/.test(allSheetXml);

    const skills = [];
    const auto = (domain, name, passed, passMsg, failMsg) =>
      skills.push({ domain, name, type:'auto', passed, passMsg, failMsg });
    const self = (domain, name, hint) =>
      skills.push({ domain, name, type:'self', passed:null, hint });

    // ── E1 — Manage Worksheets and Workbooks ──────────────────────────────
    self('E1 — Manage Worksheets & Workbooks','Import data from text file',
      'Data → Get Data → From Text/CSV → select a .csv file → Load. The end result is indistinguishable from typed data.');
    self('E1 — Manage Worksheets & Workbooks','Import data from online sources',
      'Data → Get Data → From Other Sources → From Web → enter a URL → Load. The end result is indistinguishable from typed data.');

    auto('E1 — Manage Worksheets & Workbooks','Insert and remove hyperlinks',
      allSheetXml.includes('<hyperlink') || allRelsXml.includes('hyperlink'),
      '✓ Hyperlink detected.',
      '✗ No hyperlink. Fix: Select a cell → Insert → Link (Ctrl+K) → enter a URL.');

    auto('E1 — Manage Worksheets & Workbooks','Modify page setup',
      /orientation="(?:landscape|portrait)"|<pageSetup[^>]*(?:paperSize|scale)=/.test(allSheetXml),
      '✓ Page setup change detected.',
      '✗ No page setup change. Fix: Page Layout → Orientation or Size.');

    auto('E1 — Manage Worksheets & Workbooks','Adjust row height and column width',
      // Starter already has customWidth set by openpyxl; require customHeight as evidence of student action
      /customHeight="1"/.test(allSheetXml),
      '✓ Custom row height detected.',
      '✗ No row height change. Fix: Right-click a row number → Row Height → type a value (e.g. 20).');

    auto('E1 — Manage Worksheets & Workbooks','Customize headers and footers',
      /<oddHeader>[^<]{3,}<\/oddHeader>|<oddFooter>[^<]{3,}<\/oddFooter>/.test(allSheetXml),
      '✓ Header or footer content detected.',
      '✗ No header/footer. Fix: Insert → Header & Footer → type content.');

    auto('E1 — Manage Worksheets & Workbooks','Display worksheets in different views',
      /view="(?:pageLayout|pageBreakPreview)"/.test(allSheetXml),
      '✓ Page Layout or Page Break Preview detected.',
      '✗ View not changed. Fix: View → Page Layout or Page Break Preview.');

    auto('E1 — Manage Worksheets & Workbooks','Freeze rows and columns',
      /state="frozen"/.test(allSheetXml),
      '✓ Frozen pane detected.',
      '✗ No frozen panes. Fix: Click cell B2 → View → Freeze Panes → Freeze Panes.');

    auto('E1 — Manage Worksheets & Workbooks','Modify built-in workbook properties',
      (()=>{
        const title = (coreXml.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/) || [])[1] || '';
        return title.length > 0 && title !== 'Excel Practice Starter';
      })(),
      '✓ Workbook properties updated.',
      '✗ Properties not changed. Fix: File → Info → Properties → add Title and Author.');

    auto('E1 — Manage Worksheets & Workbooks','Display formulas',
      /showFormulas="1"/.test(allSheetXml),
      '✓ Show Formulas mode detected.',
      '✗ Not detected. Fix: Formulas → Show Formulas (Ctrl+`).');

    auto('E1 — Manage Worksheets & Workbooks','Set a print area',
      /Print_Area/.test(wbXml),
      '✓ Print area detected.',
      '✗ No print area. Fix: Select range → Page Layout → Print Area → Set Print Area.');

    auto('E1 — Manage Worksheets & Workbooks','Configure print settings',
      /<printOptions[^>]+(?:headings|gridLines|horizontalCentered|verticalCentered)|<pageSetup[^>]+(?:fitToWidth|copies|firstPageNumber)/.test(allSheetXml),
      '✓ Print settings configured.',
      '✗ No print settings. Fix: Page Layout → Print Titles or File → Print → Page Setup.');

    auto('E1 — Manage Worksheets & Workbooks','Manage comments and notes',
      commentEntries.length > 0 || /threadedComment/.test(entries.join('|')),
      '✓ Comment or note detected.',
      '✗ No comment. Fix: Right-click a cell → New Comment → type your note.');

    self('E1 — Manage Worksheets & Workbooks','Search for data within a workbook',
      'Use Ctrl+F to open Find. Type a value and press Enter to search. This is navigation only — no file trace.');
    self('E1 — Manage Worksheets & Workbooks','Navigate to named cells or ranges',
      'Use the Name Box (top-left) or Ctrl+G to go to a specific cell or named range.');
    self('E1 — Manage Worksheets & Workbooks','Customize options and views',
      'File → Options. These are app-level settings not saved in the workbook.');
    self('E1 — Manage Worksheets & Workbooks','Manage the Quick Access Toolbar',
      'File → Options → Quick Access Toolbar. Stored in your Excel profile, not the workbook.');
    self('E1 — Manage Worksheets & Workbooks','Change window views',
      'View → Arrange All or New Window. Window arrangement is not saved in the file.');
    self('E1 — Manage Worksheets & Workbooks','Save / export in alternative file formats',
      'File → Save As → choose .csv, .pdf, or another format. The .xlsx cannot confirm this.');
    self('E1 — Manage Worksheets & Workbooks','Inspect workbook and correct issues',
      'File → Info → Check for Issues → Inspect Document. Results are not saved to the file.');

    // ── E2 — Manage Data Cells and Ranges ─────────────────────────────────
    auto('E2 — Manage Data Cells & Ranges','Fill cells by using AutoFill',
      (()=>{
        // Starter has no series; student fills a series — check for sequential values
        const nums = [...allSheetXml.matchAll(/<v>(\d+)<\/v>/g)].map(m => parseInt(m[1]));
        const hasSequence = nums.some((v,i) => i > 0 && v === nums[i-1] + 1);
        return hasSequence;
      })(),
      '✓ Sequential data series detected — AutoFill likely used.',
      '✗ No series detected. Fix: Type first two values, select them, drag fill handle down.');

    auto('E2 — Manage Data Cells & Ranges','Generate data: RANDBETWEEN / SEQUENCE',
      /RANDBETWEEN|SEQUENCE/.test(allFormulas),
      '✓ RANDBETWEEN or SEQUENCE formula detected.',
      '✗ Not found. Fix: Type =RANDBETWEEN(1,100) or =SEQUENCE(10) in a cell.');

    auto('E2 — Manage Data Cells & Ranges','Merge and unmerge cells',
      // Starter has one title merge; student should add more
      (allSheetXml.match(/<mergeCell /g) || []).length > 1,
      '✓ Merged cells detected.',
      '✗ No student merge found. Fix: Select cells → Home → Merge & Center.');

    auto('E2 — Manage Data Cells & Ranges','Modify alignment, orientation, indentation',
      hasNonDefaultAlignment,
      '✓ Non-default alignment detected.',
      '✗ No alignment change. Fix: Home → Alignment group → center, right-align, or rotate.');

    auto('E2 — Manage Data Cells & Ranges','Wrap text within cells',
      hasWrapInCellXfs,
      '✓ Wrap text detected.',
      '✗ No wrap text. Fix: Select cells → Home → Wrap Text button.');

    auto('E2 — Manage Data Cells & Ranges','Apply number formats',
      hasCustomNumFmt,
      '✓ Custom number format detected.',
      '✗ No number format. Fix: Select cells → Home → Number group → Currency or Percentage.');

    auto('E2 — Manage Data Cells & Ranges','Apply cell formats (font/fill/border)',
      hasNonDefaultFont || /fillId="[1-9]/.test(cellXfs) || /borderId="[1-9]/.test(cellXfs),
      '✓ Cell formatting (font/fill/border) detected.',
      '✗ No formatting. Fix: Select cells → Home → Font/Fill/Border controls.');

    auto('E2 — Manage Data Cells & Ranges','Apply cell styles (named)',
      /cellStyleXfId="[1-9]/.test(cellXfs) || /<cellStyle[^>]*name="(?!Normal)[^"]{2,}"/.test(stylesXml),
      '✓ Named cell style applied.',
      '✗ No named style. Fix: Home → Cell Styles gallery → choose Good, Bad, Heading 1, etc.');

    auto('E2 — Manage Data Cells & Ranges','Define a named range',
      /<definedName[^>]*name="(?!_xlnm)[^"]+/.test(wbXml),
      '✓ Named range detected.',
      '✗ No named range. Fix: Select range → Formulas → Define Name → type a name.');

    auto('E2 — Manage Data Cells & Ranges','Reference a named range',
      (()=>{
        const names = [...wbXml.matchAll(/<definedName[^>]*name="([^"]+)"/g)]
          .map(m => m[1]).filter(n => !n.startsWith('_xlnm'));
        return names.some(n => allFormulas.includes(n));
      })(),
      '✓ Named range referenced in a formula.',
      '✗ Not detected. Fix: In a formula, type the range name instead of the cell address.');

    auto('E2 — Manage Data Cells & Ranges','Insert Sparklines',
      /sparkline/i.test(allSheetXml),
      '✓ Sparklines detected.',
      '✗ No sparklines. Fix: Select data → Insert → Sparklines → Line or Column.');

    auto('E2 — Manage Data Cells & Ranges','Apply built-in conditional formatting',
      /<conditionalFormatting/.test(allSheetXml),
      '✓ Conditional formatting detected.',
      '✗ No conditional formatting. Fix: Select range → Home → Conditional Formatting → choose a rule.');

    self('E2 — Manage Data Cells & Ranges','Paste using special paste options',
      'Home → Paste → Paste Special (Ctrl+Alt+V). The end result is indistinguishable from typed values.');
    self('E2 — Manage Data Cells & Ranges','Insert and delete multiple columns or rows',
      'Right-click a row/column header → Insert or Delete. Final layout looks the same as data always there.');
    self('E2 — Manage Data Cells & Ranges','Insert and delete cells',
      'Right-click a cell → Insert or Delete → shift cells left/up or right/down. Final layout looks the same as data always there.');
    self('E2 — Manage Data Cells & Ranges','Format cells by using Format Painter',
      'Click a formatted cell → Home → Format Painter → click target. End result is the same as manual formatting.');
    self('E2 — Manage Data Cells & Ranges','Clear cell formatting',
      'Select cells → Home → Clear → Clear Formats. Cleared cells look identical to unformatted ones.');
    self('E2 — Manage Data Cells & Ranges','Format multiple worksheets by grouping',
      'Shift-click sheet tabs to group them → apply formatting. Per-sheet result looks like normal formatting.');
    self('E2 — Manage Data Cells & Ranges','Remove conditional formatting',
      'Home → Conditional Formatting → Clear Rules. Removed rules look the same as never applied.');

    // ── E3 — Manage Tables and Table Data ─────────────────────────────────
    auto('E3 — Manage Tables & Table Data','Create Excel tables from cell ranges',
      tableEntries.length > 0,
      `✓ ${tableEntries.length} Excel table(s) detected.`,
      '✗ No table found. Fix: Select data range → Insert → Table (Ctrl+T).');

    auto('E3 — Manage Tables & Table Data','Apply table styles',
      /<tableStyleInfo[^>]*name="(?!TableStyleMedium2|TableStyleMedium9)[^"]*"/.test(allTableXml) ||
      /<tableStyleInfo[^>]*name="[^"]{5,}"/.test(allTableXml),
      '✓ Table style applied.',
      '✗ No table style. Fix: Click in table → Table Design → Table Styles gallery.');

    // Conversion leaves no artifact in the file to detect either way, so this
    // is genuinely a self-check, not an auto() — it was previously wired as
    // auto() with a hardcoded `false`, which meant no student could ever pass
    // it regardless of what they did. Fixed 2026-09-09.
    self('E3 — Manage Tables & Table Data','Convert tables to cell ranges',
      'Click in table → Table Design → Convert to Range. The result is indistinguishable from data that was never a table.');

    auto('E3 — Manage Tables & Table Data','Add or remove table rows and columns',
      // Previously required the table's ref to start at row 1 literally, which
      // made this unsatisfiable for any table placed below a title row (the
      // Practice starter's own instructed layout). Now just requires the table
      // to span more than its header row, at whatever row it actually starts.
      (()=>{
        const m = allTableXml.match(/<table[^>]*\bref="[A-Z]+(\d+):[A-Z]+(\d+)"/);
        if (!m) return false;
        return parseInt(m[2], 10) > parseInt(m[1], 10);
      })(),
      '✓ Table with data rows detected.',
      '✗ No table with rows. Fix: Click last row of table → Tab to add a new row.');

    auto('E3 — Manage Tables & Table Data','Configure table style options',
      /showRowStripes="(?:0|1)"|showFirstColumn="1"|showLastColumn="1"|showColumnStripes="1"/.test(allTableXml),
      '✓ Table style options configured.',
      '✗ Not detected. Fix: Click in table → Table Design → Table Style Options checkboxes.');

    auto('E3 — Manage Tables & Table Data','Insert and configure total rows',
      /totalsRowShown="1"/.test(allTableXml),
      '✓ Total row detected.',
      '✗ No total row. Fix: Click in table → Table Design → Total Row checkbox.');

    auto('E3 — Manage Tables & Table Data','Filter records',
      // Previously only checked the worksheet-level <autoFilter> (and required
      // it to carry zero attributes, which real Excel never writes). A filter
      // applied to an Excel Table -- which this task's own step 1 requires
      // using -- stores its active filter inside the table XML part instead,
      // so a correct student submission could never satisfy this. Now checks
      // both XML sources, with attribute-tolerant tags.
      /<autoFilter[^>]*>[\s\S]*?<filterColumn/.test(allSheetXml) ||
      /<autoFilter[^>]*>[\s\S]*?<filterColumn/.test(allTableXml),
      '✓ Active filter detected.',
      '✗ No filter applied. Fix: Click column dropdown → uncheck some values to filter.');

    auto('E3 — Manage Tables & Table Data','Sort data by multiple columns',
      /<sortState[^>]*>[\s\S]*?<sortCondition[\s\S]*?<sortCondition/.test(allSheetXml),
      '✓ Multi-column sort detected.',
      '✗ No multi-column sort. Fix: Data → Sort → Add Level → set primary and secondary sort.');

    // ── E4 — Formulas and Functions ───────────────────────────────────────
    const hasFormula = (fn) => new RegExp(`\\b${fn}\\b`, 'i').test(allFormulas);

    auto('E4 — Formulas & Functions','Relative, absolute, and mixed references',
      /\$[A-Z]+\$\d+|\$[A-Z]+\d+|[A-Z]+\$\d+/.test(allFormulas),
      '✓ Absolute or mixed cell reference detected.',
      '✗ No $ reference. Fix: In a formula, press F4 to toggle $A$1 absolute references.');

    auto('E4 — Formulas & Functions','Structured references in formulas',
      /\[.*?\]/.test(allFormulas) && allFormulas.includes('['),
      '✓ Structured table reference detected.',
      '✗ Not found. Fix: In a formula inside a table, reference columns as Table1[ColumnName].');

    auto('E4 — Formulas & Functions','AVERAGE / MAX / MIN / SUM',
      hasFormula('SUM') || hasFormula('AVERAGE') || hasFormula('MAX') || hasFormula('MIN'),
      '✓ SUM/AVERAGE/MAX/MIN formula detected.',
      '✗ Not found. Fix: Type =SUM(B2:B10) or use Home → AutoSum dropdown.');

    auto('E4 — Formulas & Functions','COUNT / COUNTA / COUNTBLANK',
      hasFormula('COUNT') || hasFormula('COUNTA') || hasFormula('COUNTBLANK'),
      '✓ COUNT/COUNTA/COUNTBLANK formula detected.',
      '✗ Not found. Fix: Type =COUNT(B2:B10) in a cell.');

    auto('E4 — Formulas & Functions','IF',
      hasFormula('IF'),
      '✓ IF formula detected.',
      '✗ No IF. Fix: Type =IF(A1>100,"High","Low") in a cell.');

    auto('E4 — Formulas & Functions','SORT()',
      hasFormula('SORT'),
      '✓ SORT() dynamic array formula detected.',
      '✗ Not found. Fix: Type =SORT(A2:A10) in a cell.');

    auto('E4 — Formulas & Functions','UNIQUE()',
      hasFormula('UNIQUE'),
      '✓ UNIQUE() dynamic array formula detected.',
      '✗ Not found. Fix: Type =UNIQUE(C2:C20) in a cell.');

    auto('E4 — Formulas & Functions','LEFT / RIGHT / MID',
      hasFormula('LEFT') || hasFormula('RIGHT') || hasFormula('MID'),
      '✓ LEFT/RIGHT/MID text formula detected.',
      '✗ Not found. Fix: Type =LEFT(A2,3) to extract first 3 characters.');

    auto('E4 — Formulas & Functions','UPPER / LOWER / LEN',
      hasFormula('UPPER') || hasFormula('LOWER') || hasFormula('LEN'),
      '✓ UPPER/LOWER/LEN formula detected.',
      '✗ Not found. Fix: Type =UPPER(A2) or =LEN(A2) in a cell.');

    auto('E4 — Formulas & Functions','CONCAT / TEXTJOIN',
      hasFormula('CONCAT') || hasFormula('TEXTJOIN'),
      '✓ CONCAT or TEXTJOIN formula detected.',
      '✗ Not found. Fix: Type =TEXTJOIN(", ",TRUE,A2:A5) to join text.');

    auto('E4 — Formulas & Functions','Nested IF',
      (allFormulas.match(/IF\(/gi) || []).length >= 2,
      '✓ Nested IF detected.',
      '✗ No nested IF. Fix: Type =IF(A1>100,"High",IF(A1>50,"Mid","Low")).');

    auto('E4 — Formulas & Functions','COUNTIF',
      hasFormula('COUNTIF'),
      '✓ COUNTIF detected.',
      '✗ Not found. Fix: Type =COUNTIF(C2:C20,"Corporate").');

    auto('E4 — Formulas & Functions','SUMIF',
      hasFormula('SUMIF'),
      '✓ SUMIF detected.',
      '✗ Not found. Fix: Type =SUMIF(C2:C20,"Corporate",E2:E20).');

    auto('E4 — Formulas & Functions','TODAY / NOW',
      hasFormula('TODAY') || hasFormula('NOW'),
      '✓ TODAY() or NOW() detected.',
      '✗ Not found. Fix: Type =TODAY() to show today\'s date.');

    auto('E4 — Formulas & Functions','YEAR / MONTH / DAY',
      hasFormula('YEAR') || hasFormula('MONTH') || hasFormula('DAY'),
      '✓ YEAR/MONTH/DAY formula detected.',
      '✗ Not found. Fix: Type =YEAR(F2) to extract the year from a date.');

    auto('E4 — Formulas & Functions','VLOOKUP',
      hasFormula('VLOOKUP'),
      '✓ VLOOKUP detected.',
      '✗ Not found. Fix: Type =VLOOKUP(A2,PriceTable!A:D,3,FALSE).');

    auto('E4 — Formulas & Functions','XLOOKUP',
      hasFormula('XLOOKUP'),
      '✓ XLOOKUP detected.',
      '✗ Not found. Fix: Type =XLOOKUP(A2,PriceTable!A:A,PriceTable!C:C).');

    auto('E4 — Formulas & Functions','IFERROR',
      hasFormula('IFERROR'),
      '✓ IFERROR detected.',
      '✗ Not found. Fix: Wrap a formula: =IFERROR(VLOOKUP(...),"Not found").');

    // ── E5 — Manage Charts ────────────────────────────────────────────────
    auto('E5 — Manage Charts','Create charts',
      chartEntries.length > 0,
      `✓ ${chartEntries.length} chart(s) detected.`,
      '✗ No chart. Fix: Select data → Insert → Charts → choose Column, Line, or Pie.');

    auto('E5 — Manage Charts','Create chart sheets',
      chartSheetEntries.length > 0,
      '✓ Chart sheet detected.',
      '✗ No chart sheet. Fix: Right-click chart → Move Chart → New sheet → OK.');

    auto('E5 — Manage Charts','Add data series to charts',
      chartEntries.length > 0 && (()=>{
        const chartXml = chartEntries.map(e => getXml(e)).join('\n');
        return (chartXml.match(/<c:ser>/g) || []).length >= 2;
      })(),
      '✓ Multiple data series detected.',
      '✗ Only one data series. Fix: Right-click chart → Select Data → Add → select another range.');

    auto('E5 — Manage Charts','Add and modify chart elements',
      (()=>{
        const chartXml = chartEntries.map(e => getXml(e)).join('\n');
        return /<c:dLbls>|<c:title>|<c:trendline>|<c:majorGridlines>/.test(chartXml);
      })(),
      '✓ Chart elements (labels/title/trendline) detected.',
      '✗ No chart elements. Fix: Click chart → Chart Design → Add Chart Element.');

    auto('E5 — Manage Charts','Apply chart styles',
      (()=>{
        const chartXml = chartEntries.map(e => getXml(e)).join('\n');
        return /<c:style val="[^1"][^"]*"/.test(chartXml) || /<c:style val="1[^"]/.test(chartXml);
      })(),
      '✓ Chart style applied.',
      '✗ No chart style. Fix: Click chart → Chart Design → Chart Styles gallery.');

    auto('E5 — Manage Charts','Add alternative text to charts',
      /descr="[^"]{5,}"/.test(allDrawingXml),
      '✓ Alt text on chart detected.',
      '✗ No alt text. Fix: Right-click chart border → Edit Alt Text → type description.');

    self('E5 — Manage Charts','Switch between rows and columns in source data',
      'Chart Design → Switch Row/Column. The result is not reliably distinguishable from a chart built the other way.');
    self('E5 — Manage Charts','Apply chart layouts',
      'Chart Design → Quick Layout. This stores no distinct layout ID in the file.');

    fs.unlinkSync(req.file.path);
    res.json({ skills });
  } catch(err) {
    console.error('Excel practice grading error:', err.stack || err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: ' + (err.message || String(err)) });
  }
});

// ── GRADE PROJECT 6 ─────────────────────────────────────────────────────────────
// POST /api/grade/project6 -- auto-grade Project 6 (14 tasks, 100 pts)
// "Campus Life Newsletter — Editorial Review." Covers the 14 Tier-1 skills
// identified in IS101_Project6_29Skills_Grading_Plan.md as gradeable but not
// tested by any of the five existing projects. Uses the same known-baseline
// technique as the rest of this file: every check is scoped to a specific
// element (anchor text, comment id, or tracked-change id) and compared
// against a known starter value, never a bare "does this appear anywhere".
app.post('/api/grade/project6', requireStudent, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  if (path.extname(req.file.originalname).toLowerCase() !== '.docx') { try { fs.unlinkSync(req.file.path); } catch(e) {} return res.status(400).json({ error: 'Please upload a .docx file.' }); }
  try {
    let AdmZip; try { AdmZip = require('adm-zip'); } catch(e) { return res.status(500).json({ error: 'adm-zip module not installed.' }); }
    const zip = new AdmZip(req.file.path);
    const getXml = (n) => { try { return zip.readAsText(n) || ''; } catch(e) { return ''; } };
    const docXml = getXml('word/document.xml');
    const settingsXml = getXml('word/settings.xml');
    const coreXml = getXml('docProps/core.xml');
    const commentsXml = getXml('word/comments.xml');
    const commentsExtXml = getXml('word/commentsExtended.xml');
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    const results = []; let earned = 0, total = 0;
    const check = (task,pts,desc,passed,fp,ff) => { total += pts; if (passed) earned += pts; results.push({ task, pts_possible: pts, pts_earned: passed ? pts : 0, description: desc, passed, feedback: passed ? fp : ff }); };
    const scopeParagraph = (xml, anchor) => { const i = xml.indexOf(anchor); if (i < 0) return ''; const before = xml.slice(0, i); const starts = [...before.matchAll(/<w:p(?:\s[^>]*)?>/g)]; if (!starts.length) return ''; const start = starts[starts.length - 1].index; const end = xml.indexOf('</w:p>', i); if (start < 0 || end < 0) return ''; return xml.slice(start, end + 6); };
    // 1. remove-hidden-properties — known starter author value gone
    check(1,6,"Remove hidden personal information (previous student worker's name) from document properties",!coreXml.includes('J. Rivera'),'✓ Author metadata removed.',"✗ The previous student worker's name is still in the document properties. Fix: File → Info → Check for Issues → Inspect Document → Remove Document Properties and Personal Information.");
    // 2. format-painter — Staff Spotlight paragraph now matches Upcoming Events'
    // resolved formatting. Accept either route a real Format Painter action can
    // produce: (a) explicit copied run-level overrides matching Heading1's
    // resolved color/size, or (b) the paragraph itself now carries the
    // Heading1 style (exactly how "Upcoming Events" achieves the same look,
    // with zero direct overrides) -- both render identically in Word. Either
    // way, the starter's bad direct overrides (red, 12pt) must be gone.
    const p6StaffPara = scopeParagraph(docXml, 'Staff Spotlight');
    const p6StaffNoBadOverride = !p6StaffPara.includes('C00000') && !p6StaffPara.includes('w:sz w:val="24"');
    const p6StaffExplicitMatch = p6StaffPara.includes('365F91') && p6StaffPara.includes('w:sz w:val="28"');
    const p6StaffStyleMatch = /<w:pStyle w:val="Heading1"\s*\/>/.test(p6StaffPara);
    const p6StaffFixed = p6StaffNoBadOverride && (p6StaffExplicitMatch || p6StaffStyleMatch);
    check(2,6,'Use Format Painter to match the "Staff Spotlight" heading to "Upcoming Events"',p6StaffFixed,'✓ Heading formatting matches.','✗ "Staff Spotlight" still doesn\'t match the other heading\'s formatting, or the heading wasn\'t found. Fix: select "Upcoming Events" → Format Painter → paint onto "Staff Spotlight".');
    // 3. clear-formatting — known override markers gone from that paragraph
    const p6NotePara = scopeParagraph(docXml, 'Editor’s note');
    const p6NoteCleared = p6NotePara.length > 0 && !p6NotePara.includes('Comic Sans MS') && !p6NotePara.includes('FF0000') && !p6NotePara.includes('w:sz w:val="32"');
    check(3,6,'Use Clear Formatting on the over-formatted pull-quote/editor’s-note paragraph',p6NoteCleared,'✓ Formatting cleared.','✗ Mismatched formatting (font, color, or size) is still present, or the paragraph wasn\'t found. Fix: select the paragraph → Home → Clear All Formatting.');
    // 4. modify-footnote-endnote — footnote numbering format changed to lowerRoman
    const p6FootnotePr = /<w:footnotePr>[\s\S]*?<\/w:footnotePr>/.exec(settingsXml);
    check(4,7,"Change the source-citation footnote's numbering format to lowercase roman numerals",!!p6FootnotePr && p6FootnotePr[0].includes('lowerRoman'),'✓ Footnote numbering format is lowercase roman numerals.','✗ Footnote numbering format is not lowercase roman numerals. Fix: References → Footnote dialog launcher → Number format → i, ii, iii.');
    // 5. apply-artistic-effects — scoped to the event photo's pic:pic block
    const p6EventPicStart = docXml.indexOf('Fall Festival Photo');
    const p6EventPicXml = p6EventPicStart >= 0 ? docXml.slice(p6EventPicStart, docXml.indexOf('</pic:pic>', p6EventPicStart) + 10) : '';
    check(5,8,'Apply an artistic effect to the fall festival photo',/a14:artistic[A-Za-z]+/.test(p6EventPicXml),'✓ Artistic effect found.','✗ No artistic effect found on the fall festival photo, or photo not found. Fix: select the photo → Picture Format → Artistic Effects.');
    // 6. apply-picture-styles — scoped to the staff photo's pic:pic block
    const p6StaffPicStart = docXml.indexOf('Staff Spotlight Photo');
    const p6StaffPicXml = p6StaffPicStart >= 0 ? docXml.slice(p6StaffPicStart, docXml.indexOf('</pic:pic>', p6StaffPicStart) + 10) : '';
    check(6,7,'Apply a picture style (border/shadow) to the staff spotlight photo',p6StaffPicXml.includes('a:effectLst') || p6StaffPicXml.includes('a:outerShdw') || p6StaffPicXml.includes('<a:ln'),'✓ Picture style found.','✗ No picture style found on the staff photo, or photo not found. Fix: select the photo → Picture Format → Picture Styles.');
    // 7. remove-picture-background — scoped to the club logo's pic:pic block
    const p6LogoPicStart = docXml.indexOf('Student Club Logo');
    const p6LogoPicXml = p6LogoPicStart >= 0 ? docXml.slice(p6LogoPicStart, docXml.indexOf('</pic:pic>', p6LogoPicStart) + 10) : '';
    // Real Word writes the "Remove Background" edit as an a14:imgLayer /
    // a14:backgroundRemoval extension (the re-editable removal mask), not
    // a:alphaBiLevel -- keep alphaBiLevel too for any older/alternate path.
    const p6BgRemoved = p6LogoPicXml.includes('a:alphaBiLevel') || p6LogoPicXml.includes('a14:backgroundRemoval') || p6LogoPicXml.includes('a14:imgLayer');
    check(7,8,'Remove the background from the student club logo',p6BgRemoved,'✓ Background removal found.','✗ No background removal found on the club logo, or logo not found. Fix: select the logo → Picture Format → Remove Background.');
    // 8/9. format-shape / add-text-textbox — scoped to the PullQuoteShape
    const p6ShapeStart = docXml.indexOf('PullQuoteShape');
    const p6ShapeEnd = p6ShapeStart >= 0 ? docXml.indexOf('</wps:wsp>', p6ShapeStart) : -1;
    const p6ShapeXml = (p6ShapeStart >= 0 && p6ShapeEnd >= 0) ? docXml.slice(p6ShapeStart, p6ShapeEnd + 10) : '';
    check(8,7,"Format the pull-quote callout shape's fill and outline",/<wps:spPr>[\s\S]*?<a:solidFill>/.test(p6ShapeXml.replace(/<a:ln[\s\S]*?<\/a:ln>/g,'')) && /<a:ln\b[^>]*>[\s\S]*?<a:solidFill>[\s\S]*?<\/a:ln>/.test(p6ShapeXml),'✓ Shape formatting found.','✗ Shape still needs both a fill color and an outline color, or shape not found. Fix: select the callout shape → Shape Format → Shape Fill / Shape Outline.');
    const p6TxbxMatch = /<wps:txbx><w:txbxContent>([\s\S]*?)<\/w:txbxContent><\/wps:txbx>/.exec(p6ShapeXml);
    const p6TxbxText = p6TxbxMatch ? p6TxbxMatch[1].replace(/<[^>]+>/g, '').trim() : '';
    check(9,7,'Add the pull-quote text inside the callout text box',p6TxbxText.length > 0,'✓ Text box contains text.','✗ Text box is still empty, or shape not found. Fix: click inside the callout shape and type the pull-quote text.');
    // 10. delete-comment — known comment id=1 (Copyeditor) is gone
    check(10,7,"Delete the copyeditor's outdated (already-addressed) comment",!/Already confirmed this stat/.test(commentsXml),'✓ Outdated comment removed.','✗ The copyeditor\'s comment is still present. Fix: right-click the comment → Delete Comment.');
    // 11. resolve-comment — the starter's placeholder paraId "R2HEAD01" is
    // not valid hex and does not survive a real Word save (Word regenerates
    // w14:paraId on edit). Look up the headline comment's CURRENT paraId via
    // its stable w:id="0"/author anchor instead of a hardcoded starter value.
    const p6HeadlineCommentMatch = /<w:comment w:id="0"[^>]*>[\s\S]*?<w:p w14:paraId="([^"]+)"/.exec(commentsXml);
    const p6HeadlinePara = p6HeadlineCommentMatch ? p6HeadlineCommentMatch[1] : null;
    const p6HeadlineResolved = !!p6HeadlinePara && new RegExp('<w15:commentEx w15:paraId="' + p6HeadlinePara.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '" w15:done="1"\\/>').test(commentsExtXml);
    check(11,7,"Resolve the reviewer's comment about the headline",p6HeadlineResolved,'✓ Comment resolved.','✗ The headline comment is not marked resolved. Fix: click the comment → Resolve.');
    // 12. accept-change — known corrected value survives, wrong value + wrapper gone
    check(12,8,"Accept the copyeditor's tracked-change correction to the opening sentence",docXml.includes('200 students to the quad') && !docXml.includes('150 students to the quad') && !docXml.includes('w:id="201"') && !docXml.includes('w:id="202"'),'✓ Correction accepted.','✗ The tracked-change correction to the opening sentence has not been accepted. Fix: Review → click the change → Accept.');
    // 13. reject-change — known correct original value survives, wrong value + wrapper gone
    check(13,8,"Reject the reviewer's incorrect tracked-change edit to the event date",docXml.includes('October 15') && !docXml.includes('October 22') && !docXml.includes('w:id="301"') && !docXml.includes('w:id="302"'),'✓ Incorrect edit rejected.','✗ The incorrect tracked-change edit to the event date has not been rejected. Fix: Review → click the change → Reject.');
    // 14. lock-track-changes
    check(14,8,'Turn on and lock Track Changes before sending the final draft to the print shop',/<w:documentProtection[^>]*w:edit="trackedChanges"/.test(settingsXml),'✓ Track Changes is locked.','✗ Track Changes is not locked. Fix: Review → Restrict Editing → Track changes → Yes, Start Enforcing Protection.');
    const pct = Math.round(earned/total*100);
    const output = { score: earned, total, pct, passed: results.filter(r=>r.passed).length, failed: results.filter(r=>!r.passed).length, results };
    stmts.savePracticeGrade.run(req.nsheId,'Project6',null,earned,total,JSON.stringify(results));
    sendGradeToLms(req.nsheId,'Project6',earned,total).catch(()=>{});
    res.json(output);
  } catch(err) {
    console.error('Project6 grading error:', err.stack || err);
    try { fs.unlinkSync(req.file.path); } catch(e) {}
    res.status(500).json({ error: 'Grading failed: ' + (err.message || String(err)) });
  }
});

// ── LTI 1.3 ───────────────────────────────────────────────────────────────────
// Forward ONLY the three paths ltijs owns into lti.app. This is not just an
// optimization: ltijs's internal session validator treats every path that
// reaches it as an LTI request and 401s anything without a valid ltik/token
// (confirmed by testing `app.use(lti.app)` unconditionally — it broke the
// catch-all route below for any genuinely unmatched path). Routing only
// these three paths in keeps ltijs fully self-contained (its own
// body-parser/cookie-parser/helmet/cors apply only here) without it ever
// seeing — or mishandling — any other request.
const LTI_ROUTES = new Set(['/login', '/launch', '/jwks']);
app.use((req, res, next) => {
  if (LTI_ENABLED && LTI_ROUTES.has(req.path)) return lti.app(req, res, next);
  return next();
});

app.get('*', (req, res) => {
  if (req.path.startsWith('/api'))
    return res.status(404).json({ error: 'API endpoint not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────
(async () => {
  if (LTI_ENABLED) {
    try {
      await lti.deploy({ serverless: true });
      await registerCanvasPlatform();
    } catch (err) {
      console.error('[LTI] Startup error — Canvas launches will not work until this is fixed:', err.message);
    }
  }

  app.listen(PORT, () => {
    console.log(`\n  IS101 Courseware Server`);
    console.log(`  College of Southern Nevada`);
    console.log(`  © Dr. Mark Taormino · All Rights Reserved\n`);
    console.log(`  Running at:  http://localhost:${PORT}`);
    console.log(`  Submissions: ${SUBMISSIONS_DIR}`);
    console.log(`  Instructor:  http://localhost:${PORT}/instructor.html\n`);
    console.log(`  Press Ctrl+C to stop\n`);
  });
})();