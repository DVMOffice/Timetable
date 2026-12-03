// lab-link.js — the timetable's way into the Lab Scheduling screen.
// A "Labs Schedule" button sits in the top bar next to Sign In, for everyone:
//   - signed out          → opens the normal Sign In form, then goes to the lab
//                           screen if that account is the Clinical Scheduler
//   - Clinical Scheduler  → opens the lab screen
//   - anyone else         → explains that only the Clinical Scheduler can open it
// The admin also gets a "Clinical Scheduler" button to choose who that is.
// The bottom-bar Administrator Login is unchanged. The database decides access.
(function () {
  'use strict';
  const client = window.TIMETABLE_SUPABASE;
  if (!client) return;
  const env = window.TIMETABLE_ENVIRONMENT || {};
  const WANTS_LAB = 'timetable_wants_lab';
  const LAB_PAGE = 'lab-scheduling.html';
  let session = null;

  const toast = (msg, err) => (window.Timetable?.showToast ? window.Timetable.showToast(msg, err) : alert(msg));
  const isEditor = async () => { const { data } = await client.rpc('is_clinical_editor'); return data === true; };

  function ensureButton(id, label, title, onClick, { append = false } = {}) {
    const bar = document.querySelector('.navbar-actions');
    if (!bar) return null;
    let b = document.getElementById(id);
    if (!b) {
      b = document.createElement('button');
      b.id = id; b.className = 'admin-login-btn';
      b.addEventListener('click', onClick);
      if (append) bar.appendChild(b); else bar.insertBefore(b, bar.firstChild);
    }
    b.textContent = label; b.title = title; b.style.display = '';
    return b;
  }

  async function openLab() {
    // While open for testing, anyone goes straight in, signed in or not.
    const { data: open } = await client.rpc('lab_open_for_testing');
    if (open === true) { window.location.href = LAB_PAGE; return; }
    if (!session) {
      // Not signed in: the same Sign In form as the rest of the timetable.
      try { sessionStorage.setItem(WANTS_LAB, '1'); } catch (e) {}
      if (window.Timetable?.openSignInModal) window.Timetable.openSignInModal();
      toast('Sign in as the Clinical Scheduler to open the lab schedule');
      return;
    }
    if (await isEditor()) { window.location.href = LAB_PAGE; return; }
    if (session.user.email === env.adminEmail) {
      // The admin opens it in view-only mode; only the Clinical Scheduler can change it.
      window.location.href = LAB_PAGE;
    } else {
      toast('The lab schedule is only open to the Clinical Scheduler.', true);
    }
  }

  async function chooseEditor() {
    const { data, error } = await client.from('clinical_editor').select('email').maybeSingle();
    if (error) { alert(`Couldn't read the Clinical Scheduler: ${error.message}`); return; }
    const next = prompt('Clinical Scheduler email:', data?.email || '');
    if (next === null) return;
    const email = next.trim().toLowerCase();
    if (!/^[^@\s]+@ucalgary\.ca$/.test(email)) { alert('Please enter a @ucalgary.ca email.'); return; }
    const { error: e2 } = await client.from('clinical_editor').update({ email, set_by: env.adminEmail || 'admin', set_at: new Date().toISOString() }).eq('singleton', true);
    if (e2) { alert(`Couldn't change it: ${e2.message}`); return; }
    if (window.Timetable?.logAdminAudit) window.Timetable.logAdminAudit('clinical_editor_changed', `Clinical Scheduler set to ${email}`, { email });
    alert(`Done. ${email} is now the Clinical Scheduler.`);
  }

  async function update(s) {
    session = s;
    ensureButton('clinical-lab-btn', 'Labs Schedule', 'Open the Spy Hill lab schedule (Clinical Scheduler only)', openLab, { append: true });
    const adminBtn = document.getElementById('clinical-editor-btn');
    if (s && s.user.email === env.adminEmail) {
      ensureButton('clinical-editor-btn', 'Clinical Scheduler', 'Choose who edits the lab schedule', chooseEditor, { append: true });
    } else if (adminBtn) adminBtn.style.display = 'none';
    // Came here from the Labs Schedule button while signed out: continue once signed in.
    let wanted = false;
    try { wanted = sessionStorage.getItem(WANTS_LAB) === '1'; } catch (e) {}
    if (s && wanted) {
      try { sessionStorage.removeItem(WANTS_LAB); } catch (e) {}
      if (s.user.email === env.adminEmail || await isEditor()) window.location.href = LAB_PAGE;
      else toast('This account isn\'t the Clinical Scheduler, so the lab schedule stays closed.', true);
    }
  }

  client.auth.onAuthStateChange((_event, s) => { setTimeout(() => update(s), 0); });
})();
