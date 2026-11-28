/* JARVIS 0.1 — Spike frontend
 * Deliberately plain. Design comes after the plumbing is proven.
 *
 * Config lives in localStorage so the exec URL and token are never
 * committed to the repo and never leave this device.
 */
'use strict';

const LS_URL = 'jarvis.execUrl';
const LS_TOKEN = 'jarvis.token';
const LS_MOCK = 'jarvis.mock';
const LS_TODOIST = 'jarvis.todoistToken';

const $ = (id) => document.getElementById(id);
const state = { data: null, mock: false, wakeLock: null, recognition: null };

/* Two independent sources. Either one alone is a working dashboard.
 *   Todoist     -> tasks. Called straight from this page: the v1 API sends
 *                  Access-Control-Allow-Origin and allows Authorization.
 *   Apps Script -> calendar, free windows, alarm queue. Required, because a
 *                  Google Calendar ICS sends no CORS headers at all and a
 *                  browser cannot read it ("TypeError: Failed to fetch").
 * Tasks have exactly one owner: Todoist if its token is set, else the Sheet. */
const hasApi = () => !!(localStorage.getItem(LS_URL) && localStorage.getItem(LS_TOKEN));
const hasTodoist = () => !!localStorage.getItem(LS_TODOIST);
const todoistToken = () => localStorage.getItem(LS_TODOIST) || '';
const todoistOwnsTasks = () => hasTodoist() && !state.mock;

/* Turn a thrown Error into something readable on a wall from two metres away. */
const TODOIST_ERRORS = {
  todoist_unauthorized: 'הטוקן של Todoist נדחה — צריך להחליף אותו בהגדרות',
  todoist_forbidden: 'ל-Todoist אין הרשאה לטוקן הזה',
  todoist_rate_limited: 'Todoist הגביל קצב — ננסה שוב ברענון הבא',
  todoist_bad_json: 'Todoist החזיר תשובה לא תקינה'
};
function humanError(e) {
  const m = (e && e.message) || String(e);
  if (TODOIST_ERRORS[m]) return TODOIST_ERRORS[m];
  if (m === 'not_configured') return 'לא מחובר';
  if (/^todoist_http_/.test(m)) return 'Todoist החזיר שגיאה ' + m.replace('todoist_http_', '');
  if (/Failed to fetch|NetworkError|load failed/i.test(m)) return 'אין רשת';
  return m;
}

/* ============================================================
 * API — POST, text/plain, token in the body.
 * text/plain keeps it a "simple request" so the browser sends no
 * CORS preflight, which Apps Script's 302 to googleusercontent
 * cannot answer. See Code.gs header.
 * ============================================================ */
async function api(action, params = {}) {
  if (state.mock) return mockApi(action, params);

  const url = localStorage.getItem(LS_URL);
  const token = localStorage.getItem(LS_TOKEN);
  if (!url || !token) throw new Error('not_configured');

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token, action, ...params }),
    redirect: 'follow'
  });
  if (!res.ok) throw new Error('http_' + res.status);

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // Almost always the Google login page: the deployment is not
    // "Who has access = Anyone".
    throw new Error('bad_response — ככל הנראה ה-deployment לא מוגדר ל-Anyone');
  }
  if (!json.ok) throw new Error(json.error || 'unknown_error');
  return json;
}

/* ---------- Mock mode: lets the page render with no backend ---------- */
const mockStore = { tasks: [], commands: [] };
function mockApi(action, p) {
  const now = new Date();
  const iso = (h, m) => { const d = new Date(now); d.setHours(h, m, 0, 0); return d.toISOString(); };
  const hhmm = (h, m) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');

  if (!mockStore.tasks.length) {
    mockStore.tasks = [
      { id: 'm1', title: 'לשלוח את סיכום הישיבה', category: 'work', priority: 'urgent', due: ymd(now), status: 'open', isToday: true, isOverdue: false },
      { id: 'm2', title: 'להגיש תרגיל סטטיסטיקה', category: 'studies', priority: 'high', due: ymd(new Date(now.getTime() - 864e5)), status: 'open', isToday: false, isOverdue: true },
      { id: 'm3', title: 'לקבוע תור למוסך', category: 'personal', priority: 'normal', due: '', status: 'open', isToday: false, isOverdue: false }
    ];
  }
  const events = [
    { id: 'e1', title: 'דיילי', allDay: false, start: iso(9, 30), end: iso(9, 45), startLabel: hhmm(9, 30), endLabel: hhmm(9, 45), location: '', isNext: true },
    { id: 'e2', title: 'פגישה עם ספק', allDay: false, start: iso(12, 0), end: iso(13, 0), startLabel: hhmm(12, 0), endLabel: hhmm(13, 0), location: 'זום', isNext: true },
    { id: 'e3', title: 'אימון', allDay: false, start: iso(19, 0), end: iso(20, 0), startLabel: hhmm(19, 0), endLabel: hhmm(20, 0), location: '', isNext: true }
  ];
  const open = mockStore.tasks.filter(t => t.status !== 'done');

  switch (action) {
    case 'ping':
      return Promise.resolve({ ok: true, localTime: now.toLocaleString('he-IL'), timezone: 'Asia/Jerusalem', calendar: 'mock' });
    case 'today':
      return Promise.resolve({
        ok: true, cached: false, today: ymd(now), timezone: 'Asia/Jerusalem',
        events,
        tasks: open,
        overdue: open.filter(t => t.isOverdue),
        freeWindows: [
          { start: iso(13, 0), end: iso(19, 0), minutes: 360, label: hhmm(13, 0) + '-' + hhmm(19, 0) },
          { start: iso(9, 45), end: iso(12, 0), minutes: 135, label: hhmm(9, 45) + '-' + hhmm(12, 0) }
        ],
        commands: mockStore.commands.slice(0, 5).map(c => ({
          id: c.id, type: c.type, payload: c.payload, status: c.status,
          createdAt: now.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
          doneAt: '', result: ''
        })),
        digest: {
          eventCount: events.length,
          urgentCount: open.filter(t => t.priority === 'urgent' || t.priority === 'high' || t.isToday).length,
          overdueCount: open.filter(t => t.isOverdue).length,
          openCount: open.length,
          next: { title: events[0].title, startLabel: events[0].startLabel, start: events[0].start },
          longestFree: { minutes: 360, label: hhmm(13, 0) + '-' + hhmm(19, 0) }
        }
      });
    case 'addTask':
      mockStore.tasks.unshift({
        id: 'm' + Date.now(), title: p.title, category: p.category || 'personal',
        priority: p.priority || 'normal', due: p.dueDate || '', status: 'open',
        isToday: p.dueDate === ymd(now), isOverdue: false
      });
      return Promise.resolve({ ok: true, id: 'mock' });
    case 'completeTask': {
      const t = mockStore.tasks.find(x => x.id === p.id);
      if (t) t.status = 'done';
      return Promise.resolve({ ok: true });
    }
    case 'enqueueCommand':
      mockStore.commands.unshift({ id: 'c' + Date.now(), type: p.type, payload: p.payload, status: 'pending' });
      return Promise.resolve({ ok: true, id: 'mock' });
    case 'claimCommands': {
      const pend = mockStore.commands.filter(c => c.status === 'pending');
      pend.forEach(c => { c.status = 'claimed'; });
      return Promise.resolve({ ok: true, commands: pend });
    }
    default:
      return Promise.resolve({ ok: true });
  }
}

function ymd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* ============================================================
 * DASHBOARD
 * ============================================================ */
function startClock() {
  // showApp() runs on every return from ⚙, and a second interval would make
  // the anti-burn-in nudge fight itself.
  if (state.clockStarted) return;
  state.clockStarted = true;
  const tick = () => {
    const now = new Date();
    $('clock').textContent = now.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
    $('date').textContent = now.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' });
    // Cheap anti burn-in: nudge the clock block by a couple of pixels each minute.
    const shift = (now.getMinutes() % 6) - 3;
    $('clock').style.transform = `translate(${shift}px, ${shift % 2 ? 1 : -1}px)`;
  };
  tick();
  setInterval(tick, 1000);
}

function formatMinutes(m) {
  const h = Math.floor(m / 60), r = m % 60;
  if (h && r) return `${h} שעות ו-${r} דקות`;
  if (h) return h === 1 ? 'שעה' : `${h} שעות`;
  return `${r} דקות`;
}

/* The digest is assembled from whatever is actually connected. The calendar
 * half comes from Apps Script, where the events are; the task half is counted
 * here, where Todoist is read. A missing half is named, never guessed at. */
function renderDigest(m) {
  const d = m.digest || {};
  const parts = [];

  if (m.calendarOk) {
    parts.push(`${d.eventCount || 0} פגישות`);
  }
  if (m.tasksOk) {
    parts.push(`${d.urgentCount || 0} משימות דחופות`);
    if (d.overdueCount) parts.push(`${d.overdueCount} באיחור`);
  }
  if (m.calendarOk && d.longestFree) {
    parts.push(`חלון פנוי של ${formatMinutes(d.longestFree.minutes)} ב-${d.longestFree.label}`);
  }

  if (!parts.length) {
    $('digestLine').textContent = 'שום מקור לא מחובר';
    $('digestNext').textContent = 'פתח ⚙ והוסף טוקן Todoist, או את כתובת ה-Apps Script';
    return;
  }

  $('digestLine').textContent = parts.join(' · ');

  // The second line says what is missing, so a half-connected board never
  // reads as a complete picture of the day.
  const gaps = [];
  if (!m.calendarOk) gaps.push(m.errors.api ? 'היומן: ' + m.errors.api : 'היומן לא מחובר');
  if (!m.tasksOk) gaps.push(m.errors.tasks ? 'משימות: ' + m.errors.tasks : 'משימות לא מחוברות');

  if (gaps.length) {
    $('digestNext').textContent = gaps.join(' · ');
  } else {
    $('digestNext').textContent = d.next
      ? `הבא: ${d.next.title} ב-${d.next.startLabel}`
      : 'אין עוד פגישות היום';
  }
}

function renderList(el, items, renderItem, emptyText) {
  el.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = emptyText;
    el.appendChild(li);
    return;
  }
  items.forEach(it => el.appendChild(renderItem(it)));
}

const SOURCE_HE = { todoist: 'Todoist', sheet: 'Sheet', demo: 'דמו' };

/* 'normal' is deliberately absent: it is the default state of most tasks, and
 * labelling every ordinary row adds noise without adding information. */
const PRIORITY_HE = { urgent: 'דחוף', high: 'גבוה', medium: 'בינוני', low: 'נמוך' };

function render(m) {
  state.data = m;
  renderDigest(m);

  $('demoBanner').hidden = !m.mock;

  $('eventsCount').textContent = m.calendarOk ? m.events.length : '';
  renderList($('events'), m.calendarOk ? m.events : [], (ev) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="time">${ev.allDay ? 'כל היום' : ev.startLabel}</span>
      <span class="title">${escapeHtml(ev.title)}</span>`;
    if (ev.location) li.querySelector('.title').title = ev.location;
    return li;
  }, m.calendarOk ? 'אין אירועים היום' : (m.errors.api || 'היומן לא מחובר — שלב א׳ ב-README'));

  $('tasksSource').textContent = m.tasksOk ? (SOURCE_HE[m.taskSource] || '') : '';
  $('tasksSource').className = 'pill small ' + (m.taskSource === 'demo' ? 'warn' : 'ok');
  $('tasksCount').textContent = m.tasksOk ? m.tasks.length : '';
  renderList($('tasks'), m.tasksOk ? m.tasks : [], (t) => {
    const li = document.createElement('li');
    li.className = t.isOverdue ? 'overdue' : '';
    const btn = document.createElement('button');
    btn.className = 'check';
    btn.setAttribute('aria-label', 'סמן כהושלם');
    btn.textContent = '○';
    btn.onclick = async () => {
      btn.disabled = true;
      try { await completeTask(t.id); await load(); }
      catch (e) { toast('שגיאה: ' + humanError(e)); btn.disabled = false; }
    };
    const span = document.createElement('span');
    span.className = 'title';
    span.textContent = t.title;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = [PRIORITY_HE[t.priority] || '', t.due || ''].filter(Boolean).join(' · ');
    li.append(btn, span, meta);
    return li;
  }, m.tasksOk ? 'אין משימות פתוחות' : (m.errors.tasks || 'לא מחובר — הוסף טוקן Todoist ב-⚙'));

  renderList($('free'), m.calendarOk ? m.freeWindows : [], (w) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="time">${w.label}</span><span class="title">${formatMinutes(w.minutes)}</span>`;
    return li;
  }, m.calendarOk ? 'אין חלון פנוי של חצי שעה ומעלה' : 'דורש את היומן');

  // Real command status from the server. Never fake this: an alarm the user
  // believes was set, but which the phone never picked up, is how you oversleep.
  const STATUS_HE = {
    pending: 'ממתין — הטלפון עוד לא אסף',
    claimed: 'נאסף ע"י הטלפון, מחכה לאישור',
    done: 'בוצע'
  };
  renderList($('commands'), m.calendarOk ? (m.commands || []) : [], (c) => {
    const li = document.createElement('li');
    li.className = c.status === 'done' ? '' : (c.status === 'pending' ? 'overdue' : '');
    const when = c.payload && c.payload.hour !== undefined
      ? String(c.payload.hour).padStart(2, '0') + ':' + String(c.payload.minutes ?? 0).padStart(2, '0')
      : c.type;
    li.innerHTML = `<span class="time">${escapeHtml(when)}</span>
      <span class="title">${escapeHtml(STATUS_HE[c.status] || c.status)}</span>
      <span class="meta">${escapeHtml(c.doneAt || c.createdAt || '')}</span>`;
    return li;
  }, m.calendarOk ? 'אין פקודות' : 'דורש את ה-Apps Script');

  // The pill states what you are looking at, with no optimism.
  let label, cls;
  if (m.mock) { label = 'דמו'; cls = 'warn'; }
  else if (m.calendarOk && m.tasksOk) { label = m.cached ? 'cache' : 'חי'; cls = 'ok'; }
  else if (m.calendarOk || m.tasksOk) { label = 'חלקי'; cls = 'warn'; }
  else { label = 'לא מחובר'; cls = 'bad'; }
  $('mode').textContent = label;
  $('mode').className = 'pill ' + cls;
}

/* ---------- Writes go to whoever owns tasks ---------- */
async function completeTask(id) {
  if (todoistOwnsTasks()) return JarvisTodoist.completeTask(todoistToken(), id);
  return api('completeTask', { id });
}
async function addTask(task) {
  if (todoistOwnsTasks()) return JarvisTodoist.addTask(todoistToken(), task);
  // The Sheet knows urgent/high/normal/low and has no 'medium'; an unknown
  // value would land in the sheet and break sortTasks_ ranking.
  const priority = task.priority === 'medium' ? 'normal' : task.priority;
  return api('addTask', { title: task.title, priority, dueDate: task.dueDate });
}

/* One source failing must not blank the other. Each is fetched and reported
 * on its own; the model carries explicit ok flags so render() never has to
 * guess whether an empty array means "nothing today" or "not connected". */
async function load() {
  const m = {
    mock: state.mock,
    events: [], freeWindows: [], commands: [], tasks: [],
    taskSource: null, digest: {}, errors: {},
    calendarOk: false, tasksOk: false, cached: false
  };

  const jobs = [];

  if (hasApi() || state.mock) {
    jobs.push(api('today').then(
      (server) => {
        m.events = server.events || [];
        m.freeWindows = server.freeWindows || [];
        m.commands = server.commands || [];
        m.cached = !!server.cached;
        m.calendarOk = true;
        // Keep only the calendar half of the server's digest; the task half is
        // recomputed below from whoever actually owns tasks.
        const d = server.digest || {};
        m.digest.eventCount = d.eventCount;
        m.digest.next = d.next;
        m.digest.longestFree = d.longestFree;
        if (!todoistOwnsTasks()) {
          m.tasks = server.tasks || [];
          m.taskSource = state.mock ? 'demo' : 'sheet';
          m.tasksOk = true;
          m.digest.overdueCount = d.overdueCount;
          m.digest.urgentCount = d.urgentCount;
        }
      },
      (e) => { m.errors.api = humanError(e); }
    ));
  }

  if (todoistOwnsTasks()) {
    jobs.push(JarvisTodoist.fetchTasks(todoistToken()).then(
      (tasks) => {
        m.tasks = tasks;
        m.taskSource = 'todoist';
        m.tasksOk = true;
        Object.assign(m.digest, JarvisTodoist.counts(tasks));
      },
      (e) => { m.errors.tasks = humanError(e); }
    ));
  }

  await Promise.all(jobs);
  render(m);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

/* ============================================================
 * DIAGNOSTICS — the point of the spike
 * ============================================================ */
const CHECKS = [
  { id: 'secure', label: 'Secure context + origin', auto: true, run: checkSecure },
  { id: 'api', label: 'יומן — Apps Script (POST round-trip)', auto: true, run: checkApi },
  { id: 'todoist', label: 'משימות — Todoist ישירות מהדפדפן', auto: true, run: checkTodoist },
  { id: 'tts', label: 'הקראה בעברית — speechSynthesis (he / iw)', auto: true, run: checkTts, manual: 'השמע', manualRun: speakHebrew },
  { id: 'wakelock', label: 'Screen Wake Lock — המסך לא נכבה', auto: true, run: checkWakeLock },
  { id: 'pwa', label: 'PWA — service worker + מסך מלא', auto: true, run: checkPwa },
  { id: 'mic', label: 'זיהוי דיבור בעברית — SpeechRecognition he-IL', auto: false, manual: 'דבר', manualRun: testMic },
  { id: 'intent', label: 'intent:// SET_ALARM (צפוי להיכשל)', auto: false, manual: 'נסה', manualRun: testIntent }
];

const results = {};

function buildChecks() {
  const ol = $('checks');
  ol.innerHTML = '';
  CHECKS.forEach(c => {
    const li = document.createElement('li');
    li.id = 'check-' + c.id;
    li.innerHTML = `<span class="status pending">…</span><span class="label">${c.label}</span>`;
    if (c.manual) {
      const b = document.createElement('button');
      b.className = 'ghost small';
      b.textContent = c.manual;
      b.onclick = () => c.manualRun(c.id);
      li.appendChild(b);
    }
    const det = document.createElement('div');
    det.className = 'detail';
    li.appendChild(det);
    ol.appendChild(li);
  });
}

function setCheck(id, ok, detail) {
  results[id] = { ok, detail };
  const li = $('check-' + id);
  if (!li) return;
  const s = li.querySelector('.status');
  s.textContent = ok === true ? '✓' : ok === false ? '✗' : '…';
  s.className = 'status ' + (ok === true ? 'ok' : ok === false ? 'bad' : 'pending');
  li.querySelector('.detail').textContent = detail || '';
}

async function checkSecure() {
  const ok = window.isSecureContext;
  setCheck('secure', ok, `${location.origin} · isSecureContext=${ok}`);
}

async function checkApi() {
  if (!hasApi() && !state.mock) {
    // Not an failure: the calendar backend is optional until he wants the
    // calendar, free windows or the alarm queue.
    setCheck('api', null, 'לא מוגדר — נדרש ליומן ולשעון המעורר (שלב א׳)');
    return;
  }
  try {
    const t0 = performance.now();
    const r = await api('ping');
    const ms = Math.round(performance.now() - t0);
    setCheck('api', true, `${ms}ms · ${r.calendar || ''} · ${r.timezone || ''}${state.mock ? ' (דמו)' : ''}`);
  } catch (e) {
    setCheck('api', false, humanError(e));
  }
}

/* Proves the thing curl cannot: that this origin may call Todoist from a
 * browser, with the Authorization header, and read the body back. */
async function checkTodoist() {
  if (!hasTodoist()) {
    setCheck('todoist', null, 'לא מוגדר — הדבק טוקן ב-⚙ והמשימות יהיו אמיתיות');
    return;
  }
  try {
    const t0 = performance.now();
    const tasks = await JarvisTodoist.fetchTasks(todoistToken());
    const ms = Math.round(performance.now() - t0);
    const c = JarvisTodoist.counts(tasks);
    setCheck('todoist', true,
      `${ms}ms · ${tasks.length} משימות פתוחות · ${c.overdueCount} באיחור · CORS ישירות מהדפדפן`);
  } catch (e) {
    setCheck('todoist', false, humanError(e));
  }
}

/* Android reports Hebrew as "iw_IL", not "he-IL".
 * "iw" is the obsolete ISO 639-1 code for Hebrew, still used by the Java
 * locale stack that Android's TTS engine sits on. Verified on a Pixel 5
 * running Android 14 / Chrome 137: 88 voices, Hebrew among them, every one
 * of them invisible to a /^he/ filter. Match both, and both separators. */
const HEBREW_LANG = /^(he|iw)([-_]|$)/i;

function hebrewVoices() {
  if (!('speechSynthesis' in window)) return [];
  return speechSynthesis.getVoices().filter(v => HEBREW_LANG.test(v.lang));
}

/* Chrome on Android populates the voice list lazily: getVoices() returns []
 * until the TTS engine is woken up. A silent utterance wakes it. */
async function ensureVoices(timeoutMs = 6000) {
  if (!('speechSynthesis' in window)) return [];
  if (speechSynthesis.getVoices().length) return speechSynthesis.getVoices();

  try {
    const poke = new SpeechSynthesisUtterance(' ');
    poke.volume = 0;
    speechSynthesis.speak(poke);
  } catch { /* ignore */ }

  await new Promise(res => {
    const t = setTimeout(res, timeoutMs);
    speechSynthesis.addEventListener('voiceschanged', () => { clearTimeout(t); res(); }, { once: true });
  });
  try { speechSynthesis.cancel(); } catch { /* ignore */ }
  return speechSynthesis.getVoices();
}

async function checkTts() {
  if (!('speechSynthesis' in window)) return setCheck('tts', false, 'אין speechSynthesis');
  const all = await ensureVoices();
  const voices = hebrewVoices();
  setCheck('tts', voices.length > 0,
    voices.length ? voices.map(v => `${v.name} (${v.lang})`).join(', ')
                  : `לא נמצא קול עברית (he/iw) מתוך ${all.length} קולות`);
}

async function speakHebrew() {
  if (!('speechSynthesis' in window)) return toast('אין speechSynthesis');
  await ensureVoices();
  const u = new SpeechSynthesisUtterance('שלום, אני ג׳רוויס. יש לך שלוש פגישות היום.');
  const v = hebrewVoices()[0];
  u.lang = v ? v.lang : 'he-IL';
  if (v) u.voice = v;
  u.onerror = (e) => setCheck('tts', false, 'שגיאה: ' + e.error);
  speechSynthesis.speak(u);
}

/* Chrome releases the screen wake lock every time the page is hidden, so
 * this must be re-acquired on every visibilitychange — otherwise the kiosk
 * screen dies the first time the page goes to the background and never
 * comes back. state.wakeLock MUST be nulled on release for the retry to fire. */
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    setCheck('wakelock', false, 'אין navigator.wakeLock בדפדפן הזה');
    return;
  }
  if (state.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    state.wakeLock = lock;
    state.wakeLockCount = (state.wakeLockCount || 0) + 1;
    lock.addEventListener('release', () => {
      state.wakeLock = null;
      setCheck('wakelock', null, `שוחרר (הדף ירד לרקע) — ינסה שוב כשיחזור. נתפס ${state.wakeLockCount} פעמים`);
    });
    setCheck('wakelock', true, `נתפס — המסך אמור להישאר דלוק (פעם ${state.wakeLockCount})`);
  } catch (e) {
    state.wakeLock = null;
    setCheck('wakelock', false, e.name + ': ' + e.message);
  }
}

async function checkWakeLock() {
  await acquireWakeLock();
}

async function checkPwa() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches ||
                     window.navigator.standalone === true;
  let sw = 'לא נתמך';
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      sw = reg.active ? 'פעיל' : (reg.installing ? 'מתקין' : 'רשום');
    } catch (e) {
      sw = 'נכשל: ' + e.message;
    }
  }
  setCheck('pwa', 'serviceWorker' in navigator && !String(sw).startsWith('נכשל'),
    `service worker: ${sw} · standalone: ${standalone ? 'כן' : 'לא (הוסף למסך הבית)'}`);
}

function testMic(id) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return setCheck(id, false, 'אין SpeechRecognition בדפדפן הזה');
  try {
    const r = new SR();
    state.recognition = r;
    r.lang = 'he-IL';
    r.interimResults = true;
    r.continuous = false;
    setCheck(id, null, 'מאזין… דבר עכשיו');
    let last = '';
    r.onresult = (e) => {
      last = Array.from(e.results).map(x => x[0].transcript).join(' ');
      setCheck(id, null, 'שומע: ' + last);
    };
    r.onerror = (e) => setCheck(id, false, 'שגיאה: ' + e.error +
      (e.error === 'not-allowed' ? ' — הרשאת מיקרופון נדחתה או נחסמה' : ''));
    r.onend = () => { if (last) setCheck(id, true, 'זוהה: ' + last); };
    r.start();
  } catch (e) {
    setCheck(id, false, e.message);
  }
}

/* Chrome launches intent: URLs only into activities that declare
 * CATEGORY_BROWSABLE, and only on a user gesture. The clock app's
 * SET_ALARM activity almost certainly is not browsable, so expect
 * this to fail — that failure is the finding that justifies the
 * command queue + automation app. */
function testIntent(id) {
  const [h, m] = ($('alarmTime').value || '07:30').split(':').map(Number);
  const url = 'intent://alarm/#Intent;action=android.intent.action.SET_ALARM;' +
              `i.android.intent.extra.alarm.HOUR=${h};` +
              `i.android.intent.extra.alarm.MINUTES=${m};` +
              'S.android.intent.extra.alarm.MESSAGE=JARVIS;' +
              'B.android.intent.extra.alarm.SKIP_UI=true;end';
  setCheck(id, null, 'מנסה לפתוח intent… אם שום דבר לא קורה — נכשל כצפוי');
  const before = Date.now();
  window.location.href = url;
  setTimeout(() => {
    if (Date.now() - before < 2500 && document.visibilityState === 'visible') {
      setCheck(id, false, 'לא נפתח כלום — צריך אפליקציית אוטומציה (כצפוי)');
    }
  }, 2000);
}

async function runAll() {
  for (const c of CHECKS) {
    if (c.auto && c.run) {
      setCheck(c.id, null, 'בודק…');
      try { await c.run(); } catch (e) { setCheck(c.id, false, e.message); }
    }
  }
  $('envLine').textContent = navigator.userAgent;
}

function buildReport() {
  const lines = ['JARVIS spike report', new Date().toISOString(), location.origin, navigator.userAgent, ''];
  CHECKS.forEach(c => {
    const r = results[c.id];
    lines.push(`[${r ? (r.ok === true ? 'PASS' : r.ok === false ? 'FAIL' : '....') : 'SKIP'}] ${c.label}`);
    if (r && r.detail) lines.push('        ' + r.detail);
  });
  return lines.join('\n');
}

/* ============================================================
 * BOOT
 * ============================================================ */
function setPill(el, connected) {
  el.textContent = connected ? 'מחובר' : 'לא מחובר';
  el.className = 'pill ' + (connected ? 'ok' : 'warn');
}

/* Take the previous mode's rows off the board at once.
 * render() overwrites every panel, but only when load() resolves. Between
 * showing #app and that round trip finishing, the rows still on screen are
 * whatever was rendered last - and after leaving demo mode the banner is
 * already hidden, so invented meetings would read as real. Blank first. */
function clearBoard() {
  state.data = null;
  $('digestLine').textContent = 'טוען…';
  $('digestNext').textContent = '';
  $('eventsCount').textContent = '';
  $('tasksCount').textContent = '';
  $('tasksSource').textContent = '';
  ['events', 'tasks', 'free', 'commands'].forEach((id) => { $(id).innerHTML = ''; });
}

function showSetup() {
  $('setup').hidden = false;
  $('app').hidden = true;
  $('setupUrl').value = localStorage.getItem(LS_URL) || '';
  $('setupToken').value = localStorage.getItem(LS_TOKEN) || '';
  // Never render a stored secret back into the field. "מחובר" is the only
  // confirmation needed, and a token on a wall-mounted screen is a liability.
  $('setupTodoist').value = '';
  $('setupTodoist').placeholder = hasTodoist() ? 'מחובר — הדבק טוקן חדש כדי להחליף' : '40 תווים';
  setPill($('setupTodoistState'), hasTodoist());
  setPill($('setupApiState'), hasApi());
}

function showApp() {
  clearBoard();
  $('setup').hidden = true;
  $('app').hidden = false;
  startClock();
  buildChecks();
  load();
  runAll();
}

function boot() {
  state.mock = localStorage.getItem(LS_MOCK) === '1';

  // Either source on its own is enough to show a useful board.
  if (!hasApi() && !hasTodoist() && !state.mock) { showSetup(); } else { showApp(); }

  $('setupSave').onclick = async () => {
    const url = $('setupUrl').value.trim();
    const token = $('setupToken').value.trim();
    if (!/^https:\/\/script\.google\.com\/.*\/exec$/.test(url)) {
      return ($('setupMsg').textContent = 'הכתובת צריכה להסתיים ב-/exec');
    }
    if (!token) return ($('setupMsg').textContent = 'חסר token');
    localStorage.setItem(LS_URL, url);
    localStorage.setItem(LS_TOKEN, token);
    localStorage.removeItem(LS_MOCK);
    state.mock = false;
    $('setupMsg').textContent = 'בודק…';
    try {
      const r = await api('ping');
      $('setupMsg').textContent = `מחובר · ${r.calendar || ''} · ${r.timezone || ''}`;
      setPill($('setupApiState'), true);
    } catch (e) {
      // Leave the values in place so a typo can be corrected rather than retyped.
      $('setupMsg').textContent = 'נכשל: ' + humanError(e);
      setPill($('setupApiState'), false);
    }
  };

  $('setupApiClear').onclick = () => {
    localStorage.removeItem(LS_URL);
    localStorage.removeItem(LS_TOKEN);
    $('setupMsg').textContent = 'נותק';
    showSetup();
  };

  /* The token is typed here by the user and stored on this device only.
   * It is verified with one real call before being called "connected":
   * a saved token that turns out to be wrong is how a wall quietly goes stale. */
  $('setupTodoistSave').onclick = async () => {
    const token = $('setupTodoist').value.trim();
    if (!token) return ($('setupTodoistMsg').textContent = 'הדבק טוקן');
    $('setupTodoistMsg').textContent = 'בודק מול Todoist…';
    try {
      await JarvisTodoist.ping(token);
      localStorage.setItem(LS_TODOIST, token);
      localStorage.removeItem(LS_MOCK);
      state.mock = false;
      $('setupTodoist').value = '';
      $('setupTodoistMsg').textContent = 'מחובר — המשימות ייקראו מ-Todoist';
      setPill($('setupTodoistState'), true);
    } catch (e) {
      $('setupTodoistMsg').textContent = 'נכשל: ' + humanError(e);
      setPill($('setupTodoistState'), hasTodoist());
    }
  };

  $('setupTodoistClear').onclick = () => {
    localStorage.removeItem(LS_TODOIST);
    $('setupTodoist').value = '';
    $('setupTodoistMsg').textContent = 'נותק';
    showSetup();
  };

  $('setupDone').onclick = () => {
    if (!hasApi() && !hasTodoist()) {
      return ($('setupTodoistMsg').textContent = 'חבר לפחות מקור אחד, או בחר מצב דמו');
    }
    showApp();
  };

  $('setupMock').onclick = () => {
    localStorage.setItem(LS_MOCK, '1');
    state.mock = true;
    showApp();
  };

  $('demoExit').onclick = () => {
    localStorage.removeItem(LS_MOCK);
    state.mock = false;
    $('demoBanner').hidden = true;
    clearBoard();
    if (!hasApi() && !hasTodoist()) showSetup(); else load();
  };

  $('settings').onclick = showSetup;
  $('refresh').onclick = load;
  $('runAll').onclick = runAll;
  $('copyReport').onclick = async () => {
    const txt = buildReport();
    $('report').hidden = false;
    $('report').textContent = txt;
    try { await navigator.clipboard.writeText(txt); toast('הדוח הועתק'); }
    catch { toast('הדוח מוצג למטה — העתק ידנית'); }
  };

  $('addForm').onsubmit = async (e) => {
    e.preventDefault();
    const title = $('addTitle').value.trim();
    if (!title) return;
    try {
      await addTask({
        title,
        priority: $('addPriority').value,
        dueDate: $('addDue').value || ''
      });
      $('addTitle').value = '';
      $('addDue').value = '';
      await load();
    } catch (err) { toast('שגיאה: ' + humanError(err)); }
  };

  $('alarmForm').onsubmit = async (e) => {
    e.preventDefault();
    const [hour, minutes] = $('alarmTime').value.split(':').map(Number);
    try {
      await api('enqueueCommand', {
        type: 'set_alarm',
        payload: { hour, minutes, message: $('alarmLabel').value || 'JARVIS' }
      });
      toast(`שעון מעורר ל-${$('alarmTime').value} נכנס לתור`);
      await load();   // show the real row, with the real status
    } catch (err) { toast('שגיאה: ' + err.message); }
  };

  // Refresh every 5 minutes, and whenever the kiosk comes back to the foreground.
  // One listener, registered once: it both reloads and re-takes the wake lock.
  setInterval(() => { if (document.visibilityState === 'visible') load(); }, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    load();
    acquireWakeLock();
  });
}

document.addEventListener('DOMContentLoaded', boot);
