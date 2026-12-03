// app.js — 2026-2027 UCVM Timetable main orchestration logic

(async function() {
  'use strict';

  // ════════════════════════════════════════════════════════════
  // FIREBASE SETUP
  // ════════════════════════════════════════════════════════════
  
  const environment = window.TIMETABLE_ENVIRONMENT;
  if (!environment || !['staging', 'production'].includes(environment.name) ||
      !environment.adminEmail || !environment.firebaseConfig || !environment.firebaseConfig.projectId) {
    throw new Error('Missing or invalid environment.js. Refusing to select a Firebase project.');
  }
  const APP_ENV = environment.name;
  const firebaseConfig = environment.firebaseConfig;


  firebase.initializeApp(firebaseConfig);
  const db = firebase.firestore();
  // Minimal export surface so layered files (auth-roles.js, change-requests.js,
  // approvals.js) can reuse this Firestore instance and the existing
  // escapeHtml/showToast helpers instead of re-implementing them. escapeHtml
  // and showToast are function declarations, so they're hoisted and already
  // fully defined at this point even though they're written further below.
  window.Timetable = { db, escapeHtml, showToast, APP_ENV, ADMIN_EMAIL: environment.adminEmail };
  // Cache reads/writes locally (IndexedDB) so a repeat visit hydrates from
  // disk instead of re-downloading the whole dataset from the server.
  // synchronizeTabs:true is required here — the sentinel-doc cache-first
  // check below (SESSIONS DATA section) uses localStorage, which is
  // shared across every tab of this browser, to decide whether it's safe
  // to read from Firestore's LOCAL cache instead of the server. Without
  // synchronizeTabs, only the first tab actually gets the persisted disk
  // cache — every other tab silently falls back to an empty per-tab
  // memory-only cache, so a {source:'cache'} read in that second tab
  // would wrongly resolve with 0 docs instead of throwing, since
  // localStorage still says "this version is cached" even though this
  // particular tab has nothing. synchronizeTabs lets every open tab share
  // the one real persisted cache, so this check is valid regardless of
  // how many tabs are open. Falls back to network-only (no functional
  // change) if the browser doesn't support persistence at all.
  db.enablePersistence({ synchronizeTabs: true }).catch(err => {
    if (err.code === 'failed-precondition') {
      console.warn('[Firestore] Offline cache unavailable in this tab; running without it.');
    } else if (err.code === 'unimplemented') {
      console.warn('[Firestore] Offline cache not supported in this browser; running without it.');
    } else {
      console.error('[Firestore] enablePersistence error', err);
    }
  });
  const SESSIONS_COL  = 'sessions';
  const HISTORY_COL   = 'sessions_history';
  const CHANGELOG_COL = 'change_log';
  const ROSTER_COL    = 'roster';
  const SETTINGS_COL  = 'settings';
  // Collection names, so change-requests.js/approvals.js write to the same
  // places (and log to the same history/changelog) as a direct admin edit.
  Object.assign(window.Timetable, { SESSIONS_COL, HISTORY_COL, CHANGELOG_COL, SETTINGS_COL });

  const connDot  = document.getElementById('conn-dot');
  const connText = document.getElementById('conn-text');

  const SPY_HILL_URL = 'https://uofc.sharepoint.com/:f:/r/sites/YearTeachersCommittees/Shared%20Documents/General/2026-27%20Timetable/Spy%20Hill%20Labs%20Schedules%202026-2027?d=wa5cd30d6085246e6929b67f2c8a090f3&csf=1&web=1&e=sMu679';

  const { DOW7, dateKey, addDays, isToday, buildMonthGrid, buildWeekDays,
          calcAcademicWeekNumber, getAcademicCycleLabel, calcDayName,
          weekHeaderLabel, weekRangeLabel, weekButtonLabel, weekMonday,
          MONTH_SEQUENCE, monthLabel, timeToMinutes, DAY_START_MIN, DAY_END_MIN,
          weekMondaySem, weekRangeLabelSem, weekButtonLabelSem, calcSemesterWeek, weekHeaderLabelSem,
          FALL_WEEKS_COUNT, WINTER_WEEKS_COUNT } = CalendarEngine;

  function escapeHtml(str) {
    const div = document.createElement('div'); div.textContent = str || ''; return div.innerHTML;
  }

  // ════════════════════════════════════════════════════════════
  // STATE
  // ════════════════════════════════════════════════════════════
  // The view the page opens in is the last one picked from the view menu.
  const VIEWS = { day: 'Day', workweek: 'Working Week', week: 'Week', month: 'Month', list: 'List' };
  const VIEW_KEY = 'timetable_view';
  const savedView = localStorage.getItem(VIEW_KEY);
  let calView     = VIEWS[savedView] ? savedView : 'workweek';
  const isTimeGrid = v => v === 'day' || v === 'workweek' || v === 'week';
  let calDate     = new Date();
  const PHONE     = window.matchMedia ? window.matchMedia('(max-width: 600px)') : { matches: false };
  let phoneDayIdx = null;   // which weekday the phone Week view shows (0 = Mon)
  let allSessions = [];
  // Getter (not a snapshot) since allSessions is reassigned wholesale on
  // every refetch — change-requests.js's swap-partner search needs the
  // current list at search time, not whatever it was when this file loaded.
  window.Timetable.getAllSessions = () => allSessions;
  let currentSemester = 'fall'; // 'fall' | 'winter' — drives which set of Week buttons is shown
  let filters = { search: '', year: 'all', month: 'all', week: 'all', weekSemester: 'fall', course: [], type: 'all' };
  let colorsOn = JSON.parse(localStorage.getItem('timetable_colors') ?? 'true');

  
  // SESSIONS DATA — event driven refresh via a lightweight sentinel doc
  // (Spark-plan hotfix). Instead of a live
  // onSnapshot on the whole sessions collection  which re-pays a full
  // collection read on every connect AND every reconnect (WiFi drop,
  // phone lock, laptop sleep) regardless of whether the data changed,
  // every client holds one onSnapshot on a single tiny doc,
  // settings/sessionsVersion, which the app's own write code bumps
  // whenever it actually changes something in sessions (see the write
  // sites below, each does a batch.set on this doc alongside its real
  // write). When that sentinel fires, we compare its value against the
  // last version this browser confirmed it had synced (stored in
  // localStorage): if they match, nothing has changed since we last
  // fetched, so we read straight from Firestore's local persistence
  // cache. Free, no server round-trip, not billed against quota. If
  // they don't match (or nothing's cached yet, e.g. a brand-new
  // browser), we do a real server fetch and remember the new version.
  const WINTER_START_KEY = dateKey(weekMondaySem('winter', 1));
  const SESSIONS_VERSION_KEY = `timetable_${APP_ENV}_sessions_version`;
  // The staging refresh tool writes this maintenance document before its
  // multi-batch copy. Do not read a partially refreshed staging dataset.
  let stagingRefreshState = APP_ENV === 'staging' ? 'unknown' : 'idle';
  let sessionsRefreshPending = false;
  let latestSessionsVersion = '';

  function stagingRefreshBlocksSessions() {
    return APP_ENV === 'staging' && stagingRefreshState !== 'idle';
  }

  function showStagingMaintenance(state) {
    connDot.className = state === 'failed' ? 'conn-dot error' : 'conn-dot';
    connText.textContent = state === 'failed'
      ? 'Staging refresh needs attention'
      : 'Staging refresh in progress';
  }

  async function refreshSessions(semester, source) {
    if (stagingRefreshBlocksSessions()) {
      sessionsRefreshPending = true;
      console.log(`[staging refresh] session read deferred (${stagingRefreshState})`);
      showStagingMaintenance(stagingRefreshState);
      return false;
    }
    // Temp debug, remove before merging to main. Makes it obvious in the
    // console which path each refetch actually took.
    console.log(`%c[sentinel] refreshSessions(${semester}, ${source})`, 'color:#0a7');
    const query = semester === 'winter'
      ? db.collection(SESSIONS_COL).where('date', '>=', WINTER_START_KEY)
      : db.collection(SESSIONS_COL).where('date', '<', WINTER_START_KEY);
    try {
      let snap;
      try {
        snap = await query.get({ source });
        // A cache read can resolve successfully with 0 docs instead of
        // throwing when this tab's local cache turns out to be empty
        // (e.g. persistence never enabled for this tab, or hasn't
        // finished syncing yet) — localStorage's stored version can't
        // distinguish that from "genuinely nothing changed," so treat an
        // empty cache result the same as a cache-miss and go to the
        // server rather than silently showing 0 sessions.
        if (source === 'cache' && snap.empty) throw new Error('empty-cache-result');
        console.log(`%c[sentinel] ✓ served from ${source} — ${snap.size} docs, fromCache=${snap.metadata.fromCache}`, 'color:#0a7');
      } catch (err) {
        // A cache read fails if nothing's cached yet (genuinely new
        // browser, or persistence didn't enable for this tab) — fall
        // back to the server once rather than surfacing an error.
        if (source === 'cache') {
          console.log('%c[sentinel] cache miss/empty, falling back to server', 'color:#c60');
          snap = await query.get({ source: 'server' });
          console.log(`%c[sentinel] ✓ served from server — ${snap.size} docs, fromCache=${snap.metadata.fromCache}`, 'color:#0a7');
        }
        else throw err;
      }
      allSessions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      connDot.className = 'conn-dot online';
      connText.textContent = 'Connected';
      populateWeekButtons();
      populateUpdatesFilters();
      renderAll();
      return true;
    } catch (err) {
      console.error('[Firestore] refreshSessions error', err);
      connDot.className = 'conn-dot error';
      connText.textContent = 'Connection error';
      showToast('Could not connect to the database', true);
      return false;
    }
  }

  let sessionsVersionInitialized = false;
  let sessionsRefetchTimer = null;
  function runSessionsRefresh(source, liveVersion, debounce) {
    clearTimeout(sessionsRefetchTimer);
    const run = () => refreshSessions(currentSemester, source).then(succeeded => {
      // Do not mark a version cached after a failed/deferred server request.
      if (succeeded && liveVersion) localStorage.setItem(SESSIONS_VERSION_KEY, liveVersion);
    });
    if (debounce) sessionsRefetchTimer = setTimeout(run, 1800); else run();
  }

  function subscribeStagingRefresh() {
    if (APP_ENV !== 'staging') return;
    db.collection(SETTINGS_COL).doc('stagingRefresh').onSnapshot(doc => {
      const previousState = stagingRefreshState;
      const requestedState = doc.exists ? String(doc.data().status || 'idle') : 'idle';
      stagingRefreshState = ['refreshing', 'failed'].includes(requestedState) ? requestedState : 'idle';
      if (stagingRefreshBlocksSessions()) {
        showStagingMaintenance(stagingRefreshState);
        return;
      }
      // The sentinel and maintenance state live in separate documents. Their
      // listener callbacks can arrive in either order, so release always
      // fetches from the server after a blocked period.
      if (previousState !== 'idle' && sessionsVersionInitialized) {
        sessionsRefreshPending = false;
        runSessionsRefresh('server', latestSessionsVersion, false);
      }
    }, err => {
      stagingRefreshState = 'failed';
      sessionsRefreshPending = true;
      console.error('[Staging refresh listener error]', err);
      showStagingMaintenance('failed');
    });
  }

  function subscribeSessionsVersion() {
    db.collection(SETTINGS_COL).doc('sessionsVersion').onSnapshot(doc => {
      const liveVersion = doc.exists ? String(doc.data().updatedAt?.toMillis?.() ?? '') : '';
      latestSessionsVersion = liveVersion;
      const cachedVersion = localStorage.getItem(SESSIONS_VERSION_KEY);
      const isFirstFire = !sessionsVersionInitialized;
      sessionsVersionInitialized = true;
      // TEMP DEBUG — remove before merging to main.
      console.log(`%c[sentinel] version fired: live=${liveVersion || '(none)'} cached=${cachedVersion || '(none)'} firstFire=${isFirstFire}`, 'color:#06c');

      if (stagingRefreshBlocksSessions()) {
        sessionsRefreshPending = true;
        showStagingMaintenance(stagingRefreshState);
        return;
      }

      if (liveVersion && liveVersion === cachedVersion) {
        // Sentinel unchanged since our last confirmed sync — local cache
        // is still valid, read it for free.
        runSessionsRefresh('cache', '', false);
        return;
      }
      // First-ever visit for this browser (nothing cached yet), or the
      // sentinel genuinely moved and the data actually changed — go to
      // the server. Debounce only real changes, not the initial load,
      // so several rapid writes collapse into one refetch.
      runSessionsRefresh('server', liveVersion, !isFirstFire);
    }, err => {
      console.error('[Sessions version listener error]', err);
      connDot.className = 'conn-dot error';
      connText.textContent = 'Connection error';
    });
  }
  subscribeStagingRefresh();
  subscribeSessionsVersion();
  subscribeRosterNotice();
  // Roster listener is started lazily (see startRosterListener) the first
  // time someone actually opens the roster modal — most visitors never do,
  // so there's no reason to hold a live listener over the whole ~250-doc
  // roster collection for every page load.

  // ── Latest Updates feed (from change_log — one grouped doc per save) ──
  let latestChanges = [];
  db.collection(CHANGELOG_COL).orderBy('changedAt', 'desc').limit(100).onSnapshot(
    snap => { latestChanges = snap.docs.map(d => d.data()); renderLatestUpdates(); },
    err => console.error('[Changelog listener]', err)
  );

  function populateUpdatesFilters() {
    const courseSel = document.getElementById('updates-filter-course');
    const weekSel = document.getElementById('updates-filter-week');
    if (courseSel.options.length <= 1) {
      CourseData.getAllCourses().forEach(c => {
        const o = document.createElement('option'); o.value = c.code; o.textContent = c.code; courseSel.appendChild(o);
      });
    }
    if (weekSel.options.length <= 1) {
      weekSel.innerHTML = '<option value="all">All Weeks</option>' +
        Array.from({length: 18}, (_,i) => i+1).map(w => `<option value="${w}">Week ${w}</option>`).join('');
    }
  }

  function fmtTime12(hhmm) {
    if (!hhmm) return '';
    const [h,m] = hhmm.split(':').map(Number);
    const h12 = ((h + 11) % 12) + 1;
    return `${h12}:${String(m).padStart(2,'0')}${h < 12 ? 'am' : 'pm'}`;
  }
  function fmtShortDate(dateStr) {
    if (!dateStr) return '';
    return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
  }
  function describeChangedFields(fields) {
    if (!fields || !fields.length) return 'Updated';
    if (fields.length === 1 && fields[0].fieldLabel === '__CREATED__') return 'New session created';
    const labels = fields.map(f => f.fieldLabel);
    if (labels.length === 1) return `${labels[0]} updated`;
    return `${labels.slice(0,-1).join(', ')}, and ${labels[labels.length-1]} updated`;
  }
  // The actual before/after values, not just which fields changed — this is
  // what makes an entry useful as an audit log rather than just a hint that
  // *something* changed. Applies uniformly to every source that calls
  // logChangeGroup: direct admin edits, and approved topic/type/swap requests.
  function describeChangedFieldsDetailed(fields) {
    if (!fields || !fields.length) return '';
    if (fields.length === 1 && fields[0].fieldLabel === '__CREATED__') return '';
    return fields.map(f => `${f.fieldLabel}: ${f.oldValue || '—'} → ${f.newValue || '—'}`).join('  ·  ');
  }

  function renderLatestUpdates() {
    const el = document.getElementById('latest-updates-body');
    const yf = document.getElementById('updates-filter-year').value;
    const cf = document.getElementById('updates-filter-course').value;
    const wf = document.getElementById('updates-filter-week').value;

    let updates = latestChanges;
    if (yf !== 'all') updates = updates.filter(u => String(u.sessionYear) === yf);
    if (cf !== 'all') updates = updates.filter(u => (u.course||'').split(' - ')[0].trim() === cf);
    if (wf !== 'all') updates = updates.filter(u => u.sessionDate && String(calcSemesterWeek(u.sessionDate).week) === wf);
    updates = updates.slice(0, 25);

    if (!updates.length) {
      el.innerHTML = `<div style="padding:20px;text-align:center;color:var(--text-3);font-size:12px">No updates match this filter</div>`;
      return;
    }
    el.innerHTML = updates.map((u, i) => {
      const when = u.changedAt?.toDate ? u.changedAt.toDate() : null;
      const whenStr = when ? when.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }) + ' at ' + when.toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' }) : '—';
      const courseLabel = escapeHtml(u.course || '');
      const topicLabel = u.sessionTopic ? ' · ' + escapeHtml(u.sessionTopic) : '';
      const dateTimeLabel = escapeHtml(`${u.sessionYear ? 'Year '+u.sessionYear+' | ' : ''}${fmtShortDate(u.sessionDate)} - ${fmtTime12(u.sessionStartTime)}`);
      const detail = describeChangedFieldsDetailed(u.changedFields);
      return `<div class="update-item" data-idx="${i}">
        <div class="update-line-1">Updated on ${whenStr}</div>
        <div class="update-line-2">${courseLabel}${topicLabel} · ${dateTimeLabel}</div>
        <div class="update-line-3">${escapeHtml(describeChangedFields(u.changedFields))}</div>
        ${detail ? `<div class="update-line-3" style="color:var(--text-2)">${escapeHtml(detail)}</div>` : ''}
      </div>`;
    }).join('');

    el.querySelectorAll('.update-item').forEach(item => {
      item.addEventListener('click', () => {
        const u = updates[parseInt(item.dataset.idx)];
        if (!u || !u.sessionDate) return;
        calDate = new Date(u.sessionDate + 'T12:00:00');
        if (!isTimeGrid(calView)) setView('workweek');
        syncSemesterToCalDate();
        renderAll();
      });
    });
  }

  // ── Export the full Latest Updates feed (all loaded change_log entries,
  //    not just the 25 shown on screen and ignoring the panel's own filters —
  //    "export ALL updates") ──
  const UPDATES_EXPORT_HEADERS = ['Date Changed', 'Time Changed', 'Session Year', 'Session Date', 'Session Time', 'Course', 'Topic', 'What Changed', 'Details (old → new)'];
  function updateToRow(u) {
    const when = u.changedAt?.toDate ? u.changedAt.toDate() : null;
    const whenDate = when ? when.toLocaleDateString('en-CA') : '';
    const whenTime = when ? when.toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' }) : '';
    return [whenDate, whenTime, u.sessionYear || '', u.sessionDate || '', fmtTime12(u.sessionStartTime), u.course || '', u.sessionTopic || '', describeChangedFields(u.changedFields), describeChangedFieldsDetailed(u.changedFields)];
  }
  function exportUpdatesCSV() {
    if (!latestChanges.length) { showToast('No updates to export', true); return; }
    const rows = latestChanges.map(updateToRow);
    const csv = [UPDATES_EXPORT_HEADERS, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    downloadBlob(csv, `ucvm_updates_${dateKey(new Date())}.csv`, 'text/csv');
    showToast('Updates exported');
  }
  document.getElementById('export-updates-btn').addEventListener('click', exportUpdatesCSV);

  ['updates-filter-year','updates-filter-course','updates-filter-week'].forEach(id =>
    document.getElementById(id).addEventListener('change', renderLatestUpdates));

  // ════════════════════════════════════════════════════════════
  // ROOM + COLOR
  // ════════════════════════════════════════════════════════════
  function getRoom(s) { return s.room || CourseData.getRoom(s); }

  // Deterministic, lighter pastel color per course code. Uses a golden-angle
  // hue step keyed off a stable index (not the raw string hash) so that
  // similar-looking course codes (200, 202, 204…) still land on well-separated
  // hues instead of clustering into one color per year.
  const colorCache = {};
  const COURSE_COLOR_ORDER = CourseData.getAllCourses().map(c => c.code);
  function getCourseColor(course) {
    if (!course) return { bg: 'var(--surface-2)', border: 'var(--border-2)' };
    if (colorCache[course]) return colorCache[course];
    let idx = COURSE_COLOR_ORDER.indexOf(course);
    if (idx === -1) { let h=0; for (let i=0;i<course.length;i++) h=course.charCodeAt(i)+((h<<5)-h); idx = Math.abs(h); }
    const hue = (idx * 137.508) % 360; // golden angle — maximally spread hues
    const c = { bg: `hsl(${hue}, 62%, 92%)`, border: `hsl(${hue}, 55%, 60%)` };
    colorCache[course] = c;
    return c;
  }

  function getInstructorDisplay(s) {
    if (String(s.type||'').toUpperCase() === 'LAB') {
      const parts = [];
      if (s.primaryInstructor) parts.push(`Primary: ${s.primaryInstructor}`);
      if (s.secondaryInstructor) parts.push(`Secondary: ${s.secondaryInstructor}`);
      return parts.length ? parts.join(' · ') : 'No instructor yet';
    }
    return s.finalizedInstructors || 'TBD';
  }

  // ── Group colors (exact hex from the source Group Colors reference) ────
  const GROUP_LETTER_COLORS = { A:'#FF6666', B:'#FAD16B', C:'#85CDB9', D:'#00B0F0', E:'#C59FE2', F:'#FF00FF' };
  const GROUP_NAMED_COLORS  = { Blue:'#CFE4F4', Green:'#D6EEE8', Orange:'#FDF0CE', Purple:'#ECDFF5', Yellow:'#FFFFCC' };
  const GROUP_DIGIT_COLORS  = { '1':'#B3E5FC', '2':'#FFCCBC', '3':'#C8E6C9' };
  function colorForGroupToken(token) {
    const t = token.trim();
    if (!t) return null;
    if (/^[A-Fa-f]$/.test(t)) return GROUP_LETTER_COLORS[t.toUpperCase()];
    if (GROUP_DIGIT_COLORS[t]) return GROUP_DIGIT_COLORS[t];
    const named = Object.keys(GROUP_NAMED_COLORS).find(n => t.toLowerCase().includes(n.toLowerCase()));
    if (named) return GROUP_NAMED_COLORS[named];
    return null; // unrecognized (e.g. "All", "See D2L") — no defined color
  }
  // A session's `group` field can hold multiple tokens either comma-separated
  // ("A, B" / "D, E, F") or concatenated with no separator ("AB", "CD",
  // "ABCD") — both mean the same thing (multiple groups at once). Renders
  // one pill per token; multi-token groups show as a hard-edged split-color
  // pill (each band = one token's color) rather than a single averaged color,
  // so each represented group stays visually distinct.
  function expandGroupToken(token) {
    const t = token.trim();
    // Pure A-F uppercase letters with no comma (e.g. "AB", "ABCD") — expand
    // into individual letters. Named/digit/"All" tokens never match this
    // (they contain lowercase letters or non-A-F characters) so are left intact.
    if (/^[A-F]{2,}$/.test(t)) return t.split('');
    return [t];
  }
  function renderGroupBadge(groupStr) {
    if (!groupStr) return '';
    const rawTokens = groupStr.split(',').map(t => t.trim()).filter(Boolean);
    const tokens = rawTokens.flatMap(expandGroupToken);
    const colors = tokens.map(t => colorForGroupToken(t) || '#D8DCE3');
    let bg;
    if (colors.length === 1) bg = colors[0];
    else {
      const step = 100 / colors.length;
      const stops = colors.map((c,i) => `${c} ${i*step}%, ${c} ${(i+1)*step}%`).join(', ');
      bg = `linear-gradient(to right, ${stops})`;
    }
    const textColor = colors.length === 1 && ['#FF00FF','#00B0F0'].includes(colors[0]) ? '#fff' : '#1a1a1a';
    return `<span class="group-badge" style="background:${bg};color:${textColor}" title="Group ${escapeHtml(groupStr)}">${escapeHtml(tokens.join(','))}</span>`;
  }

  // ── Group Roster (UCID only — no student names, since this repo is public) ──
  // Source: "Year X UCID & Name" rosters cross-matched against each year's
  // published group-assignment tables. Course → roster-year mapping:
  //   Year 1 labs (200,204,206,213,217) → year1 (6-group + 5-group schemes)
  //   Year 2 labs (304,306,308,315,317,319) → year2 (4-group scheme)
  //   Year 3 / 505 → year3 (3-group + 2-group schemes)
  const ROSTER_COURSE_YEAR = {
    '200':'year1','204':'year1','206':'year1','213':'year1','217':'year1',
    '304':'year2','306':'year2','308':'year2','315':'year2','317':'year2','319':'year2',
    '505':'year3',
  };
  const ROSTER_SEED_DATA = {"year1": [{"ucid": "30179903", "group6": "B", "group5": "Yellow"}, {"ucid": "30287757", "group6": "F", "group5": "Purple"}, {"ucid": "30318860", "group6": "B", "group5": "Blue"}, {"ucid": "30062331", "group6": "A", "group5": "Green"}, {"ucid": "30281265", "group6": "D", "group5": "Yellow"}, {"ucid": "30321639", "group6": "B", "group5": "Blue"}, {"ucid": "10188944", "group6": "F", "group5": "Yellow"}, {"ucid": "30119692", "group6": "A", "group5": "Yellow"}, {"ucid": "30145416", "group6": "B", "group5": "Blue"}, {"ucid": "30321911", "group6": "B", "group5": "Orange"}, {"ucid": "30287668", "group6": "C", "group5": "Blue"}, {"ucid": "30225456", "group6": "B", "group5": "Green"}, {"ucid": "30321256", "group6": "D", "group5": "Yellow"}, {"ucid": "30175238", "group6": "A", "group5": "Blue"}, {"ucid": "30138383", "group6": "D", "group5": "Yellow"}, {"ucid": "30321193", "group6": "B", "group5": "Blue"}, {"ucid": "30164310", "group6": "C", "group5": "Blue"}, {"ucid": "30321017", "group6": "B", "group5": "Orange"}, {"ucid": "30171152", "group6": "D", "group5": "Orange"}, {"ucid": "30214252", "group6": "C", "group5": "Green"}, {"ucid": "30179520", "group6": "C", "group5": "Orange"}, {"ucid": "30114052", "group6": "E", "group5": "Yellow"}, {"ucid": "30321231", "group6": "E", "group5": "Green"}, {"ucid": "30286902", "group6": "A", "group5": "Blue"}, {"ucid": "30320084", "group6": "F", "group5": "Purple"}, {"ucid": "30287618", "group6": "F", "group5": "Yellow"}, {"ucid": "30320999", "group6": "A", "group5": "Green"}, {"ucid": "30092671", "group6": "F", "group5": "Purple"}, {"ucid": "30320723", "group6": "C", "group5": "Green"}, {"ucid": "30321700", "group6": "F", "group5": "Blue"}, {"ucid": "10075381", "group6": "C", "group5": "Yellow"}, {"ucid": "30141531", "group6": "D", "group5": "Orange"}, {"ucid": "10149488", "group6": "C", "group5": "Purple"}, {"ucid": "30200205", "group6": "C", "group5": "Green"}, {"ucid": "30195944", "group6": "D", "group5": "Green"}, {"ucid": "30094469", "group6": "C", "group5": "Orange"}, {"ucid": "30070080", "group6": "B", "group5": "Yellow"}, {"ucid": "30032968", "group6": "E", "group5": "Yellow"}, {"ucid": "30285254", "group6": "B", "group5": "Blue"}, {"ucid": "30287675", "group6": "D", "group5": "Blue"}, {"ucid": "30095831", "group6": "E", "group5": "Orange"}, {"ucid": "30114827", "group6": "D", "group5": "Purple"}, {"ucid": "30112908", "group6": "D", "group5": "Blue"}, {"ucid": "30122752", "group6": "E", "group5": "Green"}, {"ucid": "30120517", "group6": "E", "group5": "Green"}, {"ucid": "30173245", "group6": "A", "group5": "Green"}, {"ucid": "30317170", "group6": "C", "group5": "Purple"}, {"ucid": "30175846", "group6": "E", "group5": "Orange"}, {"ucid": "30204184", "group6": "B", "group5": "Yellow"}, {"ucid": "30154040", "group6": "F", "group5": "Orange"}, {"ucid": "30321520", "group6": "A", "group5": "Blue"}, {"ucid": "30171085", "group6": "E", "group5": "Purple"}, {"ucid": "30320043", "group6": "E", "group5": "Purple"}, {"ucid": "30168825", "group6": "A", "group5": "Orange"}, {"ucid": "30280588", "group6": "F", "group5": "Purple"}, {"ucid": "30321514", "group6": "A", "group5": "Yellow"}, {"ucid": "30113602", "group6": "E", "group5": "Purple"}, {"ucid": "30119820", "group6": "A", "group5": "Yellow"}, {"ucid": "30321775", "group6": "E", "group5": "Green"}, {"ucid": "30033906", "group6": "D", "group5": "Purple"}, {"ucid": "30321807", "group6": "D", "group5": "Purple"}, {"ucid": "30097160", "group6": "F", "group5": "Blue"}, {"ucid": "30321559", "group6": "A", "group5": "Green"}, {"ucid": "30089354", "group6": "D", "group5": "Orange"}, {"ucid": "30287385", "group6": "B", "group5": "Green"}, {"ucid": "30245222", "group6": "E", "group5": "Yellow"}, {"ucid": "30315981", "group6": "A", "group5": "Green"}, {"ucid": "30088777", "group6": "C", "group5": "Purple"}, {"ucid": "30173540", "group6": "C", "group5": "Orange"}, {"ucid": "30101923", "group6": "C", "group5": "Blue"}, {"ucid": "30097693", "group6": "F", "group5": "Yellow"}, {"ucid": "30140919", "group6": "C", "group5": "Orange"}, {"ucid": "30321303", "group6": "B", "group5": "Purple"}, {"ucid": "30178963", "group6": "B", "group5": "Purple"}, {"ucid": "30321409", "group6": "F", "group5": "Orange"}, {"ucid": "30067163", "group6": "B", "group5": "Purple"}, {"ucid": "30321406", "group6": "A", "group5": "Orange"}, {"ucid": "30321119", "group6": "D", "group5": "Blue"}, {"ucid": "30321893", "group6": "F", "group5": "Orange"}, {"ucid": "30287820", "group6": "B", "group5": "Green"}, {"ucid": "10190834", "group6": "F", "group5": "Purple"}, {"ucid": "30062424", "group6": "C", "group5": "Green"}, {"ucid": "30252931", "group6": "E", "group5": "Green"}, {"ucid": "30145919", "group6": "F", "group5": "Yellow"}, {"ucid": "30321613", "group6": "E", "group5": "Purple"}, {"ucid": "30160866", "group6": "C", "group5": "Purple"}, {"ucid": "30320472", "group6": "F", "group5": "Blue"}, {"ucid": "30185042", "group6": "C", "group5": "Yellow"}, {"ucid": "30287673", "group6": "B", "group5": "Orange"}, {"ucid": "30253376", "group6": "F", "group5": "Blue"}, {"ucid": "30321455", "group6": "A", "group5": "Yellow"}, {"ucid": "30067583", "group6": "E", "group5": "Orange"}, {"ucid": "30287266", "group6": "E", "group5": "Orange"}, {"ucid": "30116429", "group6": "D", "group5": "Orange"}, {"ucid": "30321647", "group6": "A", "group5": "Green"}, {"ucid": "30172149", "group6": "A", "group5": "Blue"}, {"ucid": "30234798", "group6": "A", "group5": "Purple"}, {"ucid": "30176760", "group6": "D", "group5": "Blue"}, {"ucid": "30206562", "group6": "E", "group5": "Yellow"}, {"ucid": "30245501", "group6": "D", "group5": "Green"}], "year2": [{"ucid": "30140406", "group4": "A"}, {"ucid": "30287856", "group4": "A"}, {"ucid": "30116541", "group4": "A"}, {"ucid": "30287566", "group4": "A"}, {"ucid": "30252742", "group4": "A"}, {"ucid": "30287559", "group4": "A"}, {"ucid": "30252853", "group4": "A"}, {"ucid": "30286781", "group4": "A"}, {"ucid": "30142094", "group4": "A"}, {"ucid": "30120299", "group4": "A"}, {"ucid": "30253275", "group4": "A"}, {"ucid": "30285917", "group4": "A"}, {"ucid": "30287887", "group4": "A"}, {"ucid": "30139859", "group4": "A"}, {"ucid": "30106744", "group4": "A"}, {"ucid": "30242810", "group4": "A"}, {"ucid": "30160476", "group4": "A"}, {"ucid": "30174097", "group4": "A"}, {"ucid": "30287687", "group4": "A"}, {"ucid": "30170187", "group4": "A"}, {"ucid": "30115218", "group4": "A"}, {"ucid": "00960627", "group4": "A"}, {"ucid": "30286962", "group4": "A"}, {"ucid": "30174902", "group4": "A"}, {"ucid": "30094449", "group4": "A"}, {"ucid": "30086440", "group4": "B"}, {"ucid": "30287187", "group4": "B"}, {"ucid": "10125150", "group4": "B"}, {"ucid": "30166497", "group4": "B"}, {"ucid": "30286850", "group4": "B"}, {"ucid": "30139458", "group4": "B"}, {"ucid": "30142909", "group4": "B"}, {"ucid": "30030609", "group4": "B"}, {"ucid": "30287222", "group4": "B"}, {"ucid": "30215293", "group4": "B"}, {"ucid": "30286715", "group4": "B"}, {"ucid": "30150536", "group4": "B"}, {"ucid": "30286074", "group4": "B"}, {"ucid": "30286999", "group4": "B"}, {"ucid": "30170899", "group4": "B"}, {"ucid": "30287910", "group4": "B"}, {"ucid": "30085791", "group4": "B"}, {"ucid": "30251625", "group4": "B"}, {"ucid": "30066891", "group4": "B"}, {"ucid": "30146901", "group4": "B"}, {"ucid": "30150319", "group4": "B"}, {"ucid": "10063737", "group4": "B"}, {"ucid": "30040845", "group4": "B"}, {"ucid": "30140843", "group4": "B"}, {"ucid": "30142509", "group4": "B"}, {"ucid": "30164664", "group4": "C"}, {"ucid": "30284853", "group4": "C"}, {"ucid": "30287544", "group4": "C"}, {"ucid": "30090830", "group4": "C"}, {"ucid": "10132764", "group4": "C"}, {"ucid": "30120016", "group4": "C"}, {"ucid": "30070123", "group4": "C"}, {"ucid": "30140953", "group4": "C"}, {"ucid": "30286842", "group4": "C"}, {"ucid": "30287473", "group4": "C"}, {"ucid": "30286790", "group4": "C"}, {"ucid": "30287574", "group4": "C"}, {"ucid": "30287437", "group4": "C"}, {"ucid": "30134840", "group4": "C"}, {"ucid": "30281692", "group4": "C"}, {"ucid": "30022739", "group4": "C"}, {"ucid": "30117050", "group4": "C"}, {"ucid": "30150159", "group4": "C"}, {"ucid": "30122879", "group4": "C"}, {"ucid": "30284822", "group4": "C"}, {"ucid": "30111963", "group4": "C"}, {"ucid": "30142731", "group4": "C"}, {"ucid": "00306568", "group4": "C"}, {"ucid": "30229424", "group4": "C"}, {"ucid": "30145477", "group4": "C"}, {"ucid": "30119732", "group4": "D"}, {"ucid": "30118105", "group4": "D"}, {"ucid": "30205951", "group4": "D"}, {"ucid": "30089245", "group4": "D"}, {"ucid": "30171598", "group4": "D"}, {"ucid": "30096210", "group4": "D"}, {"ucid": "30252324", "group4": "D"}, {"ucid": "30070528", "group4": "D"}, {"ucid": "30287384", "group4": "D"}, {"ucid": "30115754", "group4": "D"}, {"ucid": "30287472", "group4": "D"}, {"ucid": "10196727", "group4": "D"}, {"ucid": "30095321", "group4": "D"}, {"ucid": "30112667", "group4": "D"}, {"ucid": "30032833", "group4": "D"}, {"ucid": "30286663", "group4": "D"}, {"ucid": "30215723", "group4": "D"}, {"ucid": "30253331", "group4": "D"}, {"ucid": "30033111", "group4": "D"}, {"ucid": "10162131", "group4": "D"}, {"ucid": "30037791", "group4": "D"}, {"ucid": "30103052", "group4": "D"}, {"ucid": "30271655", "group4": "D"}, {"ucid": "30248192", "group4": "D"}, {"ucid": "30048478", "group4": "D"}], "year3": [{"ucid": "30150616", "group3": "3", "group2": "2"}, {"ucid": "30145215", "group3": "1", "group2": "1"}, {"ucid": "30253234", "group3": "2", "group2": "2"}, {"ucid": "30122878", "group3": "1", "group2": "1"}, {"ucid": "30128571", "group3": "2", "group2": "2"}, {"ucid": "30094127", "group3": "2", "group2": "2"}, {"ucid": "10149440", "group3": "3", "group2": "1"}, {"ucid": "30252560", "group3": "1", "group2": "2"}, {"ucid": "30048177", "group3": "1", "group2": "1"}, {"ucid": "30150500", "group3": "3", "group2": "2"}, {"ucid": "30117349", "group3": "3", "group2": "2"}, {"ucid": "30253258", "group3": "3", "group2": "2"}, {"ucid": "30252767", "group3": "1", "group2": "1"}, {"ucid": "30044270", "group3": "3", "group2": "2"}, {"ucid": "30072399", "group3": "3", "group2": "1"}, {"ucid": "30252365", "group3": "1", "group2": "2"}, {"ucid": "30018553", "group3": "1", "group2": "1"}, {"ucid": "30139324", "group3": "3", "group2": "1"}, {"ucid": "30095990", "group3": "3", "group2": "1"}, {"ucid": "30180755", "group3": "2", "group2": "1"}, {"ucid": "30114815", "group3": "3", "group2": "2"}, {"ucid": "30252881", "group3": "2", "group2": "2"}, {"ucid": "30253047", "group3": "3", "group2": "1"}, {"ucid": "30180902", "group3": "1", "group2": "1"}, {"ucid": "30069329", "group3": "1", "group2": "1"}, {"ucid": "30068117", "group3": "3", "group2": "2"}, {"ucid": "30116661", "group3": "2", "group2": "1"}, {"ucid": "30252799", "group3": "2", "group2": "1"}, {"ucid": "30061615", "group3": "1", "group2": "2"}, {"ucid": "30251526", "group3": "3", "group2": "2"}, {"ucid": "10084665", "group3": "1", "group2": "2"}, {"ucid": "30102569", "group3": "2", "group2": "1"}, {"ucid": "30041483", "group3": "1", "group2": "2"}, {"ucid": "30252923", "group3": "2", "group2": "2"}, {"ucid": "30148198", "group3": "3", "group2": "1"}, {"ucid": "30250832", "group3": "1", "group2": "2"}, {"ucid": "30131854", "group3": "2", "group2": "1"}, {"ucid": "30252928", "group3": "1", "group2": "1"}, {"ucid": "30096287", "group3": "2", "group2": "2"}, {"ucid": "30073743", "group3": "2", "group2": "1"}, {"ucid": "30039414", "group3": "1", "group2": "2"}, {"ucid": "30024831", "group3": "2", "group2": "2"}, {"ucid": "30131475", "group3": "1", "group2": "2"}, {"ucid": "30250015", "group3": "2", "group2": "1"}, {"ucid": "30253252", "group3": "3", "group2": "2"}, {"ucid": "30117828", "group3": "1", "group2": "1"}, {"ucid": "30114585", "group3": "3", "group2": "1"}, {"ucid": "30140351", "group3": "1", "group2": "2"}, {"ucid": "30119169", "group3": "3", "group2": "2"}, {"ucid": "30115375", "group3": "2", "group2": "2"}, {"ucid": "30252754", "group3": "1", "group2": "2"}, {"ucid": "30252342", "group3": "1", "group2": "1"}, {"ucid": "30213109", "group3": "2", "group2": "1"}, {"ucid": "30103436", "group3": "2", "group2": "1"}, {"ucid": "30251858", "group3": "2", "group2": "2"}, {"ucid": "30073662", "group3": "3", "group2": "1"}, {"ucid": "30204476", "group3": "3", "group2": "1"}]};

  // Live roster state — populated from Firestore (collection: roster) once
  // migrated. Falls back to the seed data above until migration has run,
  // so the roster keeps working even before the one-time migration button
  // is clicked. Shape matches ROSTER_SEED_DATA: {year1:[...], year2:[...], year3:[...]}.
  let rosterData = { year1: [], year2: [], year3: [] };
  let rosterMigrated = false;

  // The grey notice line under the roster title ("Look up your group by
  // UCID...") changes wording occasionally as communication with students
  // evolves, so it's admin-editable and stored in Firestore rather than
  // hardcoded — same click-to-edit pattern as the group cells below.
  const DEFAULT_ROSTER_NOTICE = "Look up your group by UCID. Names aren't shown here since this page is public — cross-reference your UCID against the roster your program shared with you.";
  let rosterNotice = DEFAULT_ROSTER_NOTICE;

  function subscribeRosterNotice() {
    db.collection(SETTINGS_COL).doc('rosterNotice').onSnapshot(doc => {
      rosterNotice = (doc.exists && doc.data().text) ? doc.data().text : DEFAULT_ROSTER_NOTICE;
      if (document.getElementById('modal').classList.contains('open')) {
        const openYear = document.getElementById('modal').dataset.rosterYear;
        if (openYear) openGroupRoster(openYear);
      }
    }, err => console.error('[Roster notice listener error]', err));
  }

  async function updateRosterNotice(newText) {
    try {
      await db.collection(SETTINGS_COL).doc('rosterNotice').set({ text: newText, updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
      showToast('Notice updated');
    } catch (err) {
      console.error('[Roster notice update error]', err);
      showToast('Failed to update — check console', true);
    }
  }

  // Started on-demand when the roster modal opens, stopped when it closes
  // (see startRosterListener / stopRosterListener) — kept as a live
  // onSnapshot rather than a one-time get() so two admins editing the
  // roster at the same time still see each other's changes while the
  // modal is open, same as before.
  let unsubscribeRoster = null;
  function startRosterListener() {
    if (unsubscribeRoster) return;
    unsubscribeRoster = db.collection(ROSTER_COL).onSnapshot(snap => {
      if (snap.empty) { rosterMigrated = false; return; }
      rosterMigrated = true;
      const grouped = { year1: [], year2: [], year3: [] };
      snap.forEach(doc => {
        const d = doc.data();
        if (grouped[d.year]) grouped[d.year].push({ id: doc.id, ...d });
      });
      rosterData = grouped;
      if (document.getElementById('modal').classList.contains('open')) {
        const openYear = document.getElementById('modal').dataset.rosterYear;
        if (openYear) openGroupRoster(openYear);
      }
    }, err => console.error('[Roster listener error]', err));
  }
  function stopRosterListener() {
    if (unsubscribeRoster) { unsubscribeRoster(); unsubscribeRoster = null; }
  }

  function getRosterForYear(year) {
    return rosterMigrated ? rosterData[year] : ROSTER_SEED_DATA[year];
  }

  // One-time: copies the seed roster data into Firestore, enabling live
  // editing. Safe to run once; each student becomes its own document
  // (id: "{year}_{ucid}") so individual group swaps are simple, targeted
  // writes rather than read-modify-write on one large document.
  async function migrateRosterToFirestore() {
    if (rosterMigrated) { showToast('Roster already migrated to Firestore — editing is live'); return; }
    const allStudents = [];
    Object.keys(ROSTER_SEED_DATA).forEach(year => {
      ROSTER_SEED_DATA[year].forEach(s => allStudents.push({ year, ...s }));
    });
    if (!confirm(`This will migrate ${allStudents.length} student roster entries into Firestore, enabling live editing. Proceed?`)) return;
    const BATCH_SIZE = 150;
    let done = 0;
    for (let i = 0; i < allStudents.length; i += BATCH_SIZE) {
      const chunk = allStudents.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => {
        const { ucid, year, ...groups } = s;
        batch.set(db.collection(ROSTER_COL).doc(`${year}_${ucid}`), { year, ucid, ...groups });
      });
      try { await batch.commit(); done += chunk.length; } catch (err) { console.error('[Roster migration error]', err); }
    }
    showToast(`Migrated ${done} roster entries — editing is now live`);
  }

  // Updates a single student's group value for one scheme (e.g. group6,
  // group5, group4, group3, group2) and persists it to Firestore.
  async function updateRosterGroup(docId, field, newValue) {
    try {
      await db.collection(ROSTER_COL).doc(docId).set({ [field]: newValue }, { merge: true });
      showToast('Group updated');
    } catch (err) {
      console.error('[Roster update error]', err);
      showToast('Failed to update — check console', true);
    }
  }

  function openGroupRoster(rosterYear) {
    startRosterListener();
    const modal = document.getElementById('modal');
    modal.dataset.rosterYear = rosterYear;
    const students = getRosterForYear(rosterYear) || [];
    const editable = isAdmin && rosterMigrated;
    let title, fields; // fields: [{key, label}]
    if (rosterYear === 'year1') {
      title = 'Year 1 Lab Groups';
      fields = [{key:'group6', label:'6-Group Scheme'}, {key:'group5', label:'5-Group Scheme'}];
    } else if (rosterYear === 'year2') {
      title = 'Year 2 Lab Groups';
      fields = [{key:'group4', label:'Group'}];
    } else {
      title = 'Year 3 (505) Lab Groups';
      fields = [{key:'group3', label:'3-Group Scheme'}, {key:'group2', label:'2-Group Scheme'}];
    }
    const headerCols = ['UCID', ...fields.map(f => f.label)];
    const bodyRows = students.map(s => {
      const docId = s.id || `${rosterYear}_${s.ucid}`;
      const cells = fields.map(f => {
        const badge = renderGroupBadge(s[f.key]);
        return editable
          ? `<td class="roster-editable-cell" data-doc-id="${escapeHtml(docId)}" data-field="${f.key}" data-current="${escapeHtml(s[f.key]||'')}" title="Click to change this student's group">${badge}</td>`
          : `<td>${badge}</td>`;
      }).join('');
      return `<tr><td>${escapeHtml(s.ucid)}</td>${cells}</tr>`;
    });

    const migrationNotice = (isAdmin && !rosterMigrated)
      ? `<div style="padding:8px 12px;background:var(--accent-light);border-radius:6px;font-size:11.5px;margin-bottom:10px">
           Roster is currently read-only reference data. <button class="btn btn-secondary" id="migrate-roster-btn" style="padding:2px 10px;font-size:11px;margin-left:4px">Enable Editing</button>
         </div>`
      : '';

    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box" style="width:min(600px,94vw)">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header">
          <div class="modal-title">🧑‍🤝‍🧑 ${escapeHtml(title)}</div>
          <div class="modal-subtitle">${escapeHtml(rosterNotice)}${isAdmin ? ' <button id="edit-roster-notice-btn" class="btn btn-secondary" style="padding:1px 8px;font-size:10.5px;margin-left:6px;vertical-align:middle">✎ Edit note</button>' : ''}${editable ? '<span style="color:var(--accent);font-weight:600"> · Admin: click any group cell to change it.</span>' : ''}</div>
        </div>
        <div class="modal-body">
          ${migrationNotice}
          <div class="lab-matrix-wrap" style="max-height:60vh;overflow-y:auto">
            <table class="lab-matrix-table">
              <thead><tr>${headerCols.map(h=>`<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
              <tbody>${bodyRows.join('')}</tbody>
            </table>
          </div>
        </div>
        <div class="modal-footer">
          <div></div>
          <button class="btn btn-secondary" id="detail-close-btn">Close</button>
        </div>
      </div>`;
    modal.classList.add('open');
    if (isAdmin && !rosterMigrated) {
      document.getElementById('migrate-roster-btn').onclick = migrateRosterToFirestore;
    }
    if (isAdmin) {
      document.getElementById('edit-roster-notice-btn').onclick = () => {
        const next = prompt('Edit the note shown to students on this page:', rosterNotice);
        if (next === null || next.trim() === rosterNotice) return;
        updateRosterNotice(next.trim());
      };
    }
    if (editable) {
      modal.querySelectorAll('.roster-editable-cell').forEach(cell => {
        cell.addEventListener('click', () => {
          const current = cell.dataset.current;
          const next = prompt(`New group value (current: "${current || '(none)'}"):`, current);
          if (next === null || next.trim() === current) return;
          updateRosterGroup(cell.dataset.docId, cell.dataset.field, next.trim());
        });
      });
    }
    document.getElementById('modal-close').onclick = closeForm;
    document.getElementById('modal-backdrop').onclick = closeForm;
    document.getElementById('detail-close-btn').onclick = closeForm;
  }

  // Prefer the stored last-name-only display field (new lab data); fall back
  // to deriving one from the full name for older sessions that don't have it.
  //
  // 'full' can hold MULTIPLE comma-separated names (e.g. a rotation
  // station's secondary instructor list: "Betty-Jo Bradley, Erin
  // Fierheller, Angelica Petersen Dias, Vinicius De Anhaia Camargo").
  // Each name is shortened to its own last word independently — taking
  // the last word of the WHOLE string would collapse all of them down
  // to just the final person, silently dropping everyone else in the list.
  function shortInstructorName(full, display) {
    if (display) return display;
    if (!full) return '';
    return full.split(',')
      .map(part => part.trim())
      .filter(Boolean)
      .map(name => { const words = name.split(/\s+/); return words[words.length - 1]; })
      .join(', ');
  }
  function tileInstructorNames(s) {
    const names = [shortInstructorName(s.primaryInstructor, s.primaryInstructorDisplay), shortInstructorName(s.secondaryInstructor, s.secondaryInstructorDisplay)].filter(Boolean);
    return names.join(', ');
  }

  // ════════════════════════════════════════════════════════════
  // FILTERING
  // ════════════════════════════════════════════════════════════
  function getFiltered() {
    let data = [...allSessions];
    if (filters.year   !== 'all') data = data.filter(s => String(s.year) === String(filters.year));
    if (filters.week   !== 'all') data = data.filter(s => {
      if (!s.date) return false;
      const sw = calcSemesterWeek(s.date);
      return sw.semester === filters.weekSemester && String(sw.week) === String(filters.week);
    });
    if (filters.course.length) data = data.filter(s => filters.course.includes(String(s.course)));
    if (filters.type   !== 'all') data = data.filter(s => s.type === filters.type);
    if (filters.month  !== 'all') data = data.filter(s => s.date && s.date.slice(0,7) === filters.month);
    if (filters.search) {
      const q = filters.search.toLowerCase();
      data = data.filter(s =>
        (s.course||'').toLowerCase().includes(q) ||
        (s.courseName||'').toLowerCase().includes(q) ||
        (s.topic||'').toLowerCase().includes(q) ||
        (s.primaryInstructor||'').toLowerCase().includes(q) ||
        (s.secondaryInstructor||'').toLowerCase().includes(q) ||
        (s.finalizedInstructors||'').toLowerCase().includes(q));
    }
    return data;
  }

  // Five views, picked from one menu like Outlook's: Day, Working Week
  // (Mon–Fri), Week (Mon–Sun), Month, and List (every session matching the
  // filters, in date order). Changing a filter keeps whichever view you're in.
  function setView(view) {
    calView = view;
    document.getElementById('cal-view-label').textContent = VIEWS[view];
    document.querySelectorAll('#cal-view-menu .cal-view-item').forEach(b => {
      const on = b.dataset.view === view;
      b.classList.toggle('active', on);
      b.querySelector('.cal-view-check').textContent = on ? '✓' : '';
    });
  }
  function renderAll() {
    const showList = calView === 'list';
    document.getElementById('search-results-card').classList.toggle('hidden', !showList);
    document.getElementById('cal-card').classList.toggle('hidden', showList);
    document.getElementById('cal-toolbar').classList.toggle('is-list', showList);
    if (showList) renderSearchResults(); else renderCalendar();
    renderChips();
    populateCourseDropdown(filters.year);
  }

  // ── Custom Course dropdown (supports wrapped option text) ──────
  function populateCourseDropdown(year) {
    // Build the list from real session data (course + its actual stored year)
    // rather than the hardcoded courseData mapping — a course can legitimately
    // carry a different Year than courseData's default grouping (e.g. some
    // 505 lab sessions are tagged Year 1 even though 505's lecture component
    // is a Year 3 course), and the filter should reflect what's really there.
    const seen = new Map(); // code -> {code, name, years:Set}
    allSessions.forEach(s => {
      if (!s.course) return;
      if (!seen.has(s.course)) {
        const known = CourseData.findCourse(s.course);
        seen.set(s.course, { code: s.course, name: s.courseName || (known ? known.name : ''), years: new Set() });
      }
      if (s.year != null) seen.get(s.course).years.add(String(s.year));
    });
    let list = [...seen.values()];
    if (year !== 'all') list = list.filter(c => c.years.has(String(year)));
    list.sort((a,b) => a.code.localeCompare(b.code, undefined, {numeric:true}));

    // Reconcile stale selections when the valid course set shrinks (e.g. Year changed)
    // rather than wiping the whole selection.
    const validCodes = new Set(list.map(c => c.code));
    filters.course = filters.course.filter(code => validCodes.has(code));

    const listEl = document.getElementById('course-filter-list');
    const allActive = filters.course.length === 0;
    listEl.innerHTML =
      `<div class="fbar-dropdown-item all-item ${allActive?'active':''}" data-code="all">` +
        `<span class="fbar-cb">${allActive?'✓':''}</span>All Courses</div>` +
      list.map(c => {
        const active = filters.course.includes(c.code);
        return `<div class="fbar-dropdown-item ${active?'active':''}" data-code="${c.code}">` +
               `<span class="fbar-cb">${active?'✓':''}</span>${escapeHtml(c.code)} – ${escapeHtml(c.name)}</div>`;
      }).join('') +
      `<div class="fbar-dropdown-footer">` +
        `<button type="button" class="fbar-clear-btn">Clear</button>` +
        `<button type="button" class="fbar-done-btn">Done</button>` +
      `</div>`;

    listEl.querySelectorAll('.fbar-dropdown-item').forEach(item => {
      item.addEventListener('click', e => {
        e.stopPropagation();
        const code = item.dataset.code;
        if (code === 'all') {
          filters.course = [];
        } else {
          const i = filters.course.indexOf(code);
          if (i === -1) filters.course.push(code); else filters.course.splice(i, 1);
        }
        updateCourseButtonLabel();
        renderAll(); // renderAll() re-invokes populateCourseDropdown(filters.year); the 'hidden' class is untouched so the list stays open
      });
    });
    listEl.querySelector('.fbar-clear-btn').addEventListener('click', e => {
      e.stopPropagation();
      filters.course = [];
      updateCourseButtonLabel();
      renderAll();
    });
    listEl.querySelector('.fbar-done-btn').addEventListener('click', e => {
      e.stopPropagation();
      listEl.classList.add('hidden');
    });

    updateCourseButtonLabel();
  }
  function updateCourseButtonLabel() {
    const btn = document.getElementById('course-filter-btn-text');
    const sel = filters.course;
    if (sel.length === 0) { btn.textContent = 'All Courses'; return; }
    if (sel.length === 1) {
      const c = CourseData.findCourse(sel[0]);
      btn.textContent = c ? `${c.code} – ${c.name}` : sel[0];
      return;
    }
    if (sel.length <= 3) { btn.textContent = sel.join(', '); return; }
    btn.textContent = sel.length + ' Courses selected';
  }
  document.getElementById('course-filter-btn').addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('course-filter-list').classList.toggle('hidden');
  });
  document.addEventListener('click', () => document.getElementById('course-filter-list').classList.add('hidden'));

  // ════════════════════════════════════════════════════════════
  // MONTH DROPDOWN (Aug 2026 → Apr 2027)
  // ════════════════════════════════════════════════════════════
  (function populateMonthDropdown() {
    const sel = document.getElementById('filter-month');
    MONTH_SEQUENCE.forEach(m => {
      const o = document.createElement('option'); o.value = m.value; o.textContent = m.label; sel.appendChild(o);
    });
  })();
  document.getElementById('filter-month').addEventListener('change', e => {
    filters.month = e.target.value;
    if (filters.month !== 'all') {
      const m = MONTH_SEQUENCE.find(x => x.value === filters.month);
      if (m) {
        calDate = new Date(m.year, m.month, 1);
        const wantSemester = m.month >= 7 ? 'fall' : 'winter'; // Aug-Dec = fall, Jan-Apr = winter
        if (wantSemester !== currentSemester) {
          currentSemester = wantSemester;
          document.querySelectorAll('#semester-btn-row .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.semester===wantSemester));
          refreshSessions(currentSemester, localStorage.getItem(SESSIONS_VERSION_KEY) ? 'cache' : 'server');
        }
        filters.week = 'all'; filters.weekSemester = currentSemester;
        populateWeekButtons();
      }
    }
    renderAll();
  });

  // ════════════════════════════════════════════════════════════
  // YEAR + WEEK BUTTON NAVIGATION
  // ════════════════════════════════════════════════════════════
  // ════════════════════════════════════════════════════════════
  // YEAR + SEMESTER + WEEK BUTTON NAVIGATION
  // ════════════════════════════════════════════════════════════
  document.getElementById('year-btn-row').addEventListener('click', e => {
    const btn = e.target.closest('.pill-btn'); if (!btn) return;
    document.querySelectorAll('#year-btn-row .pill-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    filters.year = btn.dataset.year;
    populateCourseDropdown(filters.year); // reconciles filters.course in place
    renderAll();
  });

  document.getElementById('semester-btn-row').addEventListener('click', e => {
    const btn = e.target.closest('.pill-btn'); if (!btn) return;
    document.querySelectorAll('#semester-btn-row .pill-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentSemester = btn.dataset.semester;
    refreshSessions(currentSemester, localStorage.getItem(SESSIONS_VERSION_KEY) ? 'cache' : 'server');
    filters.week = 'all'; filters.weekSemester = currentSemester;
    populateWeekButtons();
    calDate = weekMondaySem(currentSemester, 1);
    renderAll();
  });

  function populateWeekButtons() {
    const row1 = document.getElementById('week-btn-row-1');
    const row2 = document.getElementById('week-btn-row-2');
    const count = currentSemester === 'winter' ? WINTER_WEEKS_COUNT : FALL_WEEKS_COUNT;

    row1.innerHTML = `<button class="pill-btn ${filters.week==='all'?'active':''}" data-week="all">All Weeks</button>` +
      Array.from({length: 8}, (_,i) => i+1).map(w =>
        `<button class="pill-btn ${String(filters.week)===String(w)?'active':''}" data-week="${w}">${weekButtonLabelSem(currentSemester, w)}</button>`).join('');
    row2.innerHTML = Array.from({length: Math.max(count-8,0)}, (_,i) => i+9).map(w =>
      `<button class="pill-btn ${String(filters.week)===String(w)?'active':''}" data-week="${w}">${weekButtonLabelSem(currentSemester, w)}</button>`).join('');

    // Mobile dropdown mirrors the same options
    const mobileSel = document.getElementById('week-mobile-select');
    mobileSel.innerHTML = `<option value="all">All Weeks</option>` +
      Array.from({length: count}, (_,i) => i+1).map(w => `<option value="${w}">${weekButtonLabelSem(currentSemester, w)}</option>`).join('');
    mobileSel.value = filters.week;
    // The chips are one strip that scrolls sideways: keep the chosen week in view.
    requestAnimationFrame(() => {
      const chip = document.querySelector('#week-pill-block .pill-btn.active'), strip = chip && chip.closest('.week-btn-lines');
      if (strip) strip.scrollLeft = chip.offsetLeft - strip.offsetLeft - strip.clientWidth / 2 + chip.offsetWidth / 2;
    });
  }
  document.getElementById('week-mobile-select').addEventListener('change', e => {
    document.querySelectorAll('#week-btn-row-1 .pill-btn, #week-btn-row-2 .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.week===e.target.value));
    filters.week = e.target.value;
    filters.weekSemester = currentSemester;
    if (e.target.value !== 'all') {
      calDate = weekMondaySem(currentSemester, parseInt(e.target.value));
      if (calView === 'month') setView('workweek');   // Day, Week and List stay as they are, just on that week
    }
    renderAll();
  });
  function wireWeekButtonRow(rowId) {
    document.getElementById(rowId).addEventListener('click', e => {
      const btn = e.target.closest('.pill-btn'); if (!btn) return;
      document.querySelectorAll('#week-btn-row-1 .pill-btn, #week-btn-row-2 .pill-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      filters.week = btn.dataset.week;
      filters.weekSemester = currentSemester;
      document.getElementById('week-mobile-select').value = btn.dataset.week;
      if (btn.dataset.week !== 'all') {
        calDate = weekMondaySem(currentSemester, parseInt(btn.dataset.week));
        if (calView === 'month') setView('workweek');   // Day, Week and List stay as they are, just on that week
      }
      renderAll();
    });
  }
  wireWeekButtonRow('week-btn-row-1');
  wireWeekButtonRow('week-btn-row-2');

  // ════════════════════════════════════════════════════════════
  // COLOR TOGGLE
  // ════════════════════════════════════════════════════════════
  // Lucide icons (ISC licence), inline so there is nothing extra to download.
  const icon = body => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
  const ICONS = {
    palette: icon('<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>'),
    moon: icon('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
    sun: icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
    sliders: icon('<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>'),
    up: icon('<path d="m18 15-6-6-6 6"/>'), down: icon('<path d="m6 9 6 6 6-6"/>'),
    panel: icon('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>'),
  };
  function updateColorToggleBtn() {
    const btn = document.getElementById('color-toggle');
    btn.innerHTML = `${ICONS.palette}<span>Colours: ${colorsOn ? 'On' : 'Off'}</span>`;
    btn.setAttribute('aria-pressed', String(colorsOn));
  }
  updateColorToggleBtn();
  document.getElementById('color-toggle').addEventListener('click', () => {
    colorsOn = !colorsOn;
    localStorage.setItem('timetable_colors', JSON.stringify(colorsOn));
    updateColorToggleBtn();
    renderAll();
  });
  document.getElementById('add-session-btn').addEventListener('click', () => {
    if (!isAdmin) return;
    openForm(null, dateKey(calDate));
  });

  // ════════════════════════════════════════════════════════════
  // CALENDAR RENDER — MONTH + WEEK (compressed proportional time-grid)
  // ════════════════════════════════════════════════════════════
  function renderCalendar() {
    const data = getFiltered();
    const el = document.getElementById('calendar-body');
    const labelEl = document.getElementById('cal-label');

    if (calView === 'month') {
      labelEl.textContent = monthLabel(calDate);
      renderMonthView(el, data);
    } else if (calView === 'day') {
      const day = new Date(calDate.getFullYear(), calDate.getMonth(), calDate.getDate());
      const sw = calcSemesterWeek(dateKey(day));
      labelEl.textContent = `${sw.semester === 'winter' ? 'Winter' : 'Fall'} Week ${sw.week} : `
        + day.toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      el.style.setProperty('--tg-days', 1);
      renderWeekView(el, [day], data);
    } else {
      const days = buildWeekDays(calDate, calView === 'week' ? 7 : 5);
      const sw = calcSemesterWeek(dateKey(days[0]));
      labelEl.textContent = weekHeaderLabelSem(days, sw.semester, sw.week);
      el.style.setProperty('--tg-days', days.length);
      if (PHONE.matches) {
        // Phones: five (or seven) day columns don't fit, so show one day with a strip of the week's days.
        if (phoneDayIdx === null || phoneDayIdx >= days.length) { const t = days.findIndex(d => isToday(d)); phoneDayIdx = t >= 0 ? t : 0; }
        renderWeekView(el, [days[phoneDayIdx]], data, { allDays: days, dayIdx: phoneDayIdx });
      } else {
        renderWeekView(el, days, data);
      }
    }
    syncSideColumnHeight();
  }
  // Phone-width screens get the one-day Week view; crossing the width redraws.
  PHONE.addEventListener?.('change', () => { if (calView === 'week') renderCalendar(); });

  function syncSideColumnHeight() {
    requestAnimationFrame(() => {
      const card = document.getElementById('cal-card');
      const side = document.querySelector('.side-column');
      if (card && side && !card.classList.contains('hidden')) {
        side.style.setProperty('--side-total-height', card.offsetHeight + 'px');
      }
    });
  }

  function renderMonthView(container, data) {
    const cells = buildMonthGrid(calDate.getFullYear(), calDate.getMonth())
      .filter(c => { const dow = c.date.getDay(); return dow !== 0 && dow !== 6; }); // Mon-Fri only

    let html = `<div class="cal-month">
      <div class="cal-dow-header">${DOW7.map(d=>`<div class="cal-dow">${d}</div>`).join('')}</div>
      <div class="cal-grid">`;

    cells.forEach(cell => {
      const dk = dateKey(cell.date);
      const dayRows = data.filter(s => s.date === dk).map(s => {
        let st = Math.max(timeToMinutes(s.startTime), DAY_START_MIN);
        let en = Math.min(timeToMinutes(s.endTime) ?? st+50, DAY_END_MIN);
        if (en <= st) en = st + 5;
        return { ...s, _start: st, _end: en };
      });
      // Merge lab-day rows into tiles (same grouping as week view) so a
      // multi-row lab program shows as one chip, not one chip per row.
      const labTiles = buildLabTiles(dayRows);
      const plain = dayRows.filter(s => !s.labGroupId);
      const events = [...labTiles, ...plain].sort((a,b) => (a.start ?? a._start) - (b.start ?? b._start));

      const isTd = isToday(cell.date);
      const cls = ['cal-cell', !cell.current && 'cal-other', isTd && 'cal-today'].filter(Boolean).join(' ');

      html += `<div class="${cls}">
        <div class="cal-date-num">${isTd ? `<span class="today-dot">${cell.date.getDate()}</span>` : cell.date.getDate()}</div>
        <div class="cal-events">`;

      const MAX = 3;
      events.slice(0, MAX).forEach(s => html += renderMonthChip(s));
      if (events.length > MAX) {
        const overflow = events.slice(MAX);
        html += `<div class="cal-overflow-wrap">`;
        overflow.forEach(s => html += renderMonthChip(s, true));
        html += `<button class="cal-more-btn" data-count="${overflow.length}">+${overflow.length} more</button></div>`;
      }
      html += `</div></div>`;
    });
    html += '</div></div>';
    container.innerHTML = html;
    wireBlockClicks(container);
    wireOverflowButtons(container);
    wireLabTileClicks(container);
  }

  function renderMonthChip(s, hidden) {
    if (s.isLabTile) {
      // Merged lab tile — same grouped content as the week view, condensed
      // to fit a month cell: course/type + a short topic summary.
      const topicSummary = s.wholeClassTopics.concat(s.rotationStations.map(r=>r.topic)).filter(Boolean);
      const summaryText = topicSummary.length ? topicSummary[0] + (topicSummary.length > 1 || s.srlList.length ? ' +more' : '') : (s.srlList[0]?.topic || '');
      return `<div class="cal-event tg-lab-tile ${hidden?'cal-event-hidden':''}" data-ids="${s.items.map(i=>i.id).join(',')}">
        <span class="cal-event-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</span>
        <span class="cal-event-l2">${escapeHtml(summaryText)}</span>
      </div>`;
    }
    const color = colorsOn ? getCourseColor(s.course) : { bg: 'var(--surface-2)', border: 'var(--border-2)' };
    return `<div class="cal-event ${hidden?'cal-event-hidden':''}" style="background:${color.bg};border-left-color:${color.border}" data-id="${s.id}">
      <span class="cal-event-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</span>
      <span class="cal-event-l2">${escapeHtml(s.topic||'')}</span>
    </div>`;
  }

  // ── Timeline compression: empty (all-day, no-session) time ranges are
  // squeezed down to a small fixed width instead of consuming real space ──
  const GAP_COMPRESS_MIN = 20;
  function buildWeekTimeline(days, weekEvents) {
    const intervals = weekEvents.map(s => {
      let st = timeToMinutes(s.startTime);
      let en = timeToMinutes(s.endTime) ?? st + 50;
      st = Math.max(st, DAY_START_MIN); en = Math.min(en, DAY_END_MIN);
      if (en <= st) en = st + 5;
      return [st, en];
    });
    const points = new Set([DAY_START_MIN, DAY_END_MIN]);
    intervals.forEach(([s,e]) => { points.add(s); points.add(e); });
    for (let m = DAY_START_MIN; m <= DAY_END_MIN; m += 60) points.add(m);
    const sorted = [...points].sort((a,b)=>a-b);

    const segs = [];
    for (let i = 0; i < sorted.length-1; i++) {
      const t0 = sorted[i], t1 = sorted[i+1];
      if (t1 <= t0) continue;
      const hasContent = intervals.some(([s,e]) => s < t1 && e > t0);
      const dur = t1 - t0;
      segs.push({ t0, t1, weight: hasContent ? dur : Math.min(dur, GAP_COMPRESS_MIN) });
    }
    const total = segs.reduce((a,s)=>a+s.weight,0) || 1;
    let cum = 0;
    const bp = [{ t: sorted[0], pct: 0 }];
    segs.forEach(s => { cum += s.weight; bp.push({ t: s.t1, pct: cum/total*100 }); });

    function toPct(min) {
      for (let i = 0; i < bp.length-1; i++) {
        const a = bp[i], b = bp[i+1];
        if (min >= a.t && min <= b.t) return b.t === a.t ? a.pct : a.pct + (min-a.t)/(b.t-a.t) * (b.pct-a.pct);
      }
      return min <= sorted[0] ? 0 : 100;
    }
    const hourMarks = sorted.filter(m => (m - DAY_START_MIN) % 60 === 0);
    return { toPct, hourMarks };
  }
  function fmtHourLabel(min) {
    const h24 = Math.floor(min/60), m = min%60;
    const h12 = ((h24 + 11) % 12) + 1;
    return `${h12}:${String(m).padStart(2,'0')}${h24 < 12 ? 'am' : 'pm'}`;
  }

  // Group same-day sessions by their EXACT start time (not general interval
  // overlap — overlap-based merging was chaining unrelated later sessions
  // into one runaway 8:30 cluster whenever an earlier session's span was long).
  // Each distinct start-time value becomes its own slot; a slot with 2+
  // sessions renders as a Month-view-style stacked mini-list with "+N more".
  // Events this long (minutes) render as their own standalone block instead of
  // being swept into a same-start-time mini-list with a short lecture. Without
  // this, a full-day event (e.g. a Block Week orientation camp) sharing an exact
  // start time with a 50-minute lecture would stretch the shared mini-list box
  // to the full-day event's length, leaving a mostly-empty box with just its
  // left border visible for the rest of the day — reads as a stray blue frame.
  const LONG_EVENT_MIN = 240;

  function bucketEventsByStartTime(events) {
    const groups = new Map();
    const longSingles = [];
    events.forEach(ev => {
      if ((ev._end - ev._start) >= LONG_EVENT_MIN) { longSingles.push(ev); return; }
      // Key includes the course's lane rank, not just the clock time —
      // otherwise a 3xx and a 5xx session sharing an 8:30 start get zipped
      // into one shared box, and that box can only carry ONE rank for band
      // placement (whichever session happened to be first), dragging the
      // other course into the wrong band along with it. Same-rank sessions
      // sharing a start time still merge into one compact mini-list, same
      // as before — that part of the behavior is unchanged and intentional.
      const key = courseLaneRank(ev.course) + '|' + (ev.startTime || '');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ev);
    });
    const buckets = [...groups.values()]
      .map(items => ({ start: Math.min(...items.map(i=>i._start)), end: Math.max(...items.map(i=>i._end)), items }));
    longSingles.forEach(ev => buckets.push({ start: ev._start, end: ev._end, items: [ev] }));
    return buckets.sort((a,b) => a.start - b.start);
  }

  // Different start-time buckets can still genuinely overlap in real time
  // (e.g. a 2xx session 10:30–11:30 and a 3xx session 10:45–12:15,
  // especially common in the "All Years" view). Give each such bucket its
  // own side-by-side lane instead of letting them paint on top of each other.
  //
  // Lane rank is derived from the COURSE NUMBER, not the session's stored
  // 'year' field — the field can be missing/wrong on individual sessions
  // (manual data entry drift), which throws lanes off even when the course
  // number itself is perfectly fine. Course number is always present and
  // unambiguous: 2xx -> left, 3xx -> middle, 4xx/5xx -> right. This holds
  // for both curricula — New (200s/300s/400s) and Legacy (440, 500s).
  function courseLaneRank(courseStr) {
    const n = parseInt(courseStr, 10);
    if (!Number.isFinite(n)) return 99; // non-numeric (e.g. 'TBC') sorts last, rightmost
    if (n < 300) return 1;  // 2xx
    if (n < 400) return 2;  // 3xx
    return 3;                // 4xx / 5xx
  }
  function laneRank(item) {
    return courseLaneRank(item.items?.[0]?.course);
  }

  function assignLanes(clusters) {
    // Fixed banding: each rank (2xx / 3xx / 4xx-5xx) gets its own
    // FIXED-WIDTH band for the entire day, not just within whichever
    // moment happens to be overlapping. The old approach counted lanes
    // per locally-overlapping time window — so if three 2xx sessions
    // happened to overlap each other around 9am, the 2xx group alone
    // needed 2 lanes right then, which pushed 3xx/4xx-5xx further right
    // for that window only. An hour later, with fewer things overlapping,
    // the same 3xx course would land in a different horizontal spot.
    // That's the "messy"/shifting-column look. Fixing each rank to its
    // own band for the whole day keeps 2xx always left, 3xx always
    // middle, 4xx/5xx always right — no matter what else is scheduled
    // nearby in time.
    const ranksPresent = [...new Set(clusters.map(laneRank))].sort((a,b) => a-b);
    const bandOf = new Map(ranksPresent.map((r,i) => [r, i]));
    const bandCount = ranksPresent.length || 1;

    // Within a band, sessions of that same rank that genuinely overlap
    // each other in time still need their own sub-lanes — but that
    // packing is scoped to LOCAL time-overlap windows within the band,
    // not the whole day. Sizing every same-rank session off a single
    // day-wide sub-lane count meant an isolated session at 10am could get
    // squeezed to half-width just because two *other* same-rank sessions
    // happened to overlap each other at 9am — leaving it needlessly
    // narrow (truncated text) and leaving the rest of its band empty.
    ranksPresent.forEach(r => {
      const items = clusters.filter(c => laneRank(c) === r).sort((a,b) => a.start - b.start);
      const groups = [];
      let current = null;
      items.forEach(c => {
        if (current && c.start < current.maxEnd) { current.items.push(c); current.maxEnd = Math.max(current.maxEnd, c.end); }
        else { current = { items: [c], maxEnd: c.end }; groups.push(current); }
      });
      groups.forEach(g => {
        const laneEnds = [];
        g.items.forEach(c => {
          let lane = laneEnds.findIndex(end => end <= c.start);
          if (lane === -1) { lane = laneEnds.length; laneEnds.push(c.end); } else { laneEnds[lane] = c.end; }
          c.subLane = lane;
        });
        const subLaneCount = laneEnds.length;
        g.items.forEach(c => { c.subLaneCount = subLaneCount; });
      });
    });

    clusters.forEach(c => {
      c.bandIndex = bandOf.get(laneRank(c));
      c.bandCount = bandCount;
    });
    return clusters;
  }

  // Group same-day, same-course sessions that carry a labGroupId into
  // compact tiles. Rather than matching an exact labGroupId+column string
  // (different sections of one lab day — whole-class intro, color rotation,
  // SRL — can carry different labGroupId suffixes), this groups by course
  // first, then splits into separate tiles only where a real time gap
  // exists (e.g. a lunch break) — so continuous/overlapping content from
  // any labGroupId variant merges into one tile, while genuinely separate
  // time blocks (like a Block Week's AM vs PM session) stay apart.
  function buildLabTiles(events) {
    const byCourse = new Map();
    events.filter(ev => ev.labGroupId).forEach(ev => {
      if (!byCourse.has(ev.course)) byCourse.set(ev.course, []);
      byCourse.get(ev.course).push(ev);
    });

    const NOON_MIN = 12 * 60;
    const tiles = [];
    byCourse.forEach(items => {
      // "Block Week" style days (labGroupId prefixed BlockWeek) explicitly
      // split into a morning and afternoon session; every other lab course
      // merges its entire day into one tile regardless of internal gaps
      // (e.g. a lunch break inside a rotation should NOT split the tile).
      const isBlockWeek = items.some(i => String(i.labGroupId||'').startsWith('BlockWeek'));
      if (isBlockWeek) {
        const am = items.filter(i => i._start < NOON_MIN);
        const pm = items.filter(i => i._start >= NOON_MIN);
        [am, pm].forEach(group => {
          if (!group.length) return;
          tiles.push({ start: Math.min(...group.map(i=>i._start)), end: Math.max(...group.map(i=>i._end)), items: group });
        });
      } else {
        tiles.push({ start: Math.min(...items.map(i=>i._start)), end: Math.max(...items.map(i=>i._end)), items });
      }
    });

    return tiles.map(t => summarizeLabTile(t));
  }

  function isWholeClass(s) { return String(s.group||'').trim().toLowerCase() === 'all'; }

  const YEAR2_LAB_COURSES = ['200','304','306','308','315','317','319'];
  function summarizeLabTile(t) {
    const items = t.items;
    const hasLab = items.some(i => i.type === 'LAB');
    const labelType = hasLab ? 'LAB' : items[0].type;
    const isYear2Lab = YEAR2_LAB_COURSES.includes(String(items[0]?.course));

    const wholeClass = items.filter(i => (isYear2Lab || i.type !== 'SRL') && isWholeClass(i)).sort((a,b) => a._start - b._start);
    const rotationRaw = items.filter(i => (isYear2Lab || i.type !== 'SRL') && !isWholeClass(i));
    // Preserve the true source-file topic order via an explicit sortOrder
    // field when present (set during import) — Firestore doesn't guarantee
    // document order, so without this, station order can appear arbitrary.
    const hasSortOrder = rotationRaw.length && rotationRaw.every(i => i.sortOrder != null && i.sortOrder !== '');
    const rotation = hasSortOrder ? [...rotationRaw].sort((a,b) => Number(a.sortOrder) - Number(b.sortOrder)) : rotationRaw;
    const srl = isYear2Lab ? [] : items.filter(i => i.type === 'SRL').sort((a,b) => a._start - b._start);

    const wholeClassInstructors = [...new Set(wholeClass.flatMap(i => [shortInstructorName(i.primaryInstructor,i.primaryInstructorDisplay), shortInstructorName(i.secondaryInstructor,i.secondaryInstructorDisplay)]).filter(Boolean))];

    const stationOrder = []; const seenStation = new Set();
    rotation.forEach(i => { if (!seenStation.has(i.topic)) { seenStation.add(i.topic); stationOrder.push(i.topic); } });
    const rotationStations = stationOrder.map(topic => {
      const row = rotation.find(i => i.topic === topic);
      const primary = shortInstructorName(row.primaryInstructor, row.primaryInstructorDisplay);
      // hideSecondaryOnTile is a narrow, brand-new field only a one-off
      // admin fixer ever sets — it defaults to unset (falsy) for every
      // existing session, so this can't change how any other lab tile
      // renders. It exists because there's no way to make the calendar
      // tile show NO secondary instructor while leaving the raw
      // secondaryInstructor field (and the admin popup, which reads that
      // field directly) untouched — an empty secondaryInstructorDisplay
      // can't be distinguished from "not set" without risking every other
      // session that already defaults to an empty Display field.
      const secondary = row.hideSecondaryOnTile ? '' : shortInstructorName(row.secondaryInstructor, row.secondaryInstructorDisplay);
      return { topic, instructor: [primary, secondary ? `(${secondary})` : ''].filter(Boolean).join(' ') };
    });

    const srlSeen = new Set();
    const srlList = [];
    srl.forEach(i => { if (!srlSeen.has(i.topic)) { srlSeen.add(i.topic); srlList.push({ topic: i.topic, instructor: shortInstructorName(i.primaryInstructor, i.primaryInstructorDisplay) }); } });

    return {
      start: t.start, end: t.end, isLabTile: true,
      course: items[0].course, type: labelType,
      wholeClassTopics: wholeClass.map(i => i.topic), wholeClassInstructors,
      rotationStations, srlList, items,
    };
  }

  function renderWeekView(container, days, data, phone = null) {
    const weekEvents = data.filter(s => days.some(d => dateKey(d) === s.date));
    const timeline = buildWeekTimeline(days, weekEvents);
    // One column per day shown (five normally, one on a phone).
    const gridCols = phone ? ` style="grid-template-columns:54px repeat(${days.length}, 1fr)"` : '';

    let html = phone ? `<div class="tg-daypick" role="tablist">${phone.allDays.map((d, i) =>
      `<button class="tg-daypick-btn${i === phone.dayIdx ? ' active' : ''}${isToday(d) ? ' today' : ''}" data-dayidx="${i}" role="tab" aria-selected="${i === phone.dayIdx}">`
      + `<span>${d.toLocaleDateString('en-CA', { weekday: 'short' })}</span><b>${d.getDate()}</b></button>`).join('')}</div>` : '';
    html += `<div class="tg-wrap"${gridCols}><div class="tg-corner"></div>`;
    days.forEach(d => {
      const isTd = isToday(d);
      html += `<div class="tg-day-head ${isTd?'today-head':''}"><div class="week-dow">${d.toLocaleDateString('en-CA', { weekday: days.length === 1 ? 'long' : 'short' })}</div><div class="week-date">${d.getDate()}</div></div>`;
    });
    html += `</div>`;

    html += `<div class="tg-body"${gridCols}>
      <div class="tg-time-axis"><div class="tg-track">${timeline.hourMarks.map(m => `<div class="tg-hour-label" style="top:${timeline.toPct(m)}%">${fmtHourLabel(m)}</div>`).join('')}</div></div>`;

    days.forEach(d => {
      const dk = dateKey(d);
      const isTd = isToday(d);
      const events = weekEvents.filter(s => s.date === dk).map(s => {
        let st = Math.max(timeToMinutes(s.startTime), DAY_START_MIN);
        let en = Math.min(timeToMinutes(s.endTime) ?? st+50, DAY_END_MIN);
        if (en <= st) en = st + 5;
        return { ...s, _start: st, _end: en };
      });

      const labTiles = buildLabTiles(events);
      const plainEvents = events.filter(ev => !ev.labGroupId);
      const clusters = bucketEventsByStartTime(plainEvents);
      const renderItems = assignLanes([...labTiles, ...clusters].sort((a,b) => a.start - b.start));

      html += `<div class="tg-day-col ${isTd?'today-col':''}"><div class="tg-track">`;
      html += timeline.hourMarks.map(m => `<div class="tg-gridline" style="top:${timeline.toPct(m)}%"></div>`).join('');

      renderItems.forEach(cluster => {
        const topPct = timeline.toPct(cluster.start), heightPct = Math.max(timeline.toPct(cluster.end) - topPct, 2);
        const bandCount = cluster.bandCount || 1, bandIndex = cluster.bandIndex || 0;
        const subLaneCount = cluster.subLaneCount || 1, subLane = cluster.subLane || 0;
        const bandWidth = 100 / bandCount;
        const subLaneWidth = bandWidth / subLaneCount;
        const leftPct = bandIndex * bandWidth + subLane * subLaneWidth;
        const posStyle = `top:${topPct}%;height:${heightPct}%;left:calc(${leftPct}% + 2px);width:calc(${subLaneWidth}% - 4px)`;

        if (cluster.isLabTile) {
          const singleHasRealGroup = cluster.items.length === 1 && (() => {
            const g = String(cluster.items[0].group||'').trim().toLowerCase();
            return g && g !== 'all';
          })();
          if (cluster.items.length === 1 && !singleHasRealGroup) {
            // A tile that ended up with just one row and no real group
            // assignment (e.g. a standalone whole-class session with
            // nothing else nearby in time) reads better as a plain simple
            // block, same as any LEC/SRL card. A single row WITH a genuine
            // group (e.g. "ABCD") still gets the full table + roster link,
            // since students still need to look up their group for it.
            const s = cluster.items[0];
            const color = colorsOn ? getCourseColor(s.course) : null;
            const style = colorsOn ? `${posStyle};background:${color.bg};border-left-color:${color.border}` : posStyle;
            const instrText = s.finalizedInstructors || tileInstructorNames(s) || s.primaryInstructor || '';
            html += `<div class="tg-block ${colorsOn?'':'colors-off'}" style="${style}" data-id="${s.id}">
              <div class="tg-block-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</div>
              <div class="tg-block-l2">${escapeHtml(s.topic||'')}</div>
              ${instrText ? `<div class="tg-block-l3">${escapeHtml(instrText)}</div>` : ''}
            </div>`;
          } else {
            const ids = cluster.items.map(i => i.id).join(',');
            let inner = '';
            if (cluster.wholeClassTopics.length) {
              inner += `<div class="tg-lab-section">` +
                cluster.wholeClassTopics.map(t => `<div class="tg-lab-line-bold">${escapeHtml(t)}</div>`).join('') +
                (cluster.wholeClassInstructors.length ? `<div class="tg-lab-line">${escapeHtml(cluster.wholeClassInstructors.join(', '))}</div>` : '') +
                `</div>`;
            }
            cluster.rotationStations.forEach(st => {
              inner += `<div class="tg-lab-section">
                <div class="tg-lab-line-bold">${escapeHtml(st.topic)}</div>
                ${st.instructor ? `<div class="tg-lab-line">${escapeHtml(st.instructor)}</div>` : ''}
              </div>`;
            });
            cluster.srlList.forEach(s => {
              inner += `<div class="tg-lab-section">
                <div class="tg-lab-line-bold">SRL: ${escapeHtml(s.topic)}</div>
                ${s.instructor ? `<div class="tg-lab-line">${escapeHtml(s.instructor)}</div>` : ''}
              </div>`;
            });
            html += `<div class="tg-block tg-lab-tile ${colorsOn?'':'colors-off'}" style="${posStyle}" data-ids="${escapeHtml(ids)}">
              <div class="tg-block-l1">${escapeHtml(cluster.course||'')} ${escapeHtml(cluster.type||'')}</div>
              <div class="tg-lab-tile-body">${inner}</div>
            </div>`;
          }
        } else if (cluster.items.length === 1) {
          const s = cluster.items[0];
          const color = colorsOn ? getCourseColor(s.course) : null;
          const style = colorsOn
            ? `${posStyle};background:${color.bg};border-left-color:${color.border}`
            : posStyle;
          const instrText = s.finalizedInstructors || tileInstructorNames(s) || s.primaryInstructor || 'TBD';
          html += `<div class="tg-block ${colorsOn?'':'colors-off'}" style="${style}" data-id="${s.id}">
            <div class="tg-block-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</div>
            <div class="tg-block-l2">${escapeHtml(s.topic||'')}</div>
            <div class="tg-block-l3">${escapeHtml(instrText)}</div>
          </div>`;
        } else {
          const MAX = 3;
          const shown = cluster.items.slice(0, MAX), overflow = cluster.items.slice(MAX);
          html += `<div class="tg-cluster" style="${posStyle}">`;
          shown.forEach(s => {
            const color = colorsOn ? getCourseColor(s.course) : { bg:'var(--surface-2)', border:'var(--border-2)' };
            html += `<div class="tg-cluster-item" style="border-left:3px solid ${colorsOn?color.border:'var(--border-2)'};background:${colorsOn?color.bg:'transparent'}" data-id="${s.id}">
              <div class="tg-block-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</div>
            </div>`;
          });
          if (overflow.length) {
            html += `<div class="tg-cluster-item tg-cluster-hidden-wrap" style="display:none">` +
              overflow.map(s => `<div class="tg-cluster-item tg-cluster-hidden" style="border-left:3px solid ${colorsOn?getCourseColor(s.course).border:'var(--border-2)'}" data-id="${s.id}"><div class="tg-block-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</div></div>`).join('') +
              `</div>`;
            overflow.forEach(s => {
              const color = colorsOn ? getCourseColor(s.course) : { bg:'var(--surface-2)', border:'var(--border-2)' };
              html += `<div class="tg-cluster-item tg-cluster-hidden" style="border-left:3px solid ${colorsOn?color.border:'var(--border-2)'};background:${colorsOn?color.bg:'transparent'}" data-id="${s.id}">
                <div class="tg-block-l1">${escapeHtml(s.course||'—')} ${escapeHtml(s.type||'')}</div>
              </div>`;
            });
            html += `<div class="tg-cluster-more" data-count="${overflow.length}">+${overflow.length} more</div>`;
          }
          html += `</div>`;
        }
      });

      html += `</div></div>`;
    });
    html += `</div>`;

    container.innerHTML = html;
    wireBlockClicks(container);
    wireClusterMore(container);
    wireLabTileClicks(container);
    container.querySelectorAll('.tg-daypick-btn').forEach(b => b.addEventListener('click', () => {
      phoneDayIdx = Number(b.dataset.dayidx); renderCalendar();
    }));
  }

  function wireBlockClicks(container) {
    container.querySelectorAll('.cal-event, .tg-block, .tg-cluster-item').forEach(el => {
      el.addEventListener('click', e => {
        e.stopPropagation();
        const s = allSessions.find(x => x.id === el.dataset.id);
        if (s) openDetail(s);
      });
    });
  }
  function wireOverflowButtons(container) {
    container.querySelectorAll('.cal-more-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const wrap = btn.closest('.cal-overflow-wrap');
        const hidden = wrap.querySelectorAll('.cal-event-hidden');
        const expanded = btn.dataset.expanded === '1';
        hidden.forEach(el => { el.style.display = expanded ? 'none' : 'flex'; });
        btn.dataset.expanded = expanded ? '0' : '1';
        btn.textContent = expanded ? `+${btn.dataset.count} more` : 'Show less';
        wireBlockClicks(wrap);
      });
    });
  }
  function wireClusterMore(container) {
    container.querySelectorAll('.tg-cluster-more').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const cluster = btn.closest('.tg-cluster');
        const hidden = cluster.querySelectorAll('.tg-cluster-hidden');
        const expanded = btn.dataset.expanded === '1';
        hidden.forEach(el => { el.style.display = expanded ? 'none' : 'block'; });
        btn.dataset.expanded = expanded ? '0' : '1';
        btn.textContent = expanded ? `+${btn.dataset.count} more` : 'Show less';
        wireBlockClicks(cluster);
      });
    });
  }
  function wireLabTileClicks(container) {
    container.querySelectorAll('.tg-lab-tile').forEach(el => {
      el.addEventListener('click', e => {
        e.stopPropagation();
        openLabMatrixDetail(el.dataset.ids.split(','));
      });
    });
  }

  // ════════════════════════════════════════════════════════════
  // SEARCH RESULTS — LIST VIEW
  // ════════════════════════════════════════════════════════════
  // A plain-words summary of the filters, for the List view's header.
  function filterSummary() {
    const parts = [];
    if (filters.year !== 'all') parts.push(`Year ${filters.year}`);
    parts.push(currentSemester === 'winter' ? 'Winter' : 'Fall');
    if (filters.week !== 'all') parts.push(`Week ${filters.week}`);
    if (filters.month !== 'all') { const m = MONTH_SEQUENCE.find(x => x.value === filters.month); parts.push(m ? m.label : filters.month); }
    if (filters.course.length) parts.push(filters.course.join(', '));
    if (filters.type !== 'all') parts.push(filters.type);
    if (filters.search) parts.push(`"${filters.search}"`);
    return parts.join(' · ');
  }

  function renderSearchResults() {
    const data = getFiltered().sort((a,b) => (a.date||'').localeCompare(b.date||'') || (a.startTime||'').localeCompare(b.startTime||''));
    const el = document.getElementById('search-results-body');
    const label = document.getElementById('cal-label');
    label.textContent = `${currentSemester === 'winter' ? 'Winter' : 'Fall'} semester`;
    const head = `<div class="results-count"><b>${data.length} session${data.length === 1 ? '' : 's'}</b> · ${escapeHtml(filterSummary())}</div>`;
    if (!data.length) { el.innerHTML = head + `<div class="results-empty">No sessions match these filters</div>`; syncSideColumnHeight(); return; }

    // A heading row each time the week changes, so the course reads week by week.
    const weekOf = s => { if (!s.date) return null; const sw = calcSemesterWeek(s.date); return `${sw.semester}-${sw.week}`; };
    const weekTitle = s => { const sw = calcSemesterWeek(s.date); return `Week ${sw.week} · ${weekRangeLabelSem(sw.semester, sw.week)}`; };
    let prev = null, rows = '', cards = '';
    data.forEach(s => {
      const wk = weekOf(s);
      if (wk && wk !== prev) {
        rows += `<tr class="results-week-row"><td colspan="12">${escapeHtml(weekTitle(s))}</td></tr>`;
        cards += `<div class="results-card-week">${escapeHtml(weekTitle(s))}</div>`;
        prev = wk;
      }
      rows += `<tr data-id="${s.id}">
        <td>${escapeHtml(String(s.week||''))}</td><td>${escapeHtml(s.dateRange||'')}</td><td>${escapeHtml(s.date||'')}</td>
        <td>${escapeHtml(s.day||'')}</td><td>${escapeHtml(s.startTime||'')}</td><td>${escapeHtml(s.endTime||'')}</td>
        <td>${escapeHtml(String(s.year||''))}</td><td>${escapeHtml(s.course||'')}</td><td>${escapeHtml(s.type||'')}</td>
        <td class="results-topic">${escapeHtml(s.topic||'')}</td><td>${escapeHtml(getRoom(s))}</td><td>${escapeHtml(getInstructorDisplay(s))}</td>
      </tr>`;
      // Phones: the same session as a small card instead of a 12-column row.
      cards += `<div class="results-card" data-id="${s.id}">
        <div class="results-card-top"><b>${escapeHtml(s.course||'')} ${escapeHtml(s.type||'')}</b><span>${escapeHtml(s.day||'')} ${escapeHtml(s.date||'')}</span></div>
        <div class="results-card-topic">${escapeHtml(s.topic||'')}</div>
        <div class="results-card-meta">${escapeHtml([`${s.startTime||''}–${s.endTime||''}`, getRoom(s), getInstructorDisplay(s)].filter(x => x && x !== '–').join(' · '))}</div>
      </div>`;
    });
    el.innerHTML = head + `<div class="results-table-wrap"><table class="results-table">
      <thead><tr>
        <th>Week</th><th>Date Range</th><th>Date</th><th>Day</th><th>Start</th><th>End</th>
        <th>Year</th><th>Course</th><th>Type</th><th>Topic</th><th>Room</th><th>Instructor(s)</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table></div><div class="results-cards">${cards}</div>`;
    el.querySelectorAll('tr[data-id], .results-card[data-id]').forEach(row => {
      row.addEventListener('click', () => { const s = allSessions.find(x=>x.id===row.dataset.id); if (s) openDetail(s); });
    });
    syncSideColumnHeight();
  }

  // ════════════════════════════════════════════════════════════
  // CALENDAR NAVIGATION
  // ════════════════════════════════════════════════════════════
  // Keeps currentSemester (and therefore the scoped sessions listener) in
  // sync with whatever date the calendar is actually showing — needed on
  // every navigation, not just when a specific Week filter is active,
  // since the prev/next arrows can walk calDate across the Fall/Winter
  // boundary on their own (e.g. browsing week-by-week with "All Weeks"
  // selected).
  function syncSemesterToCalDate() {
    const sw = calcSemesterWeek(dateKey(calDate));
    if (sw.semester !== currentSemester) {
      currentSemester = sw.semester;
      document.querySelectorAll('#semester-btn-row .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.semester===sw.semester));
      refreshSessions(currentSemester, localStorage.getItem(SESSIONS_VERSION_KEY) ? 'cache' : 'server');
    }
    return sw;
  }

  // When a specific Week filter is active, keep it in sync with whatever
  // week the calendar is actually showing — otherwise navigating with the
  // arrows leaves the filter pointing at the old week and the view goes
  // blank (nothing matches the stale week number anymore).
  function syncWeekFilterToCalDate() {
    const sw = syncSemesterToCalDate();
    if (!isTimeGrid(calView) || filters.week === 'all') return;
    filters.week = String(sw.week);
    filters.weekSemester = sw.semester;
    populateWeekButtons();
  }

  // ‹ › step by one day, one week or one month, depending on the view.
  function stepCalendar(dir) {
    if (calView === 'month') calDate = new Date(calDate.getFullYear(), calDate.getMonth() + dir, 1);
    else calDate = addDays(calDate, calView === 'day' ? dir : 7 * dir);
    syncWeekFilterToCalDate();
    renderCalendar();
  }
  document.getElementById('cal-prev').addEventListener('click', () => stepCalendar(-1));
  document.getElementById('cal-next').addEventListener('click', () => stepCalendar(1));
  document.getElementById('cal-today').addEventListener('click', () => { calDate = new Date(); syncWeekFilterToCalDate(); renderCalendar(); });

  // The view menu. The view picked here is remembered, so the page opens in it next time.
  (function wireViewMenu() {
    const picker = document.getElementById('cal-view-picker');
    const btn = document.getElementById('cal-view-current');
    const menu = document.getElementById('cal-view-menu');
    const open = show => {
      menu.classList.toggle('hidden', !show);
      picker.classList.toggle('open', show);
      btn.setAttribute('aria-expanded', String(show));
    };
    btn.addEventListener('click', e => { e.stopPropagation(); open(menu.classList.contains('hidden')); });
    menu.addEventListener('click', e => {
      const item = e.target.closest('.cal-view-item'); if (!item) return;
      open(false);
      viewBeforeSearch = null;
      localStorage.setItem(VIEW_KEY, item.dataset.view);
      setView(item.dataset.view);
      renderAll();
    });
    document.addEventListener('click', e => { if (!picker.contains(e.target)) open(false); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') open(false); });
  })();

  // ════════════════════════════════════════════════════════════
  // SEARCH / RESET / CHIPS
  // ════════════════════════════════════════════════════════════
  // Typing a search still opens the List, as before; clearing it returns to
  // the calendar view you were on.
  let viewBeforeSearch = null;
  document.getElementById('search-input').addEventListener('input', e => {
    const was = filters.search;
    filters.search = e.target.value;
    if (!was && filters.search && calView !== 'list') { viewBeforeSearch = calView; setView('list'); }
    else if (was && !filters.search && viewBeforeSearch) { setView(viewBeforeSearch); viewBeforeSearch = null; }
    renderAll();
  });
  document.getElementById('filter-type').addEventListener('change', e => { filters.type = e.target.value; renderAll(); });

  function resetFilters() {
    filters = { search:'', year:'all', month:'all', week:'all', weekSemester:'fall', course:[], type:'all' };
    if (currentSemester !== 'fall') { currentSemester = 'fall'; refreshSessions(currentSemester, localStorage.getItem(SESSIONS_VERSION_KEY) ? 'cache' : 'server'); }
    document.getElementById('search-input').value = '';
    document.getElementById('filter-month').value = 'all';
    document.getElementById('filter-type').value = 'all';
    document.querySelectorAll('#year-btn-row .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.year==='all'));
    document.querySelectorAll('#semester-btn-row .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.semester==='fall'));
    populateWeekButtons();
    populateCourseDropdown('all');
    renderAll();
  }
  document.getElementById('reset-filters').addEventListener('click', resetFilters);
  document.getElementById('chips-clear').addEventListener('click', resetFilters);

  function renderChips() {
    const active = [];
    if (filters.year   !== 'all') active.push({k:'year',  l:`Year ${filters.year}`});
    if (filters.week   !== 'all') active.push({k:'week',  l:`${filters.weekSemester==='winter'?'Winter':'Fall'} Week ${filters.week}`});
    if (filters.month  !== 'all') { const m = MONTH_SEQUENCE.find(x=>x.value===filters.month); active.push({k:'month', l:`Month: ${m?m.label:filters.month}`}); }
    filters.course.forEach(code => {
      const c = CourseData.findCourse(code);
      active.push({k:`course:${code}`, l:`Course: ${code}${c?' – '+c.name.slice(0,24):''}`});
    });
    if (filters.type   !== 'all') active.push({k:'type',  l:`Type: ${filters.type}`});
    if (filters.search)           active.push({k:'search',l:`"${filters.search}"`});

    const row = document.getElementById('active-chips-row');
    const chips = document.getElementById('filter-chips');
    if (!active.length) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    chips.innerHTML = active.map(c => `<span class="fbar-chip">${c.l}<button class="fbar-chip-x" data-k="${c.k}">×</button></span>`).join('');
    chips.querySelectorAll('.fbar-chip-x').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const k = btn.dataset.k;
        if (k === 'search') { filters.search=''; document.getElementById('search-input').value=''; }
        else if (k === 'month') { filters.month='all'; document.getElementById('filter-month').value='all'; }
        else if (k === 'type') { filters.type='all'; document.getElementById('filter-type').value='all'; }
        else if (k.indexOf('course:') === 0) { const code = k.slice('course:'.length); filters.course = filters.course.filter(c => c !== code); }
        else if (k === 'year') { filters.year='all'; filters.course=[]; document.querySelectorAll('#year-btn-row .pill-btn').forEach(b=>b.classList.toggle('active',b.dataset.year==='all')); populateCourseDropdown('all'); }
        else if (k === 'week') { filters.week='all'; document.querySelectorAll('#week-btn-row-1 .pill-btn, #week-btn-row-2 .pill-btn').forEach(b=>b.classList.toggle('active',b.dataset.week==='all')); }
        renderAll();
      });
    });
  }

  // ════════════════════════════════════════════════════════════
  // READ-ONLY DETAIL POPUP (click any session block)
  // ════════════════════════════════════════════════════════════
  function fmtDetailDate(dateStr) {
    if (!dateStr) return '';
    return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // Course Coordinators/Instructors can propose edits to an existing session
  // (change-requests.js) but never write to it directly like an admin does —
  // returns their active role profile, or null if the signed-in account
  // isn't one. This alone does NOT mean they can request changes to any
  // particular session — see requesterRoleForSession below.
  function requesterRole() {
    const r = window.Timetable && window.Timetable.getCurrentRole && window.Timetable.getCurrentRole();
    return (!isAdmin && r && r.status === 'active' && ['cc', 'instructor'].includes(r.role)) ? r : null;
  }
  // Normalizes a person's name for matching: lowercases, splits into words,
  // sorts them. This makes "David Hall" and "Hall David" compare equal —
  // source spreadsheets list Last Name/First Name separately, so someone
  // typing their name at signup in "Last First" order shouldn't silently
  // fail to match session data stored as "First Last" (or vice versa).
  // Exported so auth-roles.js (signup's nameLower) and change-requests.js
  // (a swap's facultyBNameLower) normalize identically — a mismatch between
  // any of the three would silently break matching again.
  function normalizeNameForMatch(str) {
    return String(str || '').trim().toLowerCase().split(/\s+/).filter(Boolean).sort().join(' ');
  }
  window.Timetable.normalizeNameForMatch = normalizeNameForMatch;
  // Splits a name/field into lowercase word tokens, treating anything that
  // isn't a letter, digit, hyphen, apostrophe or period as a separator (so
  // "Name)" and "(Name" tokenize the same as "Name").
  function nameTokens(str) {
    return String(str || '').toLowerCase().split(/[^\p{L}\p{N}'’.-]+/u).filter(Boolean);
  }
  // A free-text instructor field is messy in real data: several names
  // separated by commas/semicolons/newlines/"+", parentheses
  // ("Alanna Zantingh (Erin Fierheller, Holly Sparks)"), and role labels
  // ("Eq: Alanna Zantingh, SA: Crystal Makwana"). So instead of requiring a
  // whole comma-separated chunk to equal the name, split into chunks and
  // check that ALL of the name's words appear in ONE chunk — word-order and
  // extra-word insensitive ("Vinicius Camargo" matches "Vinicius De Anhaia
  // Camargo)"), but words spread across different people don't combine.
  function instructorFieldHasName(field, name) {
    if (!field || !name) return false;
    const target = nameTokens(name);
    if (!target.length) return false;
    return String(field).split(/[,;:\n\r+/]/).some(chunk => {
      const have = new Set(nameTokens(chunk));
      return target.every(t => have.has(t));
    });
  }
  // Best-effort "first named person" in a messy instructor field — used to
  // pick Faculty B for a swap. Takes the text before the first separator
  // and drops a leading "Label:" ("Eq: Alanna Zantingh" -> "Alanna Zantingh").
  function extractLeadInstructorName(field) {
    const first = String(field || '').split(/[,;(\n\r+]/)[0] || '';
    return first.replace(/^[^:]*:/, '').replace(/[()]/g, '').trim();
  }
  window.Timetable.extractLeadInstructorName = extractLeadInstructorName;
  // Requesters may only start a request (topic/swap/type-change) from a
  // session they're actually listed as instructor on — not any session in
  // the timetable. Returns the role profile if both the role check and this
  // session's instructor match their signed-in name, else null. This is
  // client-side gating only (same caveat as requesterRole) — it hides the
  // entry points but isn't enforced by Firestore rules.
  function requesterRoleForSession(session) {
    const r = requesterRole();
    if (!r || !session) return null;
    // Non-lab sessions usually keep the instructor ONLY in finalizedInstructors
    // (the popup shows that field for them), so it has to be checked too.
    return (instructorFieldHasName(session.primaryInstructor, r.name)
      || instructorFieldHasName(session.secondaryInstructor, r.name)
      || instructorFieldHasName(session.finalizedInstructors, r.name)) ? r : null;
  }

  function openDetail(session) {
    const modal = document.getElementById('modal');
    const reqRole = requesterRoleForSession(session);
    const isLab = String(session.type||'').toUpperCase() === 'LAB';
    const showSpyHillLink = isLab && !['202','302'].includes(String(session.course));
    const sw = session.date ? calcSemesterWeek(session.date) : null;
    const semWeekLabel = sw ? `${sw.semester==='winter'?'Winter':'Fall'} Week ${sw.week}` : '';
    const instructorRows = isLab
      ? `<div class="detail-row"><span class="detail-label">👤 Primary Instructor</span><span class="detail-value">${escapeHtml(session.primaryInstructor||'TBD')}</span></div>
         <div class="detail-row"><span class="detail-label">👥 Secondary Instructor</span><span class="detail-value">${escapeHtml(session.secondaryInstructor||'—')}</span></div>`
      : `<div class="detail-row"><span class="detail-label">👤 Instructor</span><span class="detail-value">${escapeHtml(session.finalizedInstructors||'TBD')}</span></div>`;

    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header">
          <div class="modal-title">${escapeHtml(session.course||'')} ${escapeHtml(session.type||'')}</div>
          <div class="modal-subtitle">${escapeHtml(session.day||'')}, ${fmtDetailDate(session.date)} · ${escapeHtml(semWeekLabel)}</div>
        </div>
        <div class="modal-body">
          <div class="detail-row"><span class="detail-label">📘 Course</span><span class="detail-value">${escapeHtml(session.course||'')} – ${escapeHtml(session.courseName||'')}</span></div>
          <div class="detail-row"><span class="detail-label">🏷️ Type</span><span class="detail-value">${escapeHtml(session.type||'')}</span></div>
          <div class="detail-row"><span class="detail-label">🎓 Year</span><span class="detail-value">Year ${escapeHtml(String(session.year||''))}</span></div>
          <div class="detail-row"><span class="detail-label">🕐 Time</span><span class="detail-value">${escapeHtml(session.startTime||'')} – ${escapeHtml(session.endTime||'')}</span></div>
          <div class="detail-row"><span class="detail-label">📍 Room</span><span class="detail-value">${escapeHtml(getRoom(session))}${showSpyHillLink ? ` &nbsp;·&nbsp; <a class="detail-lab-link" href="${SPY_HILL_URL}" target="_blank" rel="noopener">View Spy Hill Lab Schedule ↗</a>` : ''}</span></div>
          <div class="detail-row"><span class="detail-label">📝 Topic</span><span class="detail-value">${escapeHtml(session.topic||'—')}</span></div>
          ${session.group ? `<div class="detail-row"><span class="detail-label">🧩 Group</span><span class="detail-value">${escapeHtml(session.group)}</span></div>` : ''}
          ${instructorRows}
          ${session.notes ? `<div class="detail-row"><span class="detail-label">🗒️ Notes</span><span class="detail-value">${escapeHtml(session.notes)}</span></div>` : ''}
        </div>
        <div class="modal-footer">
          <div></div>
          <div style="display:flex;gap:10px">
            <button class="btn btn-secondary" id="detail-close-btn">Close</button>
            ${isAdmin ? `<button class="btn btn-primary" id="detail-edit-btn">Edit Session</button>` : ''}
            ${reqRole ? `<button class="btn btn-primary" id="detail-request-btn">Request Change</button>` : ''}
          </div>
        </div>
      </div>`;
    modal.classList.add('open');
    document.getElementById('modal-close').onclick = closeForm;
    document.getElementById('modal-backdrop').onclick = closeForm;
    document.getElementById('detail-close-btn').onclick = closeForm;
    if (isAdmin) document.getElementById('detail-edit-btn').onclick = () => openForm(session);
    if (reqRole) document.getElementById('detail-request-btn').onclick = () => window.Timetable.openChangeRequestForm && window.Timetable.openChangeRequestForm(session);
  }

  function closeForm() {
    const modal = document.getElementById('modal');
    modal.classList.remove('open'); modal.innerHTML = '';
    stopRosterListener();
  }

  // ════════════════════════════════════════════════════════════
  // COURSE LIST — read-only reference popup (static data, courseCatalog.js)
  // ════════════════════════════════════════════════════════════
  function openCourseList() {
    const modal = document.getElementById('modal');
    const catalog = window.COURSE_CATALOG;
    if (!catalog) { showToast('Course list data not loaded', true); return; }

    const groupsHtml = catalog.groups.map(g => {
      const cls = g.curriculum === 'Legacy' ? 'catalog-group-legacy' : 'catalog-group-new';
      const rowsHtml = g.rows.map(r => `
        <tr>
          <td class="catalog-num">${escapeHtml(r.subArea)} ${escapeHtml(r.courseNum)}</td>
          <td>${escapeHtml(r.name)}</td>
          <td class="catalog-sem">${escapeHtml(r.semester)}</td>
          <td class="catalog-credits">${r.credits}</td>
        </tr>`).join('');
      return `
        <div class="catalog-table-wrap ${cls}">
          <div class="catalog-group-header">
            <span>Year ${g.year}</span>
            <span class="catalog-curriculum-tag">${escapeHtml(g.curriculum)}</span>
          </div>
          <table class="catalog-table">
            <thead><tr><th>Course</th><th>Course Name</th><th>Semester</th><th style="text-align:right">Credits</th></tr></thead>
            <tbody>
              ${rowsHtml}
              <tr class="catalog-total-row"><td colspan="3">${escapeHtml(g.totalLabel)}</td><td class="catalog-credits">${g.total}</td></tr>
            </tbody>
          </table>
        </div>`;
    }).join('');

    modal.classList.add('catalog-modal');
    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header">
          <div class="modal-title">📋 Course List</div>
        </div>
        <div class="modal-body">
          ${groupsHtml}
        </div>
        <div class="modal-footer">
          <div></div>
          <button class="btn btn-secondary" id="catalog-close-btn">Close</button>
        </div>
      </div>`;
    modal.classList.add('open');
    const close = () => { modal.classList.remove('catalog-modal'); closeForm(); };
    document.getElementById('modal-close').onclick = close;
    document.getElementById('modal-backdrop').onclick = close;
    document.getElementById('catalog-close-btn').onclick = close;
  }
  document.getElementById('course-list-btn').addEventListener('click', openCourseList);

  // ════════════════════════════════════════════════════════════
  // LAB ROTATION MATRIX POPUP — reconstructs the "Second Year Lab / 505 Lab"
  // style table from all sessions sharing one labGroupId(+column).
  // ════════════════════════════════════════════════════════════
  function buildMatrixTable(rowsIn, { withTimeColumns }) {
    if (!rowsIn.length) return '';
    const hasSortOrder = rowsIn.every(s => s.sortOrder != null && s.sortOrder !== '');
    const rows = hasSortOrder ? [...rowsIn].sort((a,b) => Number(a.sortOrder) - Number(b.sortOrder)) : rowsIn;
    const stationMap = new Map();
    rows.forEach(s => {
      const key = `${s.topic}||${s.primaryInstructor||''}||${s.secondaryInstructor||''}`;
      if (!stationMap.has(key)) {
        stationMap.set(key, {
          topic: s.topic, room: getRoom(s), firstRow: s,
          instructorLabel: [s.primaryInstructor, s.secondaryInstructor ? `(${s.secondaryInstructor})` : ''].filter(Boolean).join(' '),
          cellsBySlot: new Map(),
        });
      }
      const st = stationMap.get(key);
      const slotKey = `${s.startTime}|${s.endTime}`;
      if (!st.cellsBySlot.has(slotKey)) st.cellsBySlot.set(slotKey, []);
      st.cellsBySlot.get(slotKey).push(s);
    });
    const stations = [...stationMap.values()];
    // Computed per-row/per-cell below (not once for the whole table) since a
    // requester only owns SOME stations in a multi-instructor rotation, not
    // necessarily all of them.
    const rowClass = s => isAdmin ? 'lab-matrix-editable' : (requesterRoleForSession(s) ? 'lab-matrix-requestable' : '');

    if (!withTimeColumns) {
      // SRL section — no time columns, students can take it anytime that day
      const bodyRows = stations.map(st => `<tr class="${rowClass(st.firstRow)}" data-edit-id="${st.firstRow.id}">
        <td class="lab-matrix-station">${escapeHtml(st.topic||'')}<div class="lab-matrix-instructor">${escapeHtml(st.instructorLabel||'')}</div></td>
        <td class="lab-matrix-room">${escapeHtml(st.room||'')}</td>
      </tr>`).join('');
      return `<table class="lab-matrix-table">
        <thead><tr><th>SRL</th><th>Room</th></tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>`;
    }

    // Preserve slot order as first-encountered in the row data (matches source order)
    const slotOrderMap = new Map();
    rows.forEach(s => { const k = `${s.startTime}|${s.endTime}`; if (!slotOrderMap.has(k)) slotOrderMap.set(k, { start: s.startTime, end: s.endTime }); });
    const slots = [...slotOrderMap.values()].sort((a,b) => (a.start||'').localeCompare(b.start||''));

    const headerCells = slots.map(sl => `<th>${escapeHtml(sl.start)}-${escapeHtml(sl.end)}</th>`).join('');
    const bodyRows = stations.map(st => {
      const cells = slots.map(sl => {
        const key = `${sl.start}|${sl.end}`;
        const matches = st.cellsBySlot.get(key) || [];
        if (!matches.length) return `<td class="lab-matrix-empty"></td>`;
        return `<td>${matches.map(m => `<span class="${rowClass(m)}" data-edit-id="${m.id}">${renderGroupBadge(m.group)}</span>`).join(' ')}</td>`;
      }).join('');
      return `<tr>
        <td class="lab-matrix-station">${escapeHtml(st.topic||'')}<div class="lab-matrix-instructor">${escapeHtml(st.instructorLabel||'')}</div></td>
        <td class="lab-matrix-room">${escapeHtml(st.room||'')}</td>
        ${cells}
      </tr>`;
    }).join('');
    return `<table class="lab-matrix-table">
      <thead><tr><th>Station / Instructor</th><th>Room</th>${headerCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>`;
  }

  function openLabMatrixDetail(ids) {
    const idSet = new Set(ids);
    const rows = allSessions.filter(s => idSet.has(s.id));
    if (!rows.length) return;
    const modal = document.getElementById('modal');

    // Split into three sections, in source order:
    // 1) whole-class sessions (group === "All") — the morning lab intro / anatomy content
    // 2) color-grouped rotation stations
    // 3) SRL — no time columns, students can complete anytime that day
    // Year 2 labs structure SRL as a normal timed, grouped rotation station
    // (same as LAB rows) in the source spreadsheet — only Year 1 uses the
    // separate "anytime, no time columns" SRL table.
    const isYear2Lab = YEAR2_LAB_COURSES.includes(String(rows[0]?.course));
    const wholeClassRows = rows.filter(s => (isYear2Lab || s.type !== 'SRL') && String(s.group||'').trim().toLowerCase() === 'all');
    const rotationRows   = rows.filter(s => (isYear2Lab || s.type !== 'SRL') && String(s.group||'').trim().toLowerCase() !== 'all');
    const srlRows        = isYear2Lab ? [] : rows.filter(s => s.type === 'SRL');

    const sample = rows[0];
    const courses = [...new Set(rows.map(s => `${s.course} - ${s.courseName||''}`))];
    const sw = sample.date ? calcSemesterWeek(sample.date) : null;
    const semWeekLabel = sw ? `${sw.semester==='winter'?'Winter':'Fall'} Week ${sw.week}` : '';
    const rosterYear = ROSTER_COURSE_YEAR[String(sample.course)];

    const sections = [
      buildMatrixTable(wholeClassRows, { withTimeColumns: true }),
      buildMatrixTable(rotationRows, { withTimeColumns: true }),
      buildMatrixTable(srlRows, { withTimeColumns: false }),
    ].filter(Boolean).map(t => `<div class="lab-matrix-wrap">${t}</div>`).join('');

    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box" style="width:min(1100px,96vw)">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header">
          <div class="modal-title">🧪 ${escapeHtml(courses.join(' / '))}</div>
          <div class="modal-subtitle">${escapeHtml(sample.day||'')}, ${fmtDetailDate(sample.date)} · ${escapeHtml(semWeekLabel)}${isAdmin ? ' · <span style="color:var(--accent);font-weight:600">Admin: click any cell or row to edit it</span>' : (requesterRole() ? ' · <span style="color:var(--accent);font-weight:600">Click any of your own stations to request a change</span>' : '')}</div>
        </div>
        <div class="modal-body">
          ${sections}
        </div>
        <div class="modal-footer">
          <div>${rosterYear ? `<button class="btn btn-secondary" id="view-roster-btn">🧑‍🤝‍🧑 View Group Roster ↗</button>` : ''}</div>
          <div style="display:flex;gap:10px">
            <button class="btn btn-secondary" id="detail-close-btn">Close</button>
          </div>
        </div>
      </div>`;
    modal.classList.add('open');
    if (rosterYear) document.getElementById('view-roster-btn').onclick = () => openGroupRoster(rosterYear);
    document.getElementById('modal-close').onclick = closeForm;
    document.getElementById('modal-backdrop').onclick = closeForm;
    document.getElementById('detail-close-btn').onclick = closeForm;
    if (isAdmin) {
      modal.querySelectorAll('.lab-matrix-editable').forEach(el => {
        el.addEventListener('click', e => {
          e.stopPropagation();
          const target = allSessions.find(s => s.id === el.dataset.editId);
          if (target) openForm(target);
        });
      });
    } else if (requesterRole()) {
      modal.querySelectorAll('.lab-matrix-requestable').forEach(el => {
        el.addEventListener('click', e => {
          e.stopPropagation();
          const target = allSessions.find(s => s.id === el.dataset.editId);
          if (target && window.Timetable.openChangeRequestForm) window.Timetable.openChangeRequestForm(target);
        });
      });
    }
  }

  // ════════════════════════════════════════════════════════════
  // ADMIN EDIT FORM (admin only — opened from the detail popup)
  // ════════════════════════════════════════════════════════════
  function buildCourseOptionsHtml(year, selectedCode) {
    if (!year) return `<option value="">Select Year first…</option>`;
    const list = CourseData.getCoursesForYear(year);
    return `<option value="">Select course…</option>` +
      list.map(c => `<option value="${c.code}" ${c.code===selectedCode?'selected':''}>${c.code} – ${c.name}</option>`).join('');
  }

  function openForm(session, presetDate) {
    const isNew = !session;
    const s = session || { date: presetDate || dateKey(calDate) };
    const modal = document.getElementById('modal');
    const sessionYear = s.year || '';
    const sw = s.date ? calcSemesterWeek(s.date) : null;

    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header">
          <div class="modal-title">${isNew ? 'Add Session' : 'Edit Session'}</div>
          <div class="modal-subtitle" id="form-subtitle">${s.date ? `${calcDayName(s.date)}, ${s.date} · ${sw?(sw.semester==='winter'?'Winter':'Fall'):''} Week ${sw?sw.week:''}` : ''}</div>
        </div>
        <div class="modal-body">
          <form id="session-form">
            <div class="form-grid">
              <div class="form-field"><label class="form-label">Date</label><input type="date" class="form-input" id="f-date" value="${s.date||''}" /></div>
              <div class="form-field"><label class="form-label">Year</label>
                <select class="form-select" id="f-year">
                  <option value="1" ${sessionYear==='1'?'selected':''}>Year 1</option>
                  <option value="2" ${sessionYear==='2'?'selected':''}>Year 2</option>
                  <option value="3" ${sessionYear==='3'?'selected':''}>Year 3</option>
                </select>
              </div>
              <div class="form-field"><label class="form-label">Type</label>
                <select class="form-select" id="f-type">
                  ${['LEC','LAB','SRL','Quiz/Midterm','OSCE','Exam','Holiday','Event'].map(t => `<option value="${t}" ${s.type===t?'selected':''}>${t}</option>`).join('')}
                </select>
              </div>
              <div class="form-field full"><label class="form-label">Course</label>
                <select class="form-select" id="f-course">${buildCourseOptionsHtml(sessionYear, s.course)}</select>
              </div>
              <div class="form-field"><label class="form-label">Start Time</label><input type="time" class="form-input" id="f-start" value="${s.startTime||''}" /></div>
              <div class="form-field"><label class="form-label">End Time</label><input type="time" class="form-input" id="f-end" value="${s.endTime||''}" /></div>
              <div class="form-field"><label class="form-label">Room</label><input type="text" class="form-input" id="f-room" value="${escapeHtml(s.room||'')}" placeholder="e.g. CSB Wards" /></div>
              <div class="form-field"><label class="form-label">Group</label><input type="text" class="form-input" id="f-group" value="${escapeHtml(s.group||'')}" placeholder="e.g. A, B or All" /></div>
              <div class="form-field full"><label class="form-label">Topic</label><input type="text" class="form-input" id="f-topic" value="${escapeHtml(s.topic||'')}" /></div>
              <div class="form-field"><label class="form-label">Primary Instructor</label><input type="text" class="form-input" id="f-primary" value="${escapeHtml(s.primaryInstructor||'')}" /></div>
              <div class="form-field"><label class="form-label">Secondary Instructor</label><input type="text" class="form-input" id="f-secondary" value="${escapeHtml(s.secondaryInstructor||'')}" /></div>
              <div class="form-field full"><label class="form-label">Finalized Instructor(s)</label><input type="text" class="form-input" id="f-finalized" value="${escapeHtml(s.finalizedInstructors||'')}" /></div>
              <div class="form-field full"><label class="form-label">Notes</label><textarea class="form-textarea" id="f-notes">${escapeHtml(s.notes||'')}</textarea></div>
            </div>
          </form>
          ${isNew ? '' : `<div class="history-toggle" id="history-toggle">View version history</div><div class="history-panel" id="history-panel"></div>`}
        </div>
        <div class="modal-footer">
          ${isNew ? '<div></div>' : '<button class="btn-danger-text" id="delete-btn">Delete session</button>'}
          <div style="display:flex;align-items:center;gap:12px">
            <span class="save-status" id="save-status"></span>
            <button class="btn btn-secondary" id="cancel-btn">Cancel</button>
            <button class="btn btn-primary" id="save-btn">${isNew ? 'Create Session' : 'Save Changes'}</button>
          </div>
        </div>
      </div>`;
    modal.classList.add('open');
    document.getElementById('modal-close').onclick = closeForm;
    document.getElementById('modal-backdrop').onclick = closeForm;
    document.getElementById('cancel-btn').onclick = closeForm;
    document.getElementById('save-btn').onclick = () => saveSession(isNew ? null : session);
    if (!isNew) {
      document.getElementById('delete-btn').onclick = () => deleteSession(session);
      document.getElementById('history-toggle').onclick = () => loadHistory(session.id);
    }
    document.getElementById('f-year').addEventListener('change', e => {
      document.getElementById('f-course').innerHTML = buildCourseOptionsHtml(e.target.value, null);
    });
    document.getElementById('f-date').addEventListener('change', e => {
      const d = e.target.value;
      const w = d ? calcSemesterWeek(d) : null;
      document.getElementById('form-subtitle').textContent = d ? `${calcDayName(d)}, ${d} · ${w?(w.semester==='winter'?'Winter':'Fall'):''} Week ${w?w.week:''}` : '';
    });
  }

  const FIELD_LABELS = {
    year: 'Year', startTime: 'Start Time', endTime: 'End Time', course: 'Course',
    courseName: 'Course Name', type: 'Type', topic: 'Topic', room: 'Room', group: 'Group',
    labGroupId: 'Lab Group ID', column: 'Column',
    primaryInstructor: 'Primary Instructor', secondaryInstructor: 'Secondary Instructor',
    primaryInstructorDisplay: 'Primary Instructor Display', secondaryInstructorDisplay: 'Secondary Instructor Display',
    finalizedInstructors: 'Finalized Instructors', notes: 'Notes',
  };
  function detectChanges(oldData, newData) {
    const changes = [];
    Object.keys(FIELD_LABELS).forEach(key => {
      const oldVal = oldData?.[key] ?? '', newVal = newData?.[key] ?? '';
      if (String(oldVal) !== String(newVal)) changes.push({ field: key, fieldLabel: FIELD_LABELS[key], oldValue: String(oldVal), newValue: String(newVal) });
    });
    return changes;
  }
  // One grouped change_log doc per save (not one per field) so Latest Updates
  // can summarize "N items updated" and show Year | Course | Type | Start Time.
  async function logChangeGroup(session, changes) {
    if (!changes.length) return;
    await db.collection(CHANGELOG_COL).add({
      sessionId: session.id,
      course: `${session.course} - ${session.courseName||''}`,
      sessionTopic: session.topic || '',
      sessionYear: session.year, sessionType: session.type, sessionStartTime: session.startTime,
      sessionDate: session.date, sessionWeek: session.week,
      changedFields: changes.map(c => ({ fieldLabel: c.fieldLabel, oldValue: c.oldValue, newValue: c.newValue })),
      changedAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
  }
  // change-requests.js reuses these so a requested edit produces the exact
  // same diff shape and Latest Updates entry as a direct admin edit;
  // approvals.js reuses logChangeGroup when it applies an approved request.
  Object.assign(window.Timetable, { FIELD_LABELS, detectChanges, logChangeGroup });

  async function saveSession(existing) {
    const statusEl = document.getElementById('save-status');
    const saveBtn = document.getElementById('save-btn');
    const courseCode = document.getElementById('f-course').value;
    const courseInfo = CourseData.findCourse(courseCode);
    const dateField = document.getElementById('f-date');
    const date = dateField ? dateField.value : existing?.date;
    const sw = date ? calcSemesterWeek(date) : null;

    const data = {
      ...(existing || {}),
      date, day: date ? calcDayName(date) : (existing?.day || ''),
      week: sw ? sw.week : (existing?.week || null),
      dateRange: sw ? weekRangeLabelSem(sw.semester, sw.week) : (existing?.dateRange || ''),
      academicCycle: existing?.academicCycle || '2026-2027',
      year: document.getElementById('f-year').value,
      type: document.getElementById('f-type').value,
      course: courseCode,
      courseName: courseInfo ? courseInfo.name : (existing?.courseName || ''),
      courseDept: courseInfo ? courseInfo.dept : (existing?.courseDept || ''),
      startTime: document.getElementById('f-start').value,
      endTime: document.getElementById('f-end').value,
      topic: document.getElementById('f-topic').value.trim(),
      primaryInstructor: document.getElementById('f-primary').value.trim(),
      secondaryInstructor: document.getElementById('f-secondary').value.trim(),
      finalizedInstructors: document.getElementById('f-finalized').value.trim(),
      notes: document.getElementById('f-notes').value.trim(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    };
    const roomField = document.getElementById('f-room'), groupField = document.getElementById('f-group');
    if (roomField) data.room = roomField.value.trim();
    if (groupField) data.group = groupField.value.trim();
    delete data.id;

    // Holiday and Event sessions are just calendar markers — no field is
    // required (no course, no date, no time). Every other session type
    // still needs Course, Date, and Start Time to render/filter sensibly.
    if (!['Holiday','Event'].includes(data.type) && (!data.course || !data.date || !data.startTime)) {
      statusEl.className = 'save-status error'; statusEl.textContent = 'Course, Date, and Start Time are required';
      return;
    }

    saveBtn.disabled = true;
    statusEl.className = 'save-status saving'; statusEl.textContent = 'Saving…';
    try {
      if (existing) {
        const batch = db.batch();
        batch.set(db.collection(SESSIONS_COL).doc(existing.id), data, { merge: true });
        batch.set(db.collection(SETTINGS_COL).doc('sessionsVersion'), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
        await batch.commit();
        await db.collection(HISTORY_COL).add({ sessionId: existing.id, ...data, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
        const changes = detectChanges(existing, data);
        await logChangeGroup({ id: existing.id, ...data }, changes);
      } else {
        const ref = db.collection(SESSIONS_COL).doc();
        const createData = { ...data, createdAt: firebase.firestore.FieldValue.serverTimestamp() };
        const batch = db.batch();
        batch.set(ref, createData);
        batch.set(db.collection(SETTINGS_COL).doc('sessionsVersion'), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
        await batch.commit();
        await db.collection(HISTORY_COL).add({ sessionId: ref.id, ...createData, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
        await logChangeGroup({ id: ref.id, ...data }, [{ fieldLabel: '__CREATED__', oldValue: '', newValue: '' }]);
      }
      statusEl.className = 'save-status success'; statusEl.textContent = 'Saved ✓';
      showToast(existing ? 'Session updated' : 'Session created');
      setTimeout(closeForm, 500);
    } catch (err) {
      console.error('[Save error]', err);
      statusEl.className = 'save-status error'; statusEl.textContent = 'Failed to save — try again';
      saveBtn.disabled = false;
    }
  }

  async function deleteSession(session) {
    if (!confirm('Delete this session? This cannot be undone (history will still record it existed).')) return;
    try {
      const batch = db.batch();
      batch.delete(db.collection(SESSIONS_COL).doc(session.id));
      batch.set(db.collection(SETTINGS_COL).doc('sessionsVersion'), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
      await batch.commit();
      showToast('Session deleted'); closeForm();
    }
    catch (err) { console.error('[Delete error]', err); showToast('Could not delete — try again', true); }
  }

  async function loadHistory(sessionId) {
    const panel = document.getElementById('history-panel');
    if (panel.classList.contains('open')) { panel.classList.remove('open'); return; }
    panel.innerHTML = '<div style="font-size:11px;color:var(--text-3)">Loading…</div>';
    panel.classList.add('open');
    try {
      const snap = await db.collection(HISTORY_COL).where('sessionId','==',sessionId).orderBy('savedAt','desc').limit(20).get();
      if (snap.empty) { panel.innerHTML = '<div style="font-size:11px;color:var(--text-3)">No history yet</div>'; return; }
      panel.innerHTML = snap.docs.map(doc => {
        const v = doc.data();
        const when = v.savedAt?.toDate ? v.savedAt.toDate().toLocaleString('en-CA',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '—';
        return `<div class="history-item" data-vid="${doc.id}"><span>${when} — ${escapeHtml(v.topic||'no topic')}</span><span class="history-restore">Restore</span></div>`;
      }).join('');
      panel.querySelectorAll('.history-item').forEach(item => {
        item.addEventListener('click', async () => {
          const vDoc = await db.collection(HISTORY_COL).doc(item.dataset.vid).get();
          const v = vDoc.data(); if (!v) return;
          if (!confirm('Restore this version? This will overwrite the current session data.')) return;
          const { sessionId: sid, savedAt, ...patch } = v;
          const batch = db.batch();
          batch.set(db.collection(SESSIONS_COL).doc(sid), patch, { merge: true });
          batch.set(db.collection(SETTINGS_COL).doc('sessionsVersion'), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
          await batch.commit();
          showToast('Version restored'); closeForm();
        });
      });
    } catch (err) { console.error('[History error]', err); panel.innerHTML = '<div style="font-size:11px;color:var(--danger)">Could not load history</div>'; }
  }

  // ════════════════════════════════════════════════════════════
  // ADMIN MODE (bottom bar text button)
  // ════════════════════════════════════════════════════════════
  // Real Firebase Authentication (email/password), enforced server-side by
  // the Firestore rule (allow write: if request.auth != null && request
  // .auth.token.email == 'dvmprogram@ucalgary.ca') — replaces the old
  // client-side-only password compare, which was never a real access
  // control (anyone could read it straight out of this public file).
  // The single-prompt UX is kept for familiarity: one admin account, so
  // only the password is asked for and paired with the fixed email below.
  const ADMIN_EMAIL = environment.adminEmail;
  let isAdmin = false;

  firebase.auth().onAuthStateChanged(user => {
    // Now that other roles (CC, Instructor, ADFAD, DVM Program Office, ADC —
    // see auth-roles.js) also sign in through this same firebase.auth()
    // instance, isAdmin must check *which* account signed in, not just
    // whether any account did — otherwise a self-signed-up CC/Instructor
    // account would incorrectly get full admin edit/delete/import powers.
    isAdmin = !!user && user.email === ADMIN_EMAIL;
    updateAdminUI();
  });

  function updateAdminUI() {
    const btn = document.getElementById('admin-toggle');
    btn.textContent = isAdmin ? 'Exit Admin Mode' : 'Administrator Login';
    btn.classList.toggle('is-admin', isAdmin);
    document.getElementById('add-session-btn').classList.toggle('hidden', !isAdmin);
    renderStatusBanner();
    renderAll();
  }
  document.getElementById('admin-toggle').addEventListener('click', () => {
    if (isAdmin) {
      firebase.auth().signOut().then(() => showToast('Admin mode off'));
      return;
    }
    const entered = prompt('Enter admin password:');
    if (entered === null) return;
    firebase.auth().signInWithEmailAndPassword(ADMIN_EMAIL, entered)
      .then(() => showToast('Admin mode on'))
      .catch(err => {
        console.error('[Admin sign-in error]', err);
        const msg = err.code === 'auth/wrong-password' || err.code === 'auth/invalid-credential' || err.code === 'auth/invalid-login-credentials'
          ? 'Incorrect password'
          : err.code === 'auth/unauthorized-domain'
          ? 'This domain isn\'t authorized for sign-in yet — check console'
          : err.code === 'auth/user-not-found'
          ? 'Admin account not set up yet — check console'
          : `Sign-in failed (${err.code || 'unknown error'}) — check console`;
        showToast(msg, true);
      });
  });

  function renderStatusBanner() {
    const existing = document.getElementById('admin-banner'); if (existing) existing.remove();
    if (!isAdmin) return;
    const banner = document.createElement('div');
    banner.id = 'admin-banner';
    banner.style.cssText = `display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:9px 16px;border-radius:8px;margin-bottom:12px;font-size:12.5px;border:1px solid #BFDBFE;background:#EFF6FF;color:#1E40AF;`;
    banner.innerHTML = `<span>⚙ <strong>Admin mode active</strong> — click any session to view and edit it.</span>
      <span style="display:flex;flex-wrap:wrap;gap:8px">
        <button id="year2-diagnostic-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">📊 Export Lab Diagnostic (Year 2 + 505)</button>
        <button id="fix-lab-years-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">🔍 Fix Lab Year Duplicates</button>
        <button id="clear-secondary-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">🧹 Clear Leaked Secondary Instructor (315/317/319)</button>
        <button id="delete-505-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">🔨 Delete 505 Rows (for rebuild)</button>
        <button id="delete-200-aug2728-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">🔨 Delete 200 Aug 27/28 (for rebuild)</button>
        <button id="import-csv-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">⬆ Import CSV</button>
        <button id="pending-accounts-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">👤 Pending Accounts</button>
        <button id="authorized-users-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">📋 Authorized Users</button>
        <button id="access-requests-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">🙋 Access Requests</button>
        <button id="task-checklist-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">✅ Task Checklist</button>
        <button id="audit-log-btn" style="padding:4px 12px;font-size:11.5px;font-weight:600;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;white-space:nowrap">📜 Audit Log</button>
      </span>`;
    const col = document.querySelector('.cal-column');
    col.insertBefore(banner, col.firstChild);
    document.getElementById('import-csv-btn').addEventListener('click', openImportModal);
    document.getElementById('year2-diagnostic-btn').addEventListener('click', exportYear2LabDiagnostic);
    document.getElementById('fix-lab-years-btn').addEventListener('click', diagnoseAndFixLabYears);
    document.getElementById('clear-secondary-btn').addEventListener('click', clearYear2SickAnimalsSecondaryInstructor);
    document.getElementById('delete-505-btn').addEventListener('click', delete505RowsForRebuild);
    document.getElementById('delete-200-aug2728-btn').addEventListener('click', delete200Aug2728ForRebuild);
    document.getElementById('pending-accounts-btn').addEventListener('click', () => window.Timetable.openPendingAccounts?.());
    document.getElementById('authorized-users-btn').addEventListener('click', () => window.Timetable.openAuthorizedUsersImport?.());
    document.getElementById('access-requests-btn').addEventListener('click', () => window.Timetable.openAccessRequests?.());
    document.getElementById('task-checklist-btn').addEventListener('click', () => window.Timetable.openTaskChecklist?.());
    document.getElementById('audit-log-btn').addEventListener('click', () => window.Timetable.openAdminAuditLog?.());
  }

  // One-time cleanup: the *correct* SRL data is the original 1-hour entries
  // from Phase 1. A later lab import added duplicate SRL rows using a wide
  // display-only time range (e.g. 09:15-16:15) meant only as a visual "any
  // time this day" indicator — those wide rows should never have been
  // written as literal session times. This removes exactly those 44
  // wide-range duplicates, identified by (course, date, start time),
  // leaving the correct 1-hour originals untouched.
  const WIDE_SRL_DUPLICATE_KEYS = [["206","2026-09-04","09:15"],["206","2026-09-04","09:15"],["206","2026-09-11","09:15"],["206","2026-09-11","09:15"],["206","2026-09-18","09:15"],["206","2026-09-18","09:15"],["206","2026-09-25","09:15"],["206","2026-09-25","09:15"],["206","2026-10-02","09:15"],["206","2026-10-02","09:15"],["206","2026-10-09","09:15"],["206","2026-10-09","09:15"],["206","2026-10-16","09:15"],["206","2026-10-23","09:15"],["206","2026-10-23","09:15"],["206","2026-10-30","09:15"],["206","2026-10-30","09:15"],["206","2026-11-06","09:15"],["206","2026-11-20","09:00"],["206","2026-11-20","09:00"],["206","2026-11-27","09:00"],["206","2026-11-27","09:00"],["217","2027-01-08","09:15"],["217","2027-01-08","09:15"],["217","2027-01-22","09:15"],["217","2027-01-22","09:15"],["217","2027-01-29","09:15"],["217","2027-02-05","09:15"],["217","2027-02-05","09:15"],["217","2027-02-26","09:15"],["217","2027-02-26","09:15"],["217","2027-03-05","09:15"],["217","2027-03-05","09:15"],["217","2027-03-12","09:15"],["217","2027-03-12","09:15"],["217","2027-03-19","09:15"],["217","2027-03-19","09:15"],["217","2027-04-02","08:30"],["217","2027-04-02","08:30"],["217","2027-04-09","08:30"],["217","2027-04-09","08:30"],["308","2026-08-31","13:30"],["308","2026-09-21","08:30"],["308","2026-09-21","10:05"]];
  async function cleanupWideSrlDuplicates() {
    const keySet = new Set(WIDE_SRL_DUPLICATE_KEYS.map(k => k.join('|')));
    const matches = allSessions.filter(s => s.type === 'SRL' && keySet.has(`${s.course}|${s.date}|${s.startTime}`));
    if (!matches.length) { showToast('No matching wide-range duplicate rows found — nothing to clean up'); return; }
    if (!confirm(`Found ${matches.length} wide-range display-only SRL duplicates. Delete them? (The correct 1-hour original entries will remain untouched.)`)) return;
    const BATCH_SIZE = 200; let done = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); done += chunk.length; } catch (err) { console.error('[Wide SRL cleanup error]', err); }
    }
    showToast(`Removed ${done} wide-range duplicate SRL rows`);
  }

  // One-time fix: some earlier CSV year-corrections apparently failed to
  // match an existing row and created a new one instead of updating it,
  // leaving both the old (wrong-Year) and new (correct-Year) copy of the
  // same real session in the database. This scans live data for exactly
  // that pattern — 2+ sessions sharing (course, type, date, start time) —
  // keeps the one with the correct target Year, and removes the rest. It
  // also catches the simpler case (single row, never got updated at all).
  const LAB_TARGET_YEAR = { '505': '3', '304': '2', '306': '2', '308': '2', '315': '2', '317': '2', '319': '2' };
  async function diagnoseAndFixLabYears() {
    const relevant = allSessions.filter(s => LAB_TARGET_YEAR[String(s.course)] && s.type === 'LAB');
    const groups = new Map();
    relevant.forEach(s => {
      const key = `${s.course}|${s.type}|${s.date}|${s.startTime}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    });

    const toDelete = [], toUpdate = [];
    let duplicateGroups = 0;
    groups.forEach(rows => {
      const targetYear = LAB_TARGET_YEAR[String(rows[0].course)];
      if (rows.length > 1) {
        duplicateGroups++;
        const correct = rows.find(r => String(r.year) === targetYear);
        const keep = correct || rows[0];
        rows.forEach(r => { if (r.id !== keep.id) toDelete.push(r); });
        if (!correct || String(keep.year) !== targetYear) toUpdate.push(keep);
      } else if (String(rows[0].year) !== targetYear) {
        toUpdate.push(rows[0]);
      }
    });

    if (!toDelete.length && !toUpdate.length) { showToast('No lab-year issues found — everything looks correct'); return; }
    const summary = `Found ${duplicateGroups} duplicated session(s) (${toDelete.length} extra rows to remove) and ${toUpdate.length} row(s) with the wrong Year to correct. Proceed?`;
    if (!confirm(summary)) return;

    const BATCH_SIZE = 150; let deleted = 0, updated = 0;
    for (let i = 0; i < toDelete.length; i += BATCH_SIZE) {
      const chunk = toDelete.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[Lab year dedupe error]', err); }
    }
    for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
      const chunk = toUpdate.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.set(db.collection(SESSIONS_COL).doc(s.id), { year: LAB_TARGET_YEAR[String(s.course)], updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }));
      try { await batch.commit(); updated += chunk.length; } catch (err) { console.error('[Lab year fix error]', err); }
    }
    if (deleted + updated > 0) {
      try { await db.collection(SETTINGS_COL).doc('sessionsVersion').set({ updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }); }
      catch (err) { console.error('[Sessions version bump error]', err); }
    }
    showToast(`Removed ${deleted} duplicate rows, corrected ${updated} Year values`);
  }

  // One-time reset: 211 and 311 (practicum block weeks) were imported as
  // hour-by-hour placeholder blocks ("TBD" repeated all day, every day).
  // This deletes every 211/311 session entirely and replaces them with one
  // clean full-day (8:30-16:30) entry per weekday for their actual block week.
  async function resetPracticumCourses() {
    const existing = allSessions.filter(s => ['211','311'].includes(String(s.course)));
    const newRows = [
      ...['2027-02-08','2027-02-09','2027-02-10','2027-02-11','2027-02-12'].map(date => ({
        course: '211', courseName: 'Practical Work Experience I', courseDept: 'VTMD', year: '1', type: 'LEC',
        date, day: calcDayName(date), startTime: '08:30', endTime: '16:30',
        topic: 'Practical Work Experience I', primaryInstructor: 'TBD', finalizedInstructors: 'TBD',
        week: calcSemesterWeek(date).week, dateRange: weekRangeLabelSem('winter', calcSemesterWeek(date).week),
        academicCycle: '2026-2027',
      })),
      ...['2027-02-22','2027-02-23','2027-02-24','2027-02-25','2027-02-26'].map(date => ({
        course: '311', courseName: 'Practical Work Experience II', courseDept: 'VTMD', year: '2', type: 'LEC',
        date, day: calcDayName(date), startTime: '08:30', endTime: '16:30',
        topic: 'Practical Work Experience II', primaryInstructor: 'TBD', finalizedInstructors: 'TBD',
        week: calcSemesterWeek(date).week, dateRange: weekRangeLabelSem('winter', calcSemesterWeek(date).week),
        academicCycle: '2026-2027',
      })),
    ];
    if (!confirm(`This will delete all ${existing.length} existing 211/311 sessions and replace them with 10 clean full-day entries (5 for 211, Feb 8-12; 5 for 311, Feb 22-26). Proceed?`)) return;

    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < existing.length; i += BATCH_SIZE) {
      const chunk = existing.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[Practicum reset delete error]', err); }
    }
    const batch = db.batch();
    newRows.forEach(row => {
      const ref = db.collection(SESSIONS_COL).doc();
      const data = { ...row, createdAt: firebase.firestore.FieldValue.serverTimestamp(), updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
      batch.set(ref, data);
      batch.set(db.collection(HISTORY_COL).doc(), { sessionId: ref.id, ...data, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    try { await batch.commit(); showToast(`Removed ${deleted} old rows, created ${newRows.length} clean entries`); }
    catch (err) { console.error('[Practicum reset create error]', err); showToast('Failed to create replacement rows — check console', true); }
  }

  // One-time fix: a single 200-course row on Aug 28 has a malformed start
  // time (literally the text "Afternoon" with no end time), left over from
  // the source data. Matched by topic text since the broken time value
  // itself can't serve as a reliable match key once corrected.
  async function fixMalformedAug28Row() {
    const row = allSessions.find(s => String(s.course)==='200' && s.date==='2026-08-28' && s.topic==='Prep for White Coat Ceremony');
    if (!row) { showToast('Malformed Aug 28 row not found — may already be fixed'); return; }
    if (row.startTime === '13:15' && row.endTime === '16:30') { showToast('Already correct — nothing to fix'); return; }
    if (!confirm(`Found the malformed row (startTime="${row.startTime}"). Set it to 13:15–16:30?`)) return;
    try {
      await db.collection(SESSIONS_COL).doc(row.id).set({ startTime: '13:15', endTime: '16:30', updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
      showToast('Fixed Aug 28 session time');
    } catch (err) { console.error('[Aug28 fix error]', err); showToast('Failed to fix — check console', true); }
  }

  // General-purpose exact-duplicate finder — broader than the earlier
  // Year-specific tool. Some CSV imports over the past several rounds
  // occasionally failed to match an existing row and created a new one
  // instead, leaving true duplicates scattered across various courses
  // (not just the ones already checked). Groups by (course, type, date,
  // start time, topic, primary instructor) — including topic/instructor
  // avoids false positives on legitimate same-time multi-station rotations
  // — and keeps only the earliest-created copy of each exact duplicate.
  async function findAndFixExactDuplicates() {
    const groups = new Map();
    allSessions.forEach(s => {
      const key = [s.course, s.type, s.date, s.startTime, s.topic, s.primaryInstructor||''].join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    });
    const toDelete = [];
    let dupGroups = 0;
    groups.forEach(rows => {
      if (rows.length < 2) return;
      dupGroups++;
      const sorted = [...rows].sort((a,b) => {
        const at = a.createdAt?.toMillis ? a.createdAt.toMillis() : Infinity;
        const bt = b.createdAt?.toMillis ? b.createdAt.toMillis() : Infinity;
        return at - bt;
      });
      sorted.slice(1).forEach(r => toDelete.push(r));
    });

    if (!toDelete.length) { showToast('No exact duplicate sessions found'); return; }
    if (!confirm(`Found ${dupGroups} duplicated session(s) — ${toDelete.length} extra row(s) will be removed, keeping the earliest copy of each. Proceed?`)) return;

    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < toDelete.length; i += BATCH_SIZE) {
      const chunk = toDelete.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[Exact dedupe error]', err); }
    }
    showToast(`Removed ${deleted} exact duplicate rows`);
  }

  // One-time consolidation: 200 (Aug 24-26) was imported as fragmented
  // hourly-block placeholder rows (a leftover of the original master-list
  // format). Replaces them with clean, correctly-spanning entries.
  async function fixAug24to26Course200() {
    const targets = allSessions.filter(s => String(s.course)==='200' && ['2026-08-24','2026-08-25','2026-08-26'].includes(s.date));
    if (!targets.length) { showToast('No matching Aug 24-26 rows found — may already be fixed'); return; }

    const camp = 'Nanci Bond, Crystal Makwana, Tracie Unrau, Alexandre Ellis';
    const newRows = [
      { date: '2026-08-24', startTime: '08:30', endTime: '16:30', type: 'LAB', topic: 'Sundre Orientation Camp (Full Day)', primaryInstructor: camp, finalizedInstructors: camp },
      { date: '2026-08-25', startTime: '08:30', endTime: '16:30', type: 'LAB', topic: 'Sundre Orientation Camp (Full Day)', primaryInstructor: camp, finalizedInstructors: camp },
      { date: '2026-08-26', startTime: '08:30', endTime: '11:30', type: 'LEC', topic: 'Welcome to your Academic Journey (Multiple Sessions, Full Day)', primaryInstructor: 'John Remnant', finalizedInstructors: 'John Remnant' },
      { date: '2026-08-26', startTime: '13:30', endTime: '14:30', type: 'LEC', topic: 'Welcome to your Academic Journey (Multiple Sessions, Full Day)', primaryInstructor: 'Tessa Baker', finalizedInstructors: 'Tessa Baker' },
      { date: '2026-08-26', startTime: '14:30', endTime: '16:30', type: 'LEC', topic: 'Welcome to your Academic Journey (Multiple Sessions, Full Day)', primaryInstructor: '', finalizedInstructors: '' },
    ].map(r => ({
      ...r, course: '200', courseName: 'Introduction to Veterinary Medicine', courseDept: 'VTMD', year: '1',
      day: calcDayName(r.date), week: calcSemesterWeek(r.date).week,
      dateRange: weekRangeLabelSem('fall', calcSemesterWeek(r.date).week), academicCycle: '2026-2027',
    }));

    if (!confirm(`This will delete ${targets.length} existing Aug 24-26 (course 200) rows and replace them with ${newRows.length} clean consolidated entries. Proceed?`)) return;

    const batch1 = db.batch();
    targets.forEach(s => batch1.delete(db.collection(SESSIONS_COL).doc(s.id)));
    try { await batch1.commit(); } catch (err) { console.error('[Aug24-26 delete error]', err); showToast('Failed during delete — check console', true); return; }

    const batch2 = db.batch();
    newRows.forEach(row => {
      const ref = db.collection(SESSIONS_COL).doc();
      const data = { ...row, createdAt: firebase.firestore.FieldValue.serverTimestamp(), updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
      batch2.set(ref, data);
      batch2.set(db.collection(HISTORY_COL).doc(), { sessionId: ref.id, ...data, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    try { await batch2.commit(); showToast(`Replaced ${targets.length} rows with ${newRows.length} clean entries`); }
    catch (err) { console.error('[Aug24-26 create error]', err); showToast('Failed during create — check console', true); }
  }

  // One-time cleanup: course 200 wasn't on the Phase-1 lab-exclusion list
  // (unlike 206, 217, etc.), so its original generic placeholder rows for
  // Aug 27-28 ("Biosecurity SRL & Surgical Instrument Handling", "Classroom
  // session & Lab Sessions", "OFF - Prep for White Coat Ceremony") never
  // got removed once the real, detailed lab schedule was imported for those
  // same two dates — the two data sets sit side by side instead of the old
  // one being replaced. Removes exactly the stale rows, identified by their
  // distinctive leftover topic text, leaving the correct lab data untouched.
  const STALE_200_TOPICS = ['Biosecurity SRL & Surgical Instrument Handling', 'Classroom session & Lab Sessions', 'OFF - Prep for White Coat Ceremony'];
  // Diagnostic: exports every live Year 2 lab session (304/306/308/315/317/319)
  // as a CSV, sorted by course/date/startTime, with every relevant field —
  // used to compare the actual database state against the source schedule
  // when something looks wrong on the calendar.
  function exportYear2LabDiagnostic() {
    const courses = ['304','306','308','315','317','319','505'];
    const rows = allSessions.filter(s => courses.includes(String(s.course))).sort((a,b) =>
      String(a.course).localeCompare(String(b.course)) || (a.date||'').localeCompare(b.date||'') || (a.startTime||'').localeCompare(b.startTime||''));
    const headers = ['docId','course','type','date','day','startTime','endTime','topic','group','primaryInstructor','secondaryInstructor','finalizedInstructors','labGroupId','column','room','year'];
    const csvRows = rows.map(s => headers.map(h => h==='docId' ? s.id : (s[h]||'')));
    const csv = [headers, ...csvRows].map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    downloadBlob(csv, `lab_diagnostic_${dateKey(new Date())}.csv`, 'text/csv');
    showToast(`Exported ${rows.length} lab session rows`);
  }

  // One-time: deletes only the LAB-type rows for the 6 Year 2 lab courses.
  // Diagnostic confirmed roughly half of each rotation's LAB rows never made
  // it into the database in the original import, and a few dates ended up
  // with duplicate/stale-time copies from the Aug 17 correction pass. SRL
  // and LEC rows are untouched — those are already confirmed correct. After
  // running this, use the existing Import CSV button with
  // year2_lab_rebuild.csv to insert the complete, verified 179-row set.
  // One-time: deletes ALL 308 LAB and SRL rows so the corrected structure
  // (SRL now a normal timed/grouped row, matching the source spreadsheet)
  // can be cleanly imported via course308_rebuild.csv.
  // Scoped by EXACT topic match (not course+type) — this is the fix for the
  // earlier mistake, where a blanket course+type filter wrongly caught
  // unrelated standalone SRL sessions that happen to share the same type.
  // Only rows whose topic genuinely belongs to the Fundamentals lab rotation
  // are touched; regular standalone SRL sessions are structurally impossible
  // to match here regardless of their type or course.
  const COURSE308_LAB_TOPICS = ["Anesthesia Dry Lab", "Anesthesia Induction, Intubation & Maintenance", "Bovine PE Review", "Clin Path Cytology", "Clin Path RBC", "Clin Path SRL", "Clin Pharm Prxn dosage and dispensing", "Clinical Case SRL", "Diagnostic Imaging", "Equine PE - Sampling & Inj", "Herd Health Diagnostics", "SA Blood Sampling", "Sx: Gown and Glove", "Sys Path"];
  // One-time: deletes ONLY the exact (course, date, topic) rows confirmed
  // present in the source spreadsheet for 304/306/315/317/319 — never a
  // blanket "all LAB/SRL for this course" match, specifically to avoid
  // catching any standalone SRL sessions that exist outside the lab
  // rotation schedule (the near-miss that happened with 308).
  const YEAR2_REMAINING_DELETE_KEYS = [["304", "2026-08-25", "Asepsis and Suture Patterns"], ["304", "2026-08-25", "Asepsis and Knots"], ["304", "2026-09-03", "Asepsis and Suture Patterns"], ["304", "2026-09-03", "Asepsis and Knots"], ["304", "2026-09-17", "Adaptive change, Homeostasis, Cellular accumulations, Inflammation Jeopardy (anatomic path)"], ["304", "2026-09-24", "IV catheter placement"], ["304", "2026-09-24", "Fluid administration"], ["304", "2026-10-08", "Neoplasia: Cytology, histology (path)"], ["306", "2026-10-15", "Principles of parasite dx"], ["306", "2026-10-15", "Parasite pharmacology case"], ["306", "2026-10-22", "Antiparasite diagnostics"], ["306", "2026-10-22", "Virology cases or SRL"], ["306", "2026-10-29", "Principles of viral dx"], ["306", "2026-10-29", "Virology SRL or cases"], ["306", "2026-11-05", "Culture and antimicrobial susceptability"], ["306", "2026-11-05", "Bacteriology pharm case?"], ["306", "2026-11-19", "Antimicrobial susceptibility"], ["306", "2026-11-19", "Antibiotic selection case"], ["306", "2026-11-26", "Hypersensitivity (point of case testing/blood typing/crossmatch"], ["306", "2026-11-26", "Immune pharm case"], ["306", "2026-12-03", "Organ rxn to infection \nImmunohistochemistry"], ["306", "2026-12-03", "Production animal case"], ["315", "2027-01-07", "Sx: (Inverting patterns, Cushing/Connell, Lembert)"], ["315", "2027-01-07", "Eq Dentistry (oral exam, speculum, intro to rasping)"], ["315", "2027-01-07", "SA Dentistry (S+P, regional anest, dental rads)"], ["315", "2027-01-07", "Bovine Oral Exam + GIT"], ["315", "2027-01-07", "Systemic Pathology"], ["315", "2027-01-14", "Sx: (Inverting patterns, Cushing/Connell, Lembert)"], ["315", "2027-01-14", "Eq Dentistry (oral exam, speculum, intro to rasping)"], ["315", "2027-01-14", "SA Dentistry (S+P, regional anest, dental rads)"], ["315", "2027-01-14", "Bovine Oral Exam + GIT"], ["315", "2027-01-14", "Formative"], ["315", "2027-01-21", "Sx: (Entering and Closing the Abdomen)"], ["315", "2027-01-21", "Eq NG Tube, Rectal Palpation, Abdominocentesis"], ["315", "2027-01-21", "SA NG/OG/O tube"], ["315", "2027-01-21", "SA Abdominal, POCUS, Abdominocentesis"], ["315", "2027-01-21", "Systemic Pathology"], ["315", "2027-01-28", "Sx: (Entering and Closing the Abdomen)"], ["315", "2027-01-28", "Eq NG Tube, Rectal Palpation, Abdominocentesis"], ["315", "2027-01-28", "SA NG/OG/O tube"], ["315", "2027-01-28", "SA Abdominal, POCUS, Abdominocentesis"], ["315", "2027-01-28", "Formative"], ["317", "2027-02-04", "SysPath: SA repro (ovaries/uterus); pyometra; prostate/testes; placenta types  Systems Path: Bovine/Equine palp landmarks; placental lesions; udder/teat anatomy"], ["317", "2027-02-04", "Bovine Palp"], ["317", "2027-02-04", "Dystocia"], ["317", "2027-02-04", "Equine simulator cervix visualization and sterile lab"], ["317", "2027-02-11", "Electives (Student Led, Modular)"], ["317", "2027-02-11", "Bovine Palp"], ["317", "2027-02-11", "Dystocia"], ["317", "2027-02-11", "Equine simulator cervix visualization and sterile lab"], ["317", "2027-03-04", "SysPath:  Adrenal/Thyroid/Parathyroid; Nephron microanatomy; species renal differences Systems Path: AKI vs CKD pathology; urethral obstruction; cystitis histopathology"], ["317", "2027-03-04", "Urinanalysis workflow to include Collection - Clin Path"], ["317", "2027-03-04", "Cathetarization/Blocked Cats and Dogs"], ["317", "2027-03-04", "Urinary POCUS/Cysto"], ["317", "2027-03-11", "Formative: Endocrine Cases and UA; Kidney Staging and Fluids"], ["317", "2027-03-11", "Urinanalysis workflow to include Collection - Clin Path"], ["317", "2027-03-11", "Cathetarization/Blocke Cats and Dogs"], ["317", "2027-03-11", "Urinary POCUS/Cysto"], ["317", "2027-03-11", "Electives: Endocrine Diagnostics (2 Stations) across species, Urolithiasis Equine"], ["319", "2027-03-18", "Sys Path/Anatomy:\nSpecial  Senses / Mammary"], ["319", "2027-03-18", "LA Optho Live"], ["319", "2027-03-18", "Reptiles"], ["319", "2027-03-18", "LA IVC/IVF"], ["319", "2027-03-25", "Electives\na - Clin Path Exotic\nb - SA Neonatal Nutrition\nc - Mammary Suturing"], ["319", "2027-03-25", "LA Optho Live"], ["319", "2027-03-25", "Reptiles"], ["319", "2027-03-25", "LA IVC/IVF"], ["319", "2027-03-25", "Formative"], ["319", "2027-04-01", "Anatomy / Sys Path\nExotics / Neonate"], ["319", "2027-04-01", "Bovine Milk Quality"], ["319", "2027-04-01", "SA Optho - Live"], ["319", "2027-04-01", "Euthanasia"], ["319", "2027-04-08", "Electives\na - Clin Path Neonates\nb - Radiology - LA Neonates\nc - Wildlife Anesthesia"], ["319", "2027-04-08", "Bovine Milk Quality"], ["319", "2027-04-08", "SA Optho - Live"], ["319", "2027-04-08", "Euthanasia"], ["319", "2027-04-08", "Formative"]];
  function normTopic(s) { return String(s||'').replace(/\s+/g, ' ').trim().toLowerCase(); }
  // One-time: removes 13 confirmed leftover rows still using an old
  // labGroupId naming scheme that predates this whole rebuild effort
  // (lowercase "of", no course number — e.g. "ScienceofWhatGoesWrong_..." or
  // bare "SickAnimals_..."). Matched only by this distinctive prefix, which
  // cannot collide with the current naming scheme (capital "Of", includes
  // course number) or any standalone session.
  // One-time: clears a leaked stale secondaryInstructor value on 315/317/319
  // rebuild rows. These rows matched pre-existing documents during import
  // (topic-inclusive matching correctly found them), which refreshed every
  // field my CSV provided — but never touched secondaryInstructor, since my
  // rebuild data folds the full instructor string into one field and never
  // had a separate value to send. The old, unrelated value from the prior
  // document survived untouched, and differed between a station's two time
  // slots, which broke station-matching and caused the visible row split.
  // Scoped ONLY to 315/317/319 — 304/306/308 are confirmed correct and untouched.
  async function clearYear2SickAnimalsSecondaryInstructor() {
    const isTargetTile = (lg) => /^SickAnimals3(15|17|19)_/.test(lg||'');
    const matches = allSessions.filter(s => isTargetTile(s.labGroupId) && s.secondaryInstructor);
    if (!matches.length) { showToast('No leaked secondary-instructor values found — may already be clean'); return; }
    if (!confirm(`Found ${matches.length} rows (315/317/319 only) with a leftover secondary-instructor value from before this rebuild. Clear it? (Primary instructor already has the full team listed — nothing else changes.)`)) return;
    const BATCH_SIZE = 150; let cleared = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.set(db.collection(SESSIONS_COL).doc(s.id), { secondaryInstructor: '', updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }));
      try { await batch.commit(); cleared += chunk.length; } catch (err) { console.error('[Clear secondary instructor error]', err); }
    }
    if (cleared > 0) {
      try { await db.collection(SETTINGS_COL).doc('sessionsVersion').set({ updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }); }
      catch (err) { console.error('[Sessions version bump error]', err); }
    }
    showToast(`Cleared secondary instructor on ${cleared} rows`);
  }

  async function removeOldSchemeYear2Duplicates() {
    const isOldScheme = (lg) => {
      if (!lg) return false;
      return /^ScienceofWhatGoesWrong_\d/.test(lg) || /^SickAnimals_\d/.test(lg);
    };
    const matches = allSessions.filter(s => isOldScheme(s.labGroupId));
    if (!matches.length) { showToast('No old-scheme duplicate rows found — may already be cleared'); return; }
    if (!confirm(`Found ${matches.length} rows still on the old pre-rebuild labGroupId scheme. Remove them? (Current-scheme rows and any standalone sessions are untouched.)`)) return;
    const batch = db.batch();
    matches.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
    try { await batch.commit(); showToast(`Removed ${matches.length} old-scheme duplicate rows`); }
    catch (err) { console.error('[Old-scheme cleanup error]', err); showToast('Failed — check console', true); }
  }

  async function deleteYear2RemainingCoursesForRebuild() {
    const keySet = new Set(YEAR2_REMAINING_DELETE_KEYS.map(([c,d,t]) => `${c}|${d}|${normTopic(t)}`));
    const matches = allSessions.filter(s => keySet.has(`${s.course}|${s.date}|${normTopic(s.topic)}`));
    if (!matches.length) { showToast('No matching rows found — may already be cleared'); return; }
    if (!confirm(`Found ${matches.length} rows across 304/306/315/317/319 matching the exact topics confirmed in the source file (out of 77 expected combinations). Any standalone SRL sessions outside this list are NOT touched. After deleting, import course_304_306_315_317_319_rebuild.csv via Import CSV. Proceed?`)) return;
    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[Year2 remaining delete error]', err); }
    }
    showToast(`Deleted ${deleted} rows — now import course_304_306_315_317_319_rebuild.csv via Import CSV`);
  }

  // One-time: deletes 505's LAB-type rows so the complete, correct 105-row
  // set (course505_rebuild.csv) can be cleanly imported. Every single date
  // was missing its partner station (same collision-era bug as Year 2, but
  // 505 was never part of that rebuild, so it's been broken since the
  // original bulk import). OSCE-type rows are a different `type` value and
  // are structurally untouched by this LAB-only delete.
  // One-time: deletes only the exact (date, topic) rows confirmed by the
  // user's source screenshots for 200's Aug 27/28 sessions — wrong times,
  // missing group slots, and the whole-class row missing entirely on Aug 28.
  // Never a blanket delete — matched precisely so nothing else on 200 is touched.
  const COURSE200_AUG27_28_DELETE_KEYS = [["2026-08-27", "Biosafety SRL"], ["2026-08-27", "Basic SX Instrument Handling"], ["2026-08-27", "Review - Student Led"], ["2026-08-27", "Classroom / Anatomy Intro / Comm Clinic Intro/ Animal Welfare"], ["2026-08-27", "Bovine Handling/ Restraint Basics"], ["2026-08-27", "Equine Handling/ Restraint Basics"], ["2026-08-27", "SA Handling/ Restraint Basics"], ["2026-08-28", "Classroom/ Anatomy Intro/ Comm Clinic Intro/Animal Welfare"], ["2026-08-28", "Bovine Handling/ Restraint Basics"], ["2026-08-28", "Equine Handling/ Restraint Basics"], ["2026-08-28", "SA Handling/ Restraint Basics"]];
  async function delete200Aug2728ForRebuild() {
    const keySet = new Set(COURSE200_AUG27_28_DELETE_KEYS.map(([d,t]) => `${d}|${normImportTopic(t)}`));
    const matches = allSessions.filter(s => String(s.course)==='200' && keySet.has(`${s.date}|${normImportTopic(s.topic)}`));
    if (!matches.length) { showToast('No matching Aug 27/28 rows found — may already be cleared'); return; }
    if (!confirm(`Found ${matches.length} rows matching the exact Aug 27/28 topics confirmed in your source screenshots. After deleting, import course200_aug27_28_rebuild.csv via Import CSV. Proceed?`)) return;
    const batch = db.batch();
    matches.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
    batch.set(db.collection(SETTINGS_COL).doc('sessionsVersion'), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
    try { await batch.commit(); showToast(`Deleted ${matches.length} rows — now import course200_aug27_28_rebuild.csv via Import CSV`); }
    catch (err) { console.error('[200 Aug27/28 delete error]', err); showToast('Failed — check console', true); }
  }

  async function delete505RowsForRebuild() {
    const matches = allSessions.filter(s => String(s.course)==='505' && s.type === 'LAB');
    if (!matches.length) { showToast('No 505 LAB rows found — may already be cleared'); return; }
    if (!confirm(`This will delete ${matches.length} LAB-type rows for course 505 (OSCE rows untouched). After this, import course505_rebuild.csv via Import CSV. Proceed?`)) return;
    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[505 delete error]', err); }
    }
    if (deleted > 0) {
      try { await db.collection(SETTINGS_COL).doc('sessionsVersion').set({ updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }); }
      catch (err) { console.error('[Sessions version bump error]', err); }
    }
    showToast(`Deleted ${deleted} rows — now import course505_rebuild.csv via Import CSV`);
  }

  async function delete308RowsForRebuild() {
    const matches = allSessions.filter(s => String(s.course)==='308' && COURSE308_LAB_TOPICS.includes(s.topic));
    if (!matches.length) { showToast('No matching 308 lab-rotation rows found — may already be cleared'); return; }
    if (!confirm(`This will delete ${matches.length} rows matching the 308 lab-rotation topics only (standalone SRL sessions and everything else are untouched). After this, import course308_rebuild.csv via Import CSV. Proceed?`)) return;
    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[308 delete error]', err); }
    }
    showToast(`Deleted ${deleted} rows — now import course308_rebuild.csv via Import CSV`);
  }

  async function deleteYear2LabRowsForRebuild() {
    const courses = ['304','306','308','315','317','319'];
    const matches = allSessions.filter(s => courses.includes(String(s.course)) && s.type === 'LAB');
    if (!matches.length) { showToast('No Year 2 LAB rows found — may already be cleared'); return; }
    if (!confirm(`This will delete ${matches.length} LAB-type rows across courses 304/306/308/315/317/319 (SRL and LEC rows are untouched). After this, import year2_lab_rebuild.csv via Import CSV to restore the complete, correct set. Proceed?`)) return;
    const BATCH_SIZE = 150; let deleted = 0;
    for (let i = 0; i < matches.length; i += BATCH_SIZE) {
      const chunk = matches.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
      try { await batch.commit(); deleted += chunk.length; } catch (err) { console.error('[Year2 LAB delete error]', err); }
    }
    showToast(`Deleted ${deleted} LAB rows — now import year2_lab_rebuild.csv via Import CSV`);
  }

  async function removeStale200Rows() {
    const matches = allSessions.filter(s => String(s.course)==='200' && ['2026-08-27','2026-08-28'].includes(s.date) && STALE_200_TOPICS.includes(s.topic));
    if (!matches.length) { showToast('No stale Aug 27/28 rows found — may already be fixed'); return; }
    if (!confirm(`Found ${matches.length} stale leftover rows from the original import on Aug 27/28. Remove them? (The correct, detailed lab data for those days stays untouched.)`)) return;
    const batch = db.batch();
    matches.forEach(s => batch.delete(db.collection(SESSIONS_COL).doc(s.id)));
    try { await batch.commit(); showToast(`Removed ${matches.length} stale rows`); }
    catch (err) { console.error('[Stale 200 cleanup error]', err); showToast('Failed — check console', true); }
  }

  // One-time: applies the Aug 17 source-file corrections (27 targeted
  // changes across 200/204/304/306/308/315/317/319/505 — instructor
  // additions/corrections, 3 time-block fixes for 306, an Aug 31 time fix
  // for 308 matching the earlier Sep 10 fix, and a room-name cleanup).
  // Matched by (course, date, topic) rather than exact start time, since
  // these are scattered text corrections, not structural changes — safer
  // than guessing 27 individual start times. Also creates the two brand-new
  // 505 rows for Jan 12, 2027, which didn't exist in the database before.
  const AUG17_CHANGES = [{"course": "200", "date": "2026-08-27", "type": "SRL", "topic": "Biosafety SRL", "room": "Classroom"}, {"course": "204", "date": "2026-11-18", "topic": "Small Mammals", "primaryInstructor": "Vaasjo", "finalizedInstructors": "Vaasjo"}, {"course": "204", "date": "2026-11-25", "topic": "Small Mammals II", "primaryInstructor": "Arthur (Uni Vet)", "finalizedInstructors": "Arthur (Uni Vet)"}, {"course": "304", "date": "2026-10-08", "topic": null, "primaryInstructorContains": "Knight", "primaryInstructor": "Knight (Mauldin, Ricard)", "finalizedInstructors": "Knight (Mauldin, Ricard)"}, {"course": "306", "date": "2026-10-22", "oldStart": "08:30", "newStart": "09:30", "newEnd": "10:30"}, {"course": "306", "date": "2026-10-22", "oldStart": "10:05", "newStart": "10:30", "newEnd": "11:30"}, {"course": "306", "date": "2026-11-19", "oldStart": "08:30", "newStart": "09:30", "newEnd": "10:30"}, {"course": "306", "date": "2026-11-19", "oldStart": "10:05", "newStart": "10:30", "newEnd": "11:30"}, {"course": "306", "date": "2026-11-26", "oldStart": "08:30", "newStart": "09:30", "newEnd": "10:30"}, {"course": "306", "date": "2026-11-26", "oldStart": "10:05", "newStart": "10:30", "newEnd": "11:30"}, {"course": "306", "date": "2026-12-03", "topic": "Production animal case", "primaryInstructor": "Remnant (Dias)", "finalizedInstructors": "Remnant (Dias)"}, {"course": "308", "date": "2026-08-31", "newStart": "08:30", "newEnd": "11:30"}, {"course": "308", "date": "2026-09-10", "type": "LAB", "topic": "Clin Path RBC", "group": "C, D"}, {"course": "308", "date": "2026-09-10", "type": "SRL", "topic": "Clin Path SRL", "group": "A, B"}, {"course": "315", "date": "2027-01-07", "topic": "SA Dentistry (S+P, regional anest, dental rads)", "primaryInstructor": "Palmer (Jackson, Pawlak)", "finalizedInstructors": "Palmer (Jackson, Pawlak)"}, {"course": "315", "date": "2027-01-14", "topic": "SA Dentistry (S+P, regional anest, dental rads)", "primaryInstructor": "Palmer (Jackson, Pawlak)", "finalizedInstructors": "Palmer (Jackson, Pawlak)"}, {"course": "317", "date": "2027-02-04", "topic": "Bovine Palp", "primaryInstructor": "Stover (Hernandez, Camargo, Wennekamp, B. Garcia)", "finalizedInstructors": "Stover (Hernandez, Camargo, Wennekamp, B. Garcia)"}, {"course": "317", "date": "2027-02-11", "topic": "Bovine Palp", "primaryInstructor": "Stover (Hernandez, Camargo, Wennekamp, B. Garcia)", "finalizedInstructors": "Stover (Hernandez, Camargo, Wennekamp, B. Garcia)"}, {"course": "319", "date": "2027-03-18", "topic": "Reptiles", "primaryInstructor": "Whiteside (Vaasjo)", "finalizedInstructors": "Whiteside (Vaasjo)"}, {"course": "319", "date": "2027-03-25", "topic": "Reptiles", "primaryInstructor": "Whiteside (Vaasjo)", "finalizedInstructors": "Whiteside (Vaasjo)"}, {"course": "505", "date": "2026-10-20", "topic": "LA Casting", "primaryInstructor": "Zantingh,  (Remnant, Dias, Wennekamp)", "finalizedInstructors": "Zantingh,  (Remnant, Dias, Wennekamp)"}, {"course": "505", "date": "2026-10-27", "topic": "Soft Tissue Surgery", "primaryInstructor": "Fierheller (Zantingh)", "finalizedInstructors": "Fierheller (Zantingh)"}, {"course": "505", "date": "2027-02-02", "topic": "Bovine Local Anesthesia", "primaryInstructor": "Bradley (Dias, Stover, Camargo, Pinho)", "finalizedInstructors": "Bradley (Dias, Stover, Camargo, Pinho)"}, {"course": "505", "date": "2027-02-09", "topic": "Bovine Local Anesthesia", "primaryInstructor": "Bradley (Dias, Stover, Camargo, Pinho)", "finalizedInstructors": "Bradley (Dias, Stover, Camargo, Pinho)"}, {"course": "505", "date": "2027-02-09", "topic": "SA U/S", "primaryInstructor": "Boysen (Palmer, Osborne, Pawlak, Unrau)", "finalizedInstructors": "Boysen (Palmer, Osborne, Pawlak, Unrau)"}, {"course": "505", "date": "2027-03-23", "primaryInstructorContains": "Romero", "primaryInstructor": "Romero (Zantingh, Scott, Pang, Pinho)", "finalizedInstructors": "Romero (Zantingh, Scott, Pang, Pinho)"}, {"course": "319", "date": "2027-04-08", "primaryInstructorContains": "Whiteside", "primaryInstructor": "1a Wagg(Whitehead),   1b Romero,   1c Vaasjo", "finalizedInstructors": "1a Wagg(Whitehead),   1b Romero,   1c Vaasjo"}];

  async function applyAug17LabUpdates() {
    const toUpdate = [];
    AUG17_CHANGES.forEach(chg => {
      let matches = allSessions.filter(s => String(s.course) === chg.course && s.date === chg.date);
      if (chg.type) matches = matches.filter(s => s.type === chg.type);
      if (chg.topic) matches = matches.filter(s => s.topic === chg.topic);
      if (chg.primaryInstructorContains) matches = matches.filter(s => (s.primaryInstructor||'').includes(chg.primaryInstructorContains));
      if (chg.oldStart) matches = matches.filter(s => s.startTime === chg.oldStart);
      matches.forEach(s => toUpdate.push({ session: s, chg }));
    });

    if (!toUpdate.length) { showToast('No matching rows found for the Aug 17 update set — may already be applied'); return; }
    if (!confirm(`Found ${toUpdate.length} rows matching the Aug 17 source-file changes (out of ${AUG17_CHANGES.length} expected). Apply updates and create the 2 new 505 Jan 12 rows? Review the checklist first if you haven't already.`)) return;

    const BATCH_SIZE = 100; let updated = 0;
    for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
      const chunk = toUpdate.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      chunk.forEach(({ session, chg }) => {
        const patch = { updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
        ['startTime','endTime','room','group','primaryInstructor','finalizedInstructors'].forEach(k => {
          const srcKey = k === 'startTime' ? 'newStart' : k === 'endTime' ? 'newEnd' : k;
          if (chg[srcKey] !== undefined) patch[k] = chg[srcKey];
        });
        batch.set(db.collection(SESSIONS_COL).doc(session.id), patch, { merge: true });
      });
      try { await batch.commit(); updated += chunk.length; } catch (err) { console.error('[Aug17 update error]', err); }
    }

    // Create the two new 505 rows for Jan 12, 2027 (didn't exist before)
    const labGroupId = '505Schedule_2027-01-12_A';
    const newRows = [
      { topic: 'Surgery Review', slots: [['08:30','10:30','1'],['11:00','13:00','2'],['14:30','16:30','3']], primaryInstructor: 'Fierheller', secondaryInstructor: 'Zantingh, Atilla' },
      { topic: 'Bovine Advanced PE', slots: [['08:30','10:30','3'],['11:00','13:00','1'],['14:30','16:30','2']], primaryInstructor: 'Bradley', secondaryInstructor: 'Olchow, Dias' },
    ];
    const batch2 = db.batch();
    let created = 0;
    newRows.forEach(row => {
      row.slots.forEach(([start,end,group]) => {
        const ref = db.collection(SESSIONS_COL).doc();
        const data = {
          course: '505', courseName: 'Clinical Skills III', courseDept: 'VETM', year: '3', type: 'LAB',
          date: '2027-01-12', day: 'Tuesday', startTime: start, endTime: end, topic: row.topic,
          primaryInstructor: row.primaryInstructor, secondaryInstructor: row.secondaryInstructor,
          group, labGroupId, column: 'A',
          week: calcSemesterWeek('2027-01-12').week, dateRange: weekRangeLabelSem('winter', calcSemesterWeek('2027-01-12').week),
          academicCycle: '2026-2027', createdAt: firebase.firestore.FieldValue.serverTimestamp(), updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        };
        batch2.set(ref, data);
        batch2.set(db.collection(HISTORY_COL).doc(), { sessionId: ref.id, ...data, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
        created++;
      });
    });
    try { await batch2.commit(); } catch (err) { console.error('[Jan12 create error]', err); }
    showToast(`Updated ${updated} rows, created ${created} new Jan 12 rows`);
  }

  // ════════════════════════════════════════════════════════════
  // CSV BULK IMPORT (admin only)
  // ════════════════════════════════════════════════════════════
  const CSV_FIELD_ALIASES = {
    rowId: ['row id','rowid','row #','session id'], sortOrder: ['sort order','sortorder'], week: ['week','week #','week#'],
    dateRange: ['date range','daterange'], academicCycle: ['academic cycle','cycle'],
    date: ['date'], day: ['day'], year: ['year','program year'],
    startTime: ['start time','starttime'], endTime: ['end time','endtime'],
    course: ['course','course code','course #'], courseName: ['course name'], courseDept: ['department','dept'],
    type: ['type'], topic: ['topic'], room: ['room'], group: ['group'],
    labGroupId: ['lab group id', 'labgroupid'], column: ['column'],
    primaryInstructorDisplay: ['primary instructor display'],
    secondaryInstructorDisplay: ['secondary instructor display'],
    numInstructors: ['# of instructors','num instructors','number of instructors'],
    instructorProposed: ['instructor proposed','proposed instructor'],
    primaryInstructor: ['primary instructor'], secondaryInstructor: ['secondary instructor'],
    finalizedInstructors: ['finalized instructors'], notes: ['notes'],
  };

  // Normalizes topic text for matching purposes only (collapses whitespace/
  // line breaks, case-insensitive) — used so the import matching key isn't
  // fooled by trivial formatting differences between source and stored text.
  function normImportTopic(s) { return String(s||'').replace(/\s+/g, ' ').trim().toLowerCase(); }

  function parseCSV(text) {
    const rows = []; let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i], next = text[i+1];
      if (inQuotes) { if (c === '"' && next === '"') { field += '"'; i++; } else if (c === '"') { inQuotes = false; } else { field += c; } }
      else { if (c === '"') inQuotes = true; else if (c === ',') { row.push(field); field=''; } else if (c==='\r') {} else if (c==='\n') { row.push(field); rows.push(row); row=[]; field=''; } else field += c; }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.length > 1 || r[0] !== '');
  }
  // auth-roles.js reuses this quoted-field-aware parser for the authorized-
  // users CSV import instead of a second hand-rolled one.
  window.Timetable.parseCSV = parseCSV;

  function mapCsvToSessions(rows) {
    const headers = rows[0].map(h => h.trim().toLowerCase());
    const fieldForHeader = {};
    headers.forEach((h,i) => { for (const [f,aliases] of Object.entries(CSV_FIELD_ALIASES)) if (aliases.includes(h)) { fieldForHeader[i]=f; break; } });
    return rows.slice(1).map(cells => {
      const s = {};
      cells.forEach((val,i) => { const f = fieldForHeader[i]; if (f) s[f] = (val||'').trim(); });
      if (s.date) {
        const d = new Date(s.date);
        if (!isNaN(d.getTime()) && !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) s.date = d.toISOString().slice(0,10);
      }
      if (s.date) {
        if (!s.day) s.day = calcDayName(s.date);
        if (!s.week) s.week = calcAcademicWeekNumber(s.date);
        if (!s.dateRange) s.dateRange = weekRangeLabel(calcAcademicWeekNumber(s.date));
        if (!s.academicCycle) s.academicCycle = getAcademicCycleLabel(s.date);
      }
      if (s.course) { const info = CourseData.findCourse(s.course); if (info) { s.courseName = info.name; s.courseDept = info.dept; } }
      if (s.numInstructors) s.numInstructors = parseInt(s.numInstructors) || null;
      if (s.week) s.week = parseInt(s.week) || null;
      return s;
    }).filter(s => s.course && s.date);
  }

  function openImportModal() {
    const modal = document.getElementById('modal');
    modal.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop"></div>
      <div class="modal-box" style="width:min(720px,94vw)">
        <div class="modal-strip"></div>
        <button class="modal-close" id="modal-close">✕</button>
        <div class="modal-header"><div class="modal-title">⬆ Import Sessions from CSV</div>
          <div class="modal-subtitle">Upload a CSV — columns are matched automatically.</div></div>
        <div class="modal-body">
          <div class="form-field full"><input type="file" accept=".csv" id="csv-file-input" class="form-input" /></div>
          <div id="import-preview"></div>
        </div>
        <div class="modal-footer"><div></div>
          <div style="display:flex;align-items:center;gap:12px">
            <span class="save-status" id="import-status"></span>
            <button class="btn btn-secondary" id="import-cancel-btn">Cancel</button>
            <button class="btn btn-primary" id="import-confirm-btn" disabled>Import All</button>
          </div>
        </div>
      </div>`;
    modal.classList.add('open');
    document.getElementById('modal-close').onclick = closeForm;
    document.getElementById('modal-backdrop').onclick = closeForm;
    document.getElementById('import-cancel-btn').onclick = closeForm;

    let parsedSessions = [];
    document.getElementById('csv-file-input').addEventListener('change', e => {
      const file = e.target.files[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => {
        parsedSessions = mapCsvToSessions(parseCSV(ev.target.result));
        renderImportPreview(parsedSessions);
        document.getElementById('import-confirm-btn').disabled = parsedSessions.length === 0;
      };
      reader.readAsText(file);
    });

    function renderImportPreview(sessions) {
      const el = document.getElementById('import-preview');
      if (!sessions.length) { el.innerHTML = `<div style="padding:14px;text-align:center;color:var(--danger);font-size:12.5px">No valid rows found.</div>`; return; }
      // Match key includes topic — two different rotation stations can share
      // the same (course, type, date, start time) when they run in parallel,
      // and without topic in the key they'd incorrectly collide and overwrite
      // each other instead of being treated as separate sessions.
      const existingByKey = new Set(allSessions.map(s => `${s.course}|${s.type}|${s.date}|${s.startTime}|${normImportTopic(s.topic)}`));
      const willUpdate = sessions.filter(s => existingByKey.has(`${s.course}|${s.type}|${s.date}|${s.startTime}|${normImportTopic(s.topic)}`)).length;
      const willCreate = sessions.length - willUpdate;
      const preview = sessions.slice(0, 8);
      el.innerHTML = `<div style="font-size:12px;color:var(--text-3);margin:8px 0">Found <strong>${sessions.length}</strong> rows — <strong>${willCreate}</strong> will be created as new, <strong>${willUpdate}</strong> match existing sessions and will be updated in place. Preview:</div>
        <div style="overflow-x:auto;max-height:280px;overflow-y:auto;border:1px solid var(--border);border-radius:6px">
          <table class="import-preview-table" style="width:100%;border-collapse:collapse">
            <thead><tr style="background:var(--surface-2)"><th>Week</th><th>Date</th><th>Course</th><th>Type</th><th>Topic</th></tr></thead>
            <tbody>${preview.map(s => `<tr style="border-top:1px solid var(--border)">
              <td>${escapeHtml(String(s.week||''))}</td><td>${escapeHtml(s.date||'')}</td><td>${escapeHtml(s.course||'')}</td>
              <td>${escapeHtml(s.type||'')}</td><td>${escapeHtml((s.topic||'').slice(0,30))}</td></tr>`).join('')}</tbody>
          </table></div>`;
    }

    document.getElementById('import-confirm-btn').onclick = async () => {
      const statusEl = document.getElementById('import-status');
      const btn = document.getElementById('import-confirm-btn');
      btn.disabled = true; statusEl.className = 'save-status saving';

      // Build a lookup of existing sessions by course+type+date+startTime+topic
      // so a row that matches something already in the database updates that
      // session in place instead of creating a visible duplicate. Topic is
      // included because multiple rotation stations routinely share the same
      // time slot (very common for Year 2 labs) — without it, two different
      // stations at the same time would incorrectly match the same existing
      // row and silently overwrite each other instead of being treated as
      // separate sessions.
      const existingByKey = new Map();
      allSessions.forEach(s => existingByKey.set(`${s.course}|${s.type}|${s.date}|${s.startTime}|${normImportTopic(s.topic)}`, s));

      const toCreate = [], toUpdate = [];
      parsedSessions.forEach(session => {
        const key = `${session.course}|${session.type}|${session.date}|${session.startTime}|${normImportTopic(session.topic)}`;
        const existing = existingByKey.get(key);
        if (existing) toUpdate.push({ existing, incoming: session }); else toCreate.push(session);
      });

      const BATCH_SIZE = 150; let created = 0, updated = 0, failed = 0;

      for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
        const chunk = toCreate.slice(i, i + BATCH_SIZE);
        statusEl.textContent = `Creating ${Math.min(i+BATCH_SIZE, toCreate.length)} of ${toCreate.length} new…`;
        const batch = db.batch();
        chunk.forEach(session => {
          const sessionRef = db.collection(SESSIONS_COL).doc();
          const data = { ...session, createdAt: firebase.firestore.FieldValue.serverTimestamp(), updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
          batch.set(sessionRef, data);
          batch.set(db.collection(HISTORY_COL).doc(), { sessionId: sessionRef.id, ...data, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
        });
        try { await batch.commit(); created += chunk.length; }
        catch (err) { console.error('[Batch import create error]', err); failed += chunk.length; }
      }

      for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
        const chunk = toUpdate.slice(i, i + BATCH_SIZE);
        statusEl.textContent = `Updating ${Math.min(i+BATCH_SIZE, toUpdate.length)} of ${toUpdate.length} existing…`;
        const batch = db.batch();
        chunk.forEach(({ existing, incoming }) => {
          // Only overwrite fields the incoming row actually has a value for —
          // blank cells shouldn't erase better existing data.
          const merged = { ...existing };
          Object.entries(incoming).forEach(([k,v]) => { if (v !== '' && v != null) merged[k] = v; });
          merged.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
          const patch = { ...merged }; delete patch.id;
          batch.set(db.collection(SESSIONS_COL).doc(existing.id), patch, { merge: true });
          batch.set(db.collection(HISTORY_COL).doc(), { sessionId: existing.id, ...patch, savedAt: firebase.firestore.FieldValue.serverTimestamp() });
          const changes = detectChanges(existing, merged);
          if (changes.length) {
            batch.set(db.collection(CHANGELOG_COL).doc(), {
              sessionId: existing.id, course: `${merged.course} - ${merged.courseName||''}`,
              sessionYear: merged.year, sessionType: merged.type, sessionStartTime: merged.startTime,
              sessionDate: merged.date, sessionWeek: merged.week,
              changedFields: changes.map(c => ({ fieldLabel: c.fieldLabel, oldValue: c.oldValue, newValue: c.newValue })),
              changedAt: firebase.firestore.FieldValue.serverTimestamp(),
            });
          }
        });
        try { await batch.commit(); updated += chunk.length; }
        catch (err) { console.error('[Batch import update error]', err); failed += chunk.length; }
      }

      if (created + updated > 0) {
        try { await db.collection(SETTINGS_COL).doc('sessionsVersion').set({ updatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }); }
        catch (err) { console.error('[Sessions version bump error]', err); }
      }

      if (failed === 0) {
        statusEl.className='save-status success';
        statusEl.textContent = `${created} created, ${updated} updated ✓`;
        showToast(`${created} new sessions, ${updated} enriched`);
        setTimeout(closeForm, 1400);
      } else {
        statusEl.className='save-status error';
        statusEl.textContent = `${created} created, ${updated} updated, ${failed} failed — check console`;
        showToast(`${failed} rows failed`, true);
        btn.disabled = false;
      }
    };
  }

  // ════════════════════════════════════════════════════════════
  // EXPORTS — Master (Excel/CSV/ICS) + Filtered (Excel/CSV/ICS/PDF)
  // ════════════════════════════════════════════════════════════
  const EXPORT_HEADERS = ['Week','Date Range','Date','Day','Year','Start Time','End Time','Course','Course Name','Type','Group','Topic','Room','Primary Instructor','Secondary Instructor','Finalized Instructors','Notes'];
  function sessionToRow(s) {
    return [s.week||'', s.dateRange||'', s.date||'', s.day||'', s.year||'', s.startTime||'', s.endTime||'', s.course||'', s.courseName||'', s.type||'', s.group||'', s.topic||'', getRoom(s), s.primaryInstructor||'', s.secondaryInstructor||'', s.finalizedInstructors||'', s.notes||''];
  }
  function sortedRows(data) { return [...data].sort((a,b) => (a.date||'').localeCompare(b.date||'') || (a.startTime||'').localeCompare(b.startTime||'')); }

  function exportCSV(data, filename) {
    const rows = sortedRows(data).map(sessionToRow);
    const csv = [EXPORT_HEADERS, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    downloadBlob(csv, filename, 'text/csv');
  }
  function exportXLSX(data, filename) {
    const rows = sortedRows(data).map(sessionToRow);
    const ws = XLSX.utils.aoa_to_sheet([EXPORT_HEADERS, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Timetable');
    XLSX.writeFile(wb, filename);
  }
  function exportICS(data, filename) {
    const lines = ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//UCVM Timetable//EN'];
    sortedRows(data).forEach(s => {
      if (!s.date || !s.startTime) return;
      const dStart = s.date.replace(/-/g,'') + 'T' + s.startTime.replace(':','') + '00';
      const dEnd = s.date.replace(/-/g,'') + 'T' + (s.endTime||s.startTime).replace(':','') + '00';
      lines.push('BEGIN:VEVENT',
        `UID:${s.id||Math.random()}@ucvm-timetable`,
        `DTSTART:${dStart}`, `DTEND:${dEnd}`,
        `SUMMARY:${(s.course||'')} ${(s.type||'')} - ${(s.topic||'')}`.replace(/\r?\n/g,' '),
        `LOCATION:${getRoom(s)}`,
        `DESCRIPTION:${getInstructorDisplay(s)}`.replace(/\r?\n/g,' '),
        'END:VEVENT');
    });
    lines.push('END:VCALENDAR');
    downloadBlob(lines.join('\r\n'), filename, 'text/calendar');
  }
  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
  }

  document.querySelectorAll('.export-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.export;
      const today = dateKey(new Date());
      if (kind === 'master-xlsx') exportXLSX(allSessions, `ucvm_timetable_master_${today}.xlsx`);
      if (kind === 'master-csv')  exportCSV(allSessions, `ucvm_timetable_master_${today}.csv`);
      if (kind === 'master-ics')  exportICS(allSessions, `ucvm_timetable_master_${today}.ics`);
      if (kind === 'filtered-xlsx') exportXLSX(getFiltered(), `ucvm_timetable_filtered_${today}.xlsx`);
      if (kind === 'filtered-csv')  exportCSV(getFiltered(), `ucvm_timetable_filtered_${today}.csv`);
      if (kind === 'filtered-ics')  exportICS(getFiltered(), `ucvm_timetable_filtered_${today}.ics`);
      if (kind === 'filtered-pdf') window.print(); // print CSS un-clips the compressed/fixed-height grid so nothing scrolled-off is cut
      if (kind !== 'filtered-pdf') showToast('Export downloaded');
    });
  });

  // ════════════════════════════════════════════════════════════
  // MOBILE FILTER PANEL COLLAPSE
  // ════════════════════════════════════════════════════════════
  // ════════════════════════════════════════════════════════════
  // FILTER PANEL COLLAPSE (all screen sizes — desktop can minimize too)
  // ════════════════════════════════════════════════════════════
  // Guarded: the button is currently commented out of index.html, and an
  // unguarded getElementById('filter-toggle-btn').addEventListener(...) here
  // threw on load (null has no addEventListener) — which silently aborted
  // every top-level init statement AFTER this point in the file, including
  // dark mode setup and the side-panel toggle below. Null-check it so the
  // rest of the script keeps initializing whether or not the button exists.
  const filterToggleBtn = document.getElementById('filter-toggle-btn');
  if (filterToggleBtn) {
    function syncFilterToggleLabel() {
      const inner = document.getElementById('filter-bar-inner');
      const isOpen = getComputedStyle(inner).display !== 'none';
      filterToggleBtn.innerHTML = `${ICONS.sliders}<span>${isOpen ? 'Hide filters' : 'Filters'}</span>${isOpen ? ICONS.up : ICONS.down}`;
      filterToggleBtn.setAttribute('aria-expanded', String(isOpen));
    }
    filterToggleBtn.addEventListener('click', () => {
      document.getElementById('filter-bar-wrap').classList.toggle('toggled');
      syncFilterToggleLabel();
    });
    window.addEventListener('resize', syncFilterToggleLabel);
    syncFilterToggleLabel();
  }

  // ════════════════════════════════════════════════════════════
  // SIDE PANEL (Latest Updates / Data Export) COLLAPSE TOGGLE
  // ════════════════════════════════════════════════════════════
  let sideCollapsed = JSON.parse(localStorage.getItem('timetable_side_collapsed') || 'false');
  function updateSideToggleBtn() {
    document.getElementById('main-view').classList.toggle('side-collapsed', sideCollapsed);
    const btn = document.getElementById('side-toggle-btn');
    btn.innerHTML = `${ICONS.panel}<span class="toggle-label">Updates</span>`;
    btn.classList.toggle('is-open', !sideCollapsed);
    btn.title = sideCollapsed ? 'Show Latest Updates / Data Export panel' : 'Hide Latest Updates / Data Export panel';
  }
  updateSideToggleBtn();
  document.getElementById('side-toggle-btn').addEventListener('click', () => {
    sideCollapsed = !sideCollapsed;
    localStorage.setItem('timetable_side_collapsed', JSON.stringify(sideCollapsed));
    updateSideToggleBtn();
    syncSideColumnHeight();
  });

  // ════════════════════════════════════════════════════════════
  // DARK MODE
  // ════════════════════════════════════════════════════════════
  let darkMode = JSON.parse(localStorage.getItem('timetable_dark') || 'false');
  if (darkMode) document.documentElement.classList.add('dark');
  const showDarkIcon = () => { document.getElementById('dark-toggle').innerHTML = darkMode ? ICONS.sun : ICONS.moon; };
  showDarkIcon();
  document.getElementById('dark-toggle').addEventListener('click', () => {
    darkMode = !darkMode;
    document.documentElement.classList.toggle('dark', darkMode);
    showDarkIcon();
    localStorage.setItem('timetable_dark', JSON.stringify(darkMode));
  });

  // ════════════════════════════════════════════════════════════
  // TOAST
  // ════════════════════════════════════════════════════════════
  function showToast(msg, isError) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.className = 'toast show' + (isError ? ' error' : '');
    setTimeout(() => { t.className = 'toast' + (isError ? ' error' : ''); }, 2600);
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeForm(); });
  window.addEventListener('resize', syncSideColumnHeight);

  // Initial render — correct currentSemester (hardcoded 'fall' at
  // declaration) to whichever semester "today" actually falls in before
  // the first render, so loading the site on a Winter date doesn't start
  // out scoped to the wrong (empty) semester.
  syncSemesterToCalDate();
  populateWeekButtons();
  populateCourseDropdown('all');
  updateAdminUI();
  setView(calView);
  renderAll();

})();
