/**
 * JARVIS 0.1 - Spike Backend
 * ---------------------------------------------------------------
 * Apps Script Web App that serves a JSON API to a static frontend
 * hosted on a different origin (e.g. GitHub Pages).
 *
 * Design notes (these are deliberate, do not "simplify" them away):
 *
 * 1. Everything goes through POST with Content-Type: text/plain.
 *    Apps Script web apps answer with a 302 to googleusercontent.com,
 *    which breaks CORS preflight. text/plain is a "simple request",
 *    so the browser never sends a preflight. The body is still JSON.
 *
 * 2. Auth is a token INSIDE the body, not an Authorization header.
 *    doPost(e) exposes only e.parameter / e.queryString / e.postData -
 *    there is no way to read request headers in Apps Script. A custom
 *    header would also re-introduce the preflight from note 1.
 *
 * 3. Every response is HTTP 200. Failures come back as
 *    { ok: false, error: "..." }. Apps Script cannot set status codes
 *    on ContentService output.
 *
 * 4. doGet mirrors doPost for the few actions the on-device automation
 *    app needs, because some automation apps can only do a plain GET.
 *    The token then travels in the query string, which is weaker.
 *    Prefer POST wherever the client supports it.
 *
 * Deploy as: Execute as = Me, Who has access = Anyone.
 * ("Anyone with a Google account" redirects to a login page and breaks CORS.)
 */

var SH_TASKS      = 'Tasks';
var SH_COMMANDS   = 'Commands';
var SH_ACTIVITY   = 'Activity';
var SH_CATEGORIES = 'Categories';

var PROP_TOKEN = 'JARVIS_TOKEN';

/* Comma-separated calendar IDs (usually just your main gmail address).
 * Empty = the script owner's default calendar.
 * This matters: if you deploy under a DEDICATED Google account as the PRD
 * suggests, getDefaultCalendar() is that account's own empty calendar, and
 * the dashboard shows nothing. Sharing a calendar does not make it default. */
var PROP_CALENDARS = 'JARVIS_CALENDAR_IDS';

/* Where tasks live: 'sheet' (default) or 'todoist'.
 * Todoist is the better store once you already use it: real mobile app,
 * notifications, offline, natural-language dates, and your existing data.
 * The Sheet still holds the command queue and the activity log either way. */
var PROP_TASK_SOURCE = 'JARVIS_TASK_SOURCE';
var PROP_TODOIST_TOKEN = 'JARVIS_TODOIST_TOKEN';

/** Window inside which "free time" is worth reporting. */
var DAY_START_HOUR = 8;
var DAY_END_HOUR   = 23;
var MIN_FREE_WINDOW_MIN = 30;

/* ============================================================
 * ONE-TIME SETUP - run this from the editor, then read the log.
 * ============================================================ */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('No bound spreadsheet. Create the Apps Script project from Extensions > Apps Script inside the Sheet.');
  }

  ensureSheet_(ss, SH_TASKS,
    ['ID', 'Title', 'Category', 'Priority', 'DueDate', 'Status', 'CreatedAt', 'CompletedAt']);
  ensureSheet_(ss, SH_COMMANDS,
    ['ID', 'Type', 'Payload', 'Status', 'CreatedAt', 'ClaimedAt', 'DoneAt', 'Result']);
  ensureSheet_(ss, SH_ACTIVITY,
    ['Timestamp', 'Action', 'Description']);
  var cats = ensureSheet_(ss, SH_CATEGORIES,
    ['ID', 'Name', 'Color']);

  if (cats.getLastRow() < 2) {
    cats.getRange(2, 1, 5, 3).setValues([
      ['work',     'Work',              '#22d3ee'],
      ['studies',  'Studies',           '#a78bfa'],
      ['sabres',   'Sabres',            '#f472b6'],
      ['projects', 'Personal Projects', '#34d399'],
      ['personal', 'Personal',          '#fbbf24']
    ]);
  }

  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty(PROP_TOKEN);
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '');
    props.setProperty(PROP_TOKEN, token);
  }

  // Touch the calendar so the OAuth consent prompt covers it now
  // rather than on the first real request from the phone.
  var scriptTz = Session.getScriptTimeZone();
  var sheetTz = ss.getSpreadsheetTimeZone();

  Logger.log('================ JARVIS SETUP OK ================');
  Logger.log('Spreadsheet : ' + ss.getName());
  Logger.log('Script TZ   : ' + scriptTz);
  Logger.log('Sheet TZ    : ' + sheetTz);
  if (scriptTz !== sheetTz) {
    Logger.log('  !! TIMEZONE MISMATCH. Dates will be off by hours or a day.');
    Logger.log('  !! Fix: Project Settings > Time zone, and File > Settings in the Sheet.');
  }
  Logger.log('TOKEN       : ' + token);
  Logger.log('');
  Logger.log('-- Calendars visible to THIS account --');
  CalendarApp.getAllCalendars().forEach(function (c) {
    Logger.log('   ' + (c.getId() === CalendarApp.getDefaultCalendar().getId() ? '[default] ' : '          ') +
               c.getName() + '  ->  ' + c.getId());
  });
  var configured = props.getProperty(PROP_CALENDARS);
  Logger.log('CALENDAR_IDS property: ' + (configured || '(empty - using default calendar)'));
  Logger.log('  If the dashboard shows no events, set this property to the');
  Logger.log('  calendar ID you actually use, via setCalendars("you@gmail.com").');
  Logger.log('');
  Logger.log('Next: Deploy > New deployment > Web app');
  Logger.log('      Execute as = Me,  Who has access = Anyone');
  Logger.log('================================================');
  return token;
}

/**
 * Point the dashboard at one or more calendars.
 * Pass a comma-separated string, or nothing to go back to the default.
 * The calendar must already be visible in THIS account's Calendar - sharing
 * it is not enough on its own; add it in the Calendar UI first, otherwise
 * getCalendarById returns null.
 */
function setCalendars(ids) {
  var props = PropertiesService.getScriptProperties();
  if (!ids) {
    props.deleteProperty(PROP_CALENDARS);
    Logger.log('Cleared - using the default calendar.');
    return;
  }
  props.setProperty(PROP_CALENDARS, String(ids));
  getCalendars_().forEach(function (c) { Logger.log('OK: ' + c.getName() + ' -> ' + c.getId()); });
}

/** Prints the token again without changing anything. */
function showToken() {
  var t = PropertiesService.getScriptProperties().getProperty(PROP_TOKEN);
  Logger.log(t ? ('TOKEN: ' + t) : 'No token yet - run setup() first.');
  return t;
}

/** Invalidates the old token and issues a new one. */
function rotateToken() {
  var token = Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty(PROP_TOKEN, token);
  Logger.log('NEW TOKEN: ' + token);
  return token;
}

/* ============================================================
 * HTTP ENTRY POINTS
 * ============================================================ */
function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  return handle_(req);
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!p.action) {
    return json_({
      ok: true,
      service: 'jarvis-spike',
      hint: 'POST JSON {token, action, ...} with Content-Type: text/plain'
    });
  }
  var req = { token: p.token, action: p.action };
  // Allow a few scalar params through for the automation app.
  ['id', 'type', 'payload', 'result', 'title', 'category', 'priority', 'dueDate'].forEach(function (k) {
    if (p[k] !== undefined) req[k] = p[k];
  });
  return handle_(req);
}

function handle_(req) {
  var expected = PropertiesService.getScriptProperties().getProperty(PROP_TOKEN);
  if (!expected) return json_({ ok: false, error: 'not_set_up' });
  if (!req || req.token !== expected) return json_({ ok: false, error: 'unauthorized' });

  try {
    switch (req.action) {
      case 'ping':            return json_(actionPing_());
      case 'today':           return json_(actionToday_());
      case 'addTask':         return json_(actionAddTask_(req));
      case 'completeTask':    return json_(actionCompleteTask_(req));
      case 'enqueueCommand':  return json_(actionEnqueueCommand_(req));
      case 'claimCommands':   return json_(actionClaimCommands_());
      case 'claimNext':       return json_(actionClaimNext_());
      case 'ackCommand':      return json_(actionAckCommand_(req));
      default:
        return json_({ ok: false, error: 'unknown_action: ' + req.action });
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ============================================================
 * ACTIONS
 * ============================================================ */
function actionPing_() {
  var tz = Session.getScriptTimeZone();
  var names = getCalendars_().map(function (c) { return c.getName(); });
  return {
    ok: true,
    now: new Date().toISOString(),
    localTime: Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'),
    timezone: tz,
    sheetTimezone: SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(),
    calendar: names.join(', ') || '(none)',
    calendarCount: names.length,
    taskSource: taskSource_()
  };
}

/**
 * The calendars the dashboard reads. Falls back to the default calendar,
 * which under a dedicated account is usually empty - see PROP_CALENDARS.
 */
function getCalendars_() {
  var raw = PropertiesService.getScriptProperties().getProperty(PROP_CALENDARS);
  if (!raw) return [CalendarApp.getDefaultCalendar()];
  var out = [];
  String(raw).split(',').forEach(function (id) {
    id = id.trim();
    if (!id) return;
    var c = CalendarApp.getCalendarById(id);
    if (c) out.push(c);
    else Logger.log('Calendar not found (add it in this account first): ' + id);
  });
  return out.length ? out : [CalendarApp.getDefaultCalendar()];
}

/**
 * The whole dashboard in one round trip: today's events, open tasks,
 * overdue tasks, free windows, and the one-line digest.
 * Cached for 60s so a kiosk that refreshes often stays cheap.
 */
function actionToday_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('today');
  if (hit) {
    var parsed = JSON.parse(hit);
    parsed.cached = true;
    return parsed;
  }

  var tz = Session.getScriptTimeZone();
  var now = new Date();
  var events = readTodayEvents_(tz, now);
  var tasks = readTasks_(tz, now);
  var free = computeFreeWindows_(events, now, tz);

  var out = {
    ok: true,
    cached: false,
    generatedAt: now.toISOString(),
    timezone: tz,
    today: Utilities.formatDate(now, tz, 'yyyy-MM-dd'),
    taskSource: taskSource_(),
    events: events,
    tasks: tasks.open,
    overdue: tasks.overdue,
    freeWindows: free,
    commands: readRecentCommands_(tz),
    digest: buildDigest_(events, tasks, free, now, tz)
  };

  cache.put('today', JSON.stringify(out), 60);
  return out;
}

/** Last few commands, so the UI can show whether the phone actually took them. */
function readRecentCommands_(tz) {
  var sh = sheet_(SH_COMMANDS);
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  var take = Math.min(n, 5);
  var rows = sh.getRange(n - take + 2, 1, take, 8).getValues();
  return rows.reverse().map(function (r) {
    var payload = r[2];
    try { payload = JSON.parse(payload); } catch (e) { /* keep string */ }
    return {
      id: String(r[0]),
      type: String(r[1]),
      payload: payload,
      status: String(r[3] || 'pending'),
      createdAt: r[4] instanceof Date ? Utilities.formatDate(r[4], tz, 'HH:mm') : '',
      doneAt: r[6] instanceof Date ? Utilities.formatDate(r[6], tz, 'HH:mm') : '',
      result: String(r[7] || '')
    };
  });
}

function readTodayEvents_(tz, now) {
  var raw = [];
  getCalendars_().forEach(function (cal) {
    try {
      raw = raw.concat(cal.getEventsForDay(now));
    } catch (e) {
      Logger.log('Calendar read failed: ' + cal.getId() + ' - ' + e.message);
    }
  });
  return raw.map(function (ev) {
    var allDay = ev.isAllDayEvent();
    var s = ev.getStartTime();
    var en = ev.getEndTime();
    return {
      id: ev.getId(),
      title: ev.getTitle(),
      allDay: allDay,
      start: s.toISOString(),
      end: en.toISOString(),
      startLabel: allDay ? ALL_DAY_LABEL : Utilities.formatDate(s, tz, 'HH:mm'),
      endLabel: allDay ? '' : Utilities.formatDate(en, tz, 'HH:mm'),
      location: ev.getLocation() || '',
      isNext: !allDay && en.getTime() > now.getTime()
    };
  }).sort(function (a, b) {
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    return new Date(a.start) - new Date(b.start);
  });
}

/* ------------------------------------------------------------
 * TASK SOURCE - Sheet or Todoist, same shape out either way.
 * ------------------------------------------------------------ */
function taskSource_() {
  return (PropertiesService.getScriptProperties().getProperty(PROP_TASK_SOURCE) || 'sheet').toLowerCase();
}

function readTasks_(tz, now) {
  return taskSource_() === 'todoist'
    ? readTasksTodoist_(tz, now)
    : readTasksSheet_(tz, now);
}

/* ===================== TODOIST =====================
 * Todoist moved filtered queries to a dedicated endpoint on the v1 API:
 *   GET /api/v1/tasks/filter?query=...
 * The older REST v2 took ?filter= on /rest/v2/tasks. Which one your token
 * serves can change under you, so this tries v1 and falls back to v2, and
 * normalises both response shapes (v1 wraps in {results:[...]}).
 * Priority in Todoist is 4=p1(urgent) .. 1=p4(low).
 * ==================================================== */
var TODOIST_V1 = 'https://api.todoist.com/api/v1';
var TODOIST_V2 = 'https://api.todoist.com/rest/v2';

function todoistToken_() {
  var t = PropertiesService.getScriptProperties().getProperty(PROP_TODOIST_TOKEN);
  if (!t) throw new Error('No Todoist token. Run setTodoist("<token>") from the editor.');
  return t;
}

function todoistFetch_(url, options) {
  var opts = options || {};
  opts.headers = { Authorization: 'Bearer ' + todoistToken_() };
  opts.muteHttpExceptions = true;
  var res = UrlFetchApp.fetch(url, opts);
  var code = res.getResponseCode();
  var body = res.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error('Todoist HTTP ' + code + ': ' + body.slice(0, 200));
  }
  if (!body) return null;
  try { return JSON.parse(body); } catch (e) { return body; }
}

/** Both API versions, normalised to a plain array. */
function todoistQuery_(filterQuery) {
  var payload;
  try {
    payload = todoistFetch_(TODOIST_V1 + '/tasks/filter?query=' + encodeURIComponent(filterQuery));
  } catch (e) {
    Logger.log('Todoist v1 failed (' + e.message + '), trying v2');
    payload = todoistFetch_(TODOIST_V2 + '/tasks?filter=' + encodeURIComponent(filterQuery));
  }
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.results)) return payload.results;
  return [];
}

var TODOIST_PRIORITY = { 4: 'urgent', 3: 'high', 2: 'normal', 1: 'low' };

function readTasksTodoist_(tz, now) {
  // "overdue | today | no date" in one query: everything that should be on
  // the dashboard. Todoist supports one filter string per request.
  var raw = todoistQuery_('overdue | today | no date');
  var todayKey = Utilities.formatDate(now, tz, 'yyyy-MM-dd');

  var open = [];
  var overdue = [];
  raw.forEach(function (t) {
    if (t.is_completed || t.checked) return;
    var dueKey = '';
    if (t.due) dueKey = String(t.due.date || '').slice(0, 10);

    var task = {
      id: String(t.id),
      title: String(t.content || ''),
      category: String(t.project_id || ''),
      priority: TODOIST_PRIORITY[t.priority] || 'normal',
      due: dueKey,
      status: 'open',
      isToday: !!dueKey && dueKey === todayKey,
      isOverdue: !!dueKey && dueKey < todayKey,
      url: t.url || ''
    };
    open.push(task);
    if (task.isOverdue) overdue.push(task);
  });

  sortTasks_(open);
  return { open: open, overdue: overdue };
}

function addTaskTodoist_(req) {
  var body = { content: String(req.title) };
  if (req.dueDate) body.due_date = String(req.dueDate).slice(0, 10);
  var pr = { urgent: 4, high: 3, normal: 2, low: 1 }[String(req.priority || 'normal')];
  if (pr) body.priority = pr;

  var opts = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body)
  };
  var created;
  try {
    created = todoistFetch_(TODOIST_V1 + '/tasks', opts);
  } catch (e) {
    created = todoistFetch_(TODOIST_V2 + '/tasks', opts);
  }
  return { ok: true, id: String((created && created.id) || ''), title: body.content, source: 'todoist' };
}

function completeTaskTodoist_(id) {
  try {
    todoistFetch_(TODOIST_V1 + '/tasks/' + encodeURIComponent(id) + '/close', { method: 'post' });
  } catch (e) {
    todoistFetch_(TODOIST_V2 + '/tasks/' + encodeURIComponent(id) + '/close', { method: 'post' });
  }
  return { ok: true, id: id, source: 'todoist' };
}

/** Store the Todoist token and switch the dashboard over to it. */
function setTodoist(token) {
  var props = PropertiesService.getScriptProperties();
  if (!token) {
    props.deleteProperty(PROP_TODOIST_TOKEN);
    props.setProperty(PROP_TASK_SOURCE, 'sheet');
    Logger.log('Todoist disconnected. Tasks come from the Sheet again.');
    return;
  }
  props.setProperty(PROP_TODOIST_TOKEN, String(token).trim());
  props.setProperty(PROP_TASK_SOURCE, 'todoist');

  var tz = Session.getScriptTimeZone();
  var res = readTasksTodoist_(tz, new Date());
  Logger.log('Todoist connected. ' + res.open.length + ' open tasks, ' + res.overdue.length + ' overdue.');
  res.open.slice(0, 10).forEach(function (t) {
    Logger.log('   [' + t.priority + '] ' + t.title + (t.due ? '  (' + t.due + ')' : ''));
  });
  CacheService.getScriptCache().remove('today');
}

/** Go back to the Sheet as the task store. */
function useSheetTasks() {
  PropertiesService.getScriptProperties().setProperty(PROP_TASK_SOURCE, 'sheet');
  CacheService.getScriptCache().remove('today');
  Logger.log('Tasks now come from the Sheet.');
}

/* ===================== SHEET ===================== */
function readTasksSheet_(tz, now) {
  var sh = sheet_(SH_TASKS);
  var open = [];
  var overdue = [];
  if (sh.getLastRow() < 2) return { open: open, overdue: overdue };

  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 8).getValues();
  var todayKey = Utilities.formatDate(now, tz, 'yyyy-MM-dd');

  rows.forEach(function (r) {
    if (!r[0]) return;
    var status = String(r[5] || 'open').toLowerCase();
    if (status === 'done') return;

    var dueKey = '';
    if (r[4] instanceof Date) {
      dueKey = Utilities.formatDate(r[4], tz, 'yyyy-MM-dd');
    } else if (r[4]) {
      dueKey = String(r[4]).slice(0, 10);
    }

    var task = {
      id: String(r[0]),
      title: String(r[1] || ''),
      category: String(r[2] || ''),
      priority: String(r[3] || 'normal'),
      due: dueKey,
      status: status,
      isToday: !!dueKey && dueKey === todayKey,
      isOverdue: !!dueKey && dueKey < todayKey
    };
    open.push(task);
    if (task.isOverdue) overdue.push(task);
  });

  sortTasks_(open);
  return { open: open, overdue: overdue };
}

/** Overdue first, then priority, then due date. Shared by both sources. */
function sortTasks_(list) {
  var rank = { urgent: 0, high: 1, normal: 2, low: 3 };
  list.sort(function (a, b) {
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    var ra = rank[a.priority] === undefined ? 2 : rank[a.priority];
    var rb = rank[b.priority] === undefined ? 2 : rank[b.priority];
    if (ra !== rb) return ra - rb;
    return (a.due || '9999') < (b.due || '9999') ? -1 : 1;
  });
  return list;
}

/**
 * Gaps between timed events, from max(now, DAY_START) to DAY_END.
 * Deterministic, no AI. This is the "Intelligence" line the PRD
 * parked in Phase 4 - it belongs in the MVP.
 */
function computeFreeWindows_(events, now, tz) {
  var dayStart = new Date(now.getTime());
  dayStart.setHours(DAY_START_HOUR, 0, 0, 0);
  var dayEnd = new Date(now.getTime());
  dayEnd.setHours(DAY_END_HOUR, 0, 0, 0);

  var cursor = new Date(Math.max(now.getTime(), dayStart.getTime()));
  if (cursor.getTime() >= dayEnd.getTime()) return [];

  var busy = events
    .filter(function (e) { return !e.allDay; })
    .map(function (e) { return { s: new Date(e.start), e: new Date(e.end) }; })
    .sort(function (a, b) { return a.s - b.s; });

  // Merge overlaps so back-to-back meetings do not fake a gap.
  var merged = [];
  busy.forEach(function (b) {
    var last = merged[merged.length - 1];
    if (last && b.s.getTime() <= last.e.getTime()) {
      if (b.e.getTime() > last.e.getTime()) last.e = b.e;
    } else {
      merged.push({ s: new Date(b.s), e: new Date(b.e) });
    }
  });

  var out = [];
  merged.forEach(function (b) {
    if (b.e.getTime() <= cursor.getTime()) return;
    if (b.s.getTime() > cursor.getTime()) {
      pushWindow_(out, cursor, new Date(Math.min(b.s.getTime(), dayEnd.getTime())), tz);
    }
    if (b.e.getTime() > cursor.getTime()) cursor = new Date(b.e.getTime());
  });
  if (cursor.getTime() < dayEnd.getTime()) pushWindow_(out, cursor, dayEnd, tz);

  return out;
}

function pushWindow_(out, from, to, tz) {
  var minutes = Math.floor((to.getTime() - from.getTime()) / 60000);
  if (minutes < MIN_FREE_WINDOW_MIN) return;
  out.push({
    start: from.toISOString(),
    end: to.toISOString(),
    minutes: minutes,
    label: Utilities.formatDate(from, tz, 'HH:mm') + '-' + Utilities.formatDate(to, tz, 'HH:mm')
  });
}

function buildDigest_(events, tasks, free, now, tz) {
  var timed = events.filter(function (e) { return !e.allDay; });
  var next = timed.filter(function (e) { return new Date(e.end).getTime() > now.getTime(); })[0] || null;
  var urgent = tasks.open.filter(function (t) {
    return t.priority === 'urgent' || t.priority === 'high' || t.isToday;
  });
  var longest = free.slice().sort(function (a, b) { return b.minutes - a.minutes; })[0] || null;

  // The digest LINE is composed on the client so all Hebrew copy lives
  // in one place. The server returns the numbers it is built from.
  return {
    eventCount: timed.length,
    urgentCount: urgent.length,
    overdueCount: tasks.overdue.length,
    openCount: tasks.open.length,
    next: next ? { title: next.title, startLabel: next.startLabel, start: next.start } : null,
    longestFree: longest
  };
}

function actionAddTask_(req) {
  var title = String(req.title || '').trim();
  if (!title) return { ok: false, error: 'title_required' };

  if (taskSource_() === 'todoist') {
    var out = addTaskTodoist_({ title: title, dueDate: req.dueDate, priority: req.priority });
    log_('addTask(todoist)', title);
    CacheService.getScriptCache().remove('today');
    return out;
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(SH_TASKS);
    var id = Utilities.getUuid();
    var due = '';
    if (req.dueDate) {
      var d = parseDate_(req.dueDate);
      if (d) due = d;
    }
    sh.appendRow([
      id,
      title,
      String(req.category || 'personal'),
      String(req.priority || 'normal'),
      due,
      'open',
      new Date(),
      ''
    ]);
    log_('addTask', title);
    CacheService.getScriptCache().remove('today');
    return { ok: true, id: id, title: title };
  } finally {
    lock.releaseLock();
  }
}

function actionCompleteTask_(req) {
  var id = String(req.id || '');
  if (!id) return { ok: false, error: 'id_required' };

  if (taskSource_() === 'todoist') {
    var out = completeTaskTodoist_(id);
    log_('completeTask(todoist)', id);
    CacheService.getScriptCache().remove('today');
    return out;
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(SH_TASKS);
    var n = sh.getLastRow() - 1;
    if (n < 1) return { ok: false, error: 'not_found' };
    var ids = sh.getRange(2, 1, n, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === id) {
        sh.getRange(i + 2, 6).setValue('done');
        sh.getRange(i + 2, 8).setValue(new Date());
        log_('completeTask', id);
        CacheService.getScriptCache().remove('today');
        return { ok: true, id: id };
      }
    }
    return { ok: false, error: 'not_found' };
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------
 * COMMAND QUEUE - the "remote control the Pixel" mechanism.
 *
 * Any device enqueues a command. An automation app on the Pixel
 * (MacroDroid / Tasker / Automate) polls claimCommands, performs
 * the native Android action, then calls ackCommand.
 *
 * The web page itself CANNOT set an Android alarm. Chrome only
 * launches intent: URLs into activities that declare
 * CATEGORY_BROWSABLE, and only on a real user gesture - so a
 * background poll can never do it. The actuator app is the answer.
 * ------------------------------------------------------------ */
function actionEnqueueCommand_(req) {
  var type = String(req.type || '').trim();
  if (!type) return { ok: false, error: 'type_required' };

  var payload = req.payload;
  if (typeof payload !== 'string') payload = JSON.stringify(payload || {});

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var id = Utilities.getUuid();
    sheet_(SH_COMMANDS).appendRow([id, type, payload, 'pending', new Date(), '', '', '']);
    log_('enqueueCommand', type + ' ' + payload);
    CacheService.getScriptCache().remove('today');
    return { ok: true, id: id, type: type, payload: payload };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Claims exactly ONE command and returns it as FLAT scalar fields.
 *
 * This exists for automation apps (MacroDroid / Tasker / Automate) whose
 * free tiers make looping over a JSON array and digging into a nested
 * payload painful or impossible. One command per poll is plenty at a
 * 1-2 minute interval.
 *
 *   {ok:true, none:true}                                  nothing to do
 *   {ok:true, id, type, hour, minutes, message, raw}       one command
 */
function actionClaimNext_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(SH_COMMANDS);
    var n = sh.getLastRow() - 1;
    if (n < 1) return { ok: true, none: true };

    var rows = sh.getRange(2, 1, n, 4).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][3]).toLowerCase() !== 'pending') continue;

      sh.getRange(i + 2, 4).setValue('claimed');
      sh.getRange(i + 2, 6).setValue(new Date());
      CacheService.getScriptCache().remove('today');

      var payload = {};
      try { payload = JSON.parse(rows[i][2]) || {}; } catch (e) { payload = {}; }

      return {
        ok: true,
        none: false,
        id: String(rows[i][0]),
        type: String(rows[i][1]),
        hour: payload.hour === undefined ? '' : payload.hour,
        minutes: payload.minutes === undefined ? '' : payload.minutes,
        message: payload.message === undefined ? '' : String(payload.message),
        raw: String(rows[i][2])
      };
    }
    return { ok: true, none: true };
  } finally {
    lock.releaseLock();
  }
}

/** Returns pending commands and marks them claimed, so two pollers cannot double-fire. */
function actionClaimCommands_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(SH_COMMANDS);
    var n = sh.getLastRow() - 1;
    if (n < 1) return { ok: true, commands: [] };

    var rows = sh.getRange(2, 1, n, 8).getValues();
    var out = [];
    var nowTs = new Date();
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][3]).toLowerCase() !== 'pending') continue;
      sh.getRange(i + 2, 4).setValue('claimed');
      sh.getRange(i + 2, 6).setValue(nowTs);
      var payload = rows[i][2];
      var parsed = payload;
      try { parsed = JSON.parse(payload); } catch (e) { /* leave as string */ }
      out.push({ id: String(rows[i][0]), type: String(rows[i][1]), payload: parsed });
    }
    if (out.length) CacheService.getScriptCache().remove('today');
    return { ok: true, commands: out };
  } finally {
    lock.releaseLock();
  }
}

function actionAckCommand_(req) {
  var id = String(req.id || '');
  if (!id) return { ok: false, error: 'id_required' };

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_(SH_COMMANDS);
    var n = sh.getLastRow() - 1;
    if (n < 1) return { ok: false, error: 'not_found' };
    var ids = sh.getRange(2, 1, n, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === id) {
        sh.getRange(i + 2, 4).setValue('done');
        sh.getRange(i + 2, 7).setValue(new Date());
        sh.getRange(i + 2, 8).setValue(String(req.result || 'ok'));
        log_('ackCommand', id + ' ' + String(req.result || 'ok'));
        CacheService.getScriptCache().remove('today');
        return { ok: true, id: id };
      }
    }
    return { ok: false, error: 'not_found' };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * HELPERS
 * ============================================================ */
var ALL_DAY_LABEL = 'כל היום'; // "all day" in Hebrew

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('Missing sheet "' + name + '". Run setup() first.');
  return sh;
}

function ensureSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function parseDate_(v) {
  if (v instanceof Date) return v;
  var s = String(v).trim();
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function log_(action, description) {
  try {
    sheet_(SH_ACTIVITY).appendRow([new Date(), action, String(description || '').slice(0, 500)]);
  } catch (e) { /* never let logging break a request */ }
}

/* ============================================================
 * SELF-TEST - run from the editor to exercise the API without
 * a browser. Writes a task and a command, then cleans up.
 * ============================================================ */
function selfTest() {
  var token = PropertiesService.getScriptProperties().getProperty(PROP_TOKEN);
  if (!token) throw new Error('Run setup() first.');

  var ping = JSON.parse(doPost(mockPost_({ token: token, action: 'ping' })).getContent());
  Logger.log('ping    -> ' + JSON.stringify(ping));

  var add = JSON.parse(doPost(mockPost_({
    token: token, action: 'addTask',
    title: 'selfTest task', category: 'personal', priority: 'low'
  })).getContent());
  Logger.log('addTask -> ' + JSON.stringify(add));

  var today = JSON.parse(doPost(mockPost_({ token: token, action: 'today' })).getContent());
  Logger.log('today   -> events=' + today.events.length +
             ' openTasks=' + today.tasks.length +
             ' overdue=' + today.overdue.length +
             ' freeWindows=' + today.freeWindows.length);

  var cmd = JSON.parse(doPost(mockPost_({
    token: token, action: 'enqueueCommand',
    type: 'set_alarm', payload: { hour: 7, minutes: 30, message: 'selfTest' }
  })).getContent());
  Logger.log('enqueue -> ' + JSON.stringify(cmd));

  var claim = JSON.parse(doPost(mockPost_({ token: token, action: 'claimCommands' })).getContent());
  Logger.log('claim   -> ' + JSON.stringify(claim));

  if (claim.commands && claim.commands.length) {
    claim.commands.forEach(function (c) {
      doPost(mockPost_({ token: token, action: 'ackCommand', id: c.id, result: 'selfTest' }));
    });
  }
  if (add.id) {
    doPost(mockPost_({ token: token, action: 'completeTask', id: add.id }));
  }

  var bad = JSON.parse(doPost(mockPost_({ token: 'wrong', action: 'ping' })).getContent());
  Logger.log('auth    -> ' + JSON.stringify(bad) + '  (must be unauthorized)');

  Logger.log('selfTest finished. Check the Tasks / Commands / Activity tabs.');
}

function mockPost_(obj) {
  return { postData: { contents: JSON.stringify(obj) } };
}
