// The timetable's Clinical Lab button (lab-link.js), in a simulated browser
// with a stand-in auth client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what) { for (let i = 0; i < 300; i++) { if (check()) return; await sleep(10); } throw new Error(`Timed out waiting for ${what}`); }

function boot({ editor }) {
  const dom = new JSDOM('<nav><div class="navbar-actions"><button id="role-account-btn">Swap-Request</button></div></nav>',
    { url: 'https://staging.example/', runScripts: 'outside-only' });
  const { window } = dom;
  const calls = { signIn: 0, toasts: [] };
  let listener;
  window.TIMETABLE_ENVIRONMENT = { adminEmail: 'dvmprogram@ucalgary.ca' };
  window.Timetable = { openSignInModal: () => { calls.signIn++; }, showToast: (m, e) => calls.toasts.push([m, !!e]) };
  window.TIMETABLE_SUPABASE = {
    auth: { onAuthStateChange: cb => { listener = cb; setTimeout(() => cb('INITIAL_SESSION', null), 0); } },
    rpc: async () => ({ data: editor() }),
  };
  window.eval(readFileSync('lab-link.js', 'utf8'));
  const signIn = async email => { listener('SIGNED_IN', email ? { user: { email } } : null); await sleep(20); };
  return { window, calls, signIn, $: id => window.document.getElementById(id) };
}

test('the Clinical Lab button is there for everyone, next to Sign In', async () => {
  const { window, $ } = boot({ editor: () => false });
  await until(() => $('clinical-lab-btn'), 'Clinical Lab button');
  const btns = [...window.document.querySelectorAll('.navbar-actions button')].map(b => b.textContent);
  assert.deepEqual(btns, ['Swap-Request', 'Labs Schedule'], 'Swap-Request stays first; Labs Schedule sits beside it');
  assert.equal($('clinical-editor-btn'), null, 'no admin button while signed out');
});

test('signed out: Clinical Lab opens the normal Sign In form', async () => {
  const { calls, $ } = boot({ editor: () => false });
  await until(() => $('clinical-lab-btn'), 'Clinical Lab button');
  $('clinical-lab-btn').click();
  await sleep(10);
  assert.equal(calls.signIn, 1);
  assert.match(calls.toasts[0][0], /Sign in as the Clinical Scheduler/);
});

test('someone who is not the Clinical Scheduler is told so; the admin also gets the chooser', async () => {
  const t = boot({ editor: () => false });
  await until(() => t.$('clinical-lab-btn'), 'start-up');
  await t.signIn('someone@ucalgary.ca');
  t.$('clinical-lab-btn').click();
  await sleep(20);
  assert.match(t.calls.toasts.at(-1)[0], /only open to the Clinical Scheduler/);
  await t.signIn('dvmprogram@ucalgary.ca');
  assert.equal(t.$('clinical-editor-btn').style.display, '', 'admin sees Clinical Scheduler');
  const toastsBefore = t.calls.toasts.length;
  t.$('clinical-lab-btn').click();
  await sleep(20);
  assert.equal(t.calls.toasts.length, toastsBefore, 'the admin is sent to the lab page (view only), not turned away');
  await t.signIn(null);
  assert.equal(t.$('clinical-editor-btn').style.display, 'none', 'and it goes away on sign-out');
});
