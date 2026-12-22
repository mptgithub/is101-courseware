/* project-complete.js (Dec 2026) — "Mark complete" buttons on project pages.
   Word/Excel projects are saved with /api/progress/checklist (ids proj-…) and do not change the unit %.
   Unit 1 / Unit 4 projects are the existing project steps (/api/progress/step), so they count like the
   checkmark inside the unit. The Start Here page shows the result as lights. */
(function () {
  var page = (location.pathname.split('/').pop() || '').toLowerCase();

  var WORD = {
    'is101_core1_grader_06152026_2119.html': 'proj-w-core1',
    'is101_core2_grader_06162026_0006.html': 'proj-w-core2',
    'is101_project5_grader_06172026.html': 'proj-w-p5',
    'is101_project6_grader_09082026.html': 'proj-w-p6',
    'is101_var1_grader_06162026_0006.html': 'proj-w-var1',
    'is101_var2_grader_06162026_0006.html': 'proj-w-var2'
  };
  var EXCEL = {
    'is101_excel_core1_grader_06222026_1122.html': 'proj-e-core1',
    'is101_excel_core2_grader_06222026_1122.html': 'proj-e-core2',
    'is101_excel_var1_grader_06222026_1122.html': 'proj-e-var1',
    'is101_excel_var2_grader_06222026_1122.html': 'proj-e-var2'
  };
  var STEP_PAGES = {
    'is101_commuters_dilemma_assignment.html': { id: 'ai-t2-assignment', unitId: '1', topicId: 'ai-t2', stepIdx: 2 },
    'is101_unit4_ai_presentation_assignment.html': { id: 'u4-ai-presentation', unitId: '4', topicId: 'u4-t1', stepIdx: 0 },
    'is101_unit4_ai_excel_project_assignment.html': { id: 'u4-ai-excel', unitId: '4', topicId: 'u4-t1', stepIdx: 1 },
    'is101_unit4_ai_agent_options.html': { id: 'u4-agent-build', unitId: '4', topicId: 'u4-t2', stepIdx: 1 },
    'is101_unit4_weekend_scout_assignment.html': { id: 'u4-agent-build', unitId: '4', topicId: 'u4-t2', stepIdx: 1 },
    'is101_unit4_canvas_monitor_lab.html': { id: 'u4-agent-build', unitId: '4', topicId: 'u4-t2', stepIdx: 1 }
  };

  function token() { try { return localStorage.getItem('is101_token') || sessionStorage.getItem('is101_token') || sessionStorage.getItem('sessionToken') || null; } catch (e) { return null; } }
  function student() { try { return localStorage.getItem('is101_nshe') || ''; } catch (e) { return ''; } }

  var css = document.createElement('style');
  css.textContent =
    '.pc-btn{display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:8px 16px;border-radius:10px;border:2px solid #34506A;background:#FFFFFF;color:#34506A;font:700 15px/1.2 "DM Sans",system-ui,sans-serif;cursor:pointer}' +
    '.pc-btn:hover{background:#EEF2F6}' +
    '.pc-btn[aria-pressed="true"]{background:#15803D;border-color:#15803D;color:#FFFFFF}' +
    '.pc-btn[aria-pressed="true"]:hover{background:#166534}' +
    '.pc-btn:focus-visible{outline:3px solid #D4A640;outline-offset:2px}' +
    '.pc-box{width:18px;height:18px;border-radius:4px;border:2px solid currentColor;display:inline-flex;align-items:center;justify-content:center;font-size:14px;line-height:1}' +
    '.pc-note{display:block;margin-top:6px;font:400 13px/1.4 "DM Sans",system-ui,sans-serif;color:#56677E}' +
    '.pc-wrap{display:flex;flex-direction:column;gap:10px}' +
    '.pc-wrap>.project-card{flex:1}' +
    '.pc-cardbar{padding:0 2px}' +
    '.pc-panel{max-width:760px;margin:28px auto;padding:18px 22px;border:2px solid #34506A;border-radius:14px;background:#F7F9FB;text-align:center;font:400 16px/1.5 "DM Sans",system-ui,sans-serif;color:#1F2A37}' +
    '.pc-panel h2{margin:0 0 6px;font:700 19px/1.3 "DM Sans",system-ui,sans-serif;color:#34506A}' +
    '.pc-panel p{margin:0 0 12px}';
  document.head.appendChild(css);

  function makeButton(label) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'pc-btn'; b.setAttribute('aria-pressed', 'false');
    b.innerHTML = '<span class="pc-box" aria-hidden="true"></span><span class="pc-txt"></span>';
    b.setAttribute('data-label', label || 'Mark project complete');
    return b;
  }
  function paintBtn(b, on) {
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.querySelector('.pc-box').textContent = on ? '\u2713' : '';
    b.querySelector('.pc-txt').textContent = on ? 'Completed \u2014 click to undo' : b.getAttribute('data-label');
  }
  function note(el, text) { var n = el.querySelector('.pc-note'); if (!n) { n = document.createElement('span'); n.className = 'pc-note'; n.setAttribute('aria-live', 'polite'); el.appendChild(n); } n.textContent = text || ''; }

  function setChkLocal(id, on) { var k = 'is101_projchk_' + (student() || 'anon'); try { var o = JSON.parse(localStorage.getItem(k) || '{}'); if (on) o[id] = true; else delete o[id]; localStorage.setItem(k, JSON.stringify(o)); } catch (e) {} }
  function getChkLocal(id) { try { return !!JSON.parse(localStorage.getItem('is101_projchk_' + (student() || 'anon')) || '{}')[id]; } catch (e) { return false; } }
  function setStepLocal(id, on) { var k = 'is101_progress_' + student(); try { var o = JSON.parse(localStorage.getItem(k) || '{}'); if (on) o[id] = true; else delete o[id]; localStorage.setItem(k, JSON.stringify(o)); } catch (e) {} }
  function getStepLocal(id) { try { return !!JSON.parse(localStorage.getItem('is101_progress_' + student()) || '{}')[id]; } catch (e) { return false; } }

  var server = null;
  function loadServer() {
    var t = token(); if (!t) return Promise.resolve(null);
    return fetch('/api/progress', { headers: { 'x-session-token': t } }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
  }
  function serverHasChk(d, id) { if (!d || !d.checklist) return null; return d.checklist.some(function (row) { for (var k in row) if (row[k] === id) return true; return false; }); }
  function serverHasStep(d, s) { if (!d || !d.steps) return null; return d.steps.some(function (row) { return String(row.unit_id) === String(s.unitId) && String(row.topic_id) === s.topicId && Number(row.step_idx) === s.stepIdx && (row.completed === undefined || !!row.completed); }); }

  function wireChk(b, holder, id) {
    var on = getChkLocal(id);
    var sv = serverHasChk(server, id); if (sv !== null) { on = sv; setChkLocal(id, on); }
    paintBtn(b, on);
    b.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      var t = token(); if (!t) { note(holder, 'Sign in on the Start Here page first so your progress can be saved.'); return; }
      var next = b.getAttribute('aria-pressed') !== 'true';
      paintBtn(b, next); setChkLocal(id, next);
      fetch('/api/progress/checklist', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-session-token': t }, body: JSON.stringify({ stepId: id, checked: next }) })
        .then(function (r) { if (!r.ok) throw 0; note(holder, next ? 'Saved. It now shows as complete on the Start Here page.' : 'Saved. Marked as not complete.'); })
        .catch(function () { note(holder, 'Could not save right now. Please sign in again on the Start Here page and try again.'); });
    });
  }
  function wireStep(b, holder, s) {
    var on = getStepLocal(s.id);
    var sv = serverHasStep(server, s); if (sv !== null) { on = sv; setStepLocal(s.id, on); }
    paintBtn(b, on);
    b.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      var t = token(); if (!t) { note(holder, 'Sign in on the Start Here page first so your progress can be saved.'); return; }
      var next = b.getAttribute('aria-pressed') !== 'true';
      paintBtn(b, next); setStepLocal(s.id, next);
      fetch('/api/progress/step', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-session-token': t }, body: JSON.stringify({ unitId: s.unitId, topicId: s.topicId, stepIdx: s.stepIdx, completed: next }) })
        .then(function (r) { if (!r.ok) throw 0; note(holder, next ? 'Saved. This project now counts as complete on the Start Here page.' : 'Saved. Marked as not complete.'); })
        .catch(function () { note(holder, 'Could not save right now. Please sign in again on the Start Here page and try again.'); });
    });
  }

  function buildWordList() {
    document.querySelectorAll('a.project-card').forEach(function (a) {
      var file = (a.getAttribute('href') || '').split('/').pop().toLowerCase(); var id = WORD[file]; if (!id || a.parentNode.classList.contains('pc-wrap')) return;
      var wrap = document.createElement('div'); wrap.className = 'pc-wrap'; a.parentNode.insertBefore(wrap, a); wrap.appendChild(a);
      var bar = document.createElement('div'); bar.className = 'pc-cardbar'; wrap.appendChild(bar);
      var title = (a.querySelector('.project-num') || {}).textContent || 'project';
      var b = makeButton('Mark complete'); b.setAttribute('aria-label', 'Mark ' + title.trim() + ' complete'); bar.appendChild(b); wireChk(b, bar, id);
    });
  }
  function buildExcelList() {
    document.querySelectorAll('.proj-card').forEach(function (card) {
      var g = card.querySelector('a[href*="Grader"]'); if (!g) return;
      var id = EXCEL[(g.getAttribute('href') || '').split('/').pop().toLowerCase()]; if (!id || card.querySelector('.pc-btn')) return;
      var acts = card.querySelector('.proj-actions') || card;
      var holder = document.createElement('div'); holder.className = 'pc-cardbar'; holder.style.marginTop = '10px'; acts.parentNode.insertBefore(holder, acts.nextSibling);
      var title = (card.querySelector('h3') || {}).textContent || 'project';
      var b = makeButton('Mark complete'); b.setAttribute('aria-label', 'Mark Excel ' + title.trim() + ' complete'); holder.appendChild(b); wireChk(b, holder, id);
    });
  }
  function buildPanel(kind, ref) {
    if (document.querySelector('.pc-panel')) return;
    var p = document.createElement('section'); p.className = 'pc-panel'; p.setAttribute('aria-label', 'Project completion');
    p.innerHTML = '<h2>Finished this project?</h2><p>When you have completed and submitted it, mark it complete. It will show on your Start Here page.</p>';
    var b = makeButton('Mark project complete'); p.appendChild(b);
    var foot = document.querySelector('footer');
    if (foot && foot.parentNode) foot.parentNode.insertBefore(p, foot); else (document.querySelector('main') || document.body).appendChild(p);
    if (kind === 'chk') wireChk(b, p, ref); else wireStep(b, p, ref);
  }

  function go() {
    loadServer().then(function (d) {
      server = d;
      if (page.indexOf('is101_word_projects') === 0) buildWordList();
      else if (page.indexOf('is101_excel_projects') === 0) buildExcelList();
      else if (STEP_PAGES[page]) buildPanel('step', STEP_PAGES[page]);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();
