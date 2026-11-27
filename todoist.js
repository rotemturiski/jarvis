/* JARVIS — Todoist client, running in the browser.
 *
 * Why this is not on the server: api.todoist.com/api/v1 returns
 * Access-Control-Allow-Origin for the calling origin and permits the
 * Authorization header, so the kiosk can read and write tasks with no
 * backend at all. Verified from Chrome on the Pixel 5 against
 * https://rotemturiski.github.io: GET /api/v1/tasks and
 * GET /api/v1/tasks/filter both returned a real 401 JSON body with a
 * bogus token, which means a wrong token is distinguishable from a dead
 * network. A Google Calendar ICS from the same page throws
 * "TypeError: Failed to fetch" — no CORS — which is why the calendar
 * still needs Apps Script.
 *
 * There is no v2 fallback. /rest/v2/* now answers 410 Gone, and its body
 * says so: "This endpoint is deprecated ... available under /api/v1/".
 * A fallback would only mask a 401 behind a 410.
 *
 * Tasks have exactly one owner. If a Todoist token is configured, Todoist
 * owns tasks; otherwise the Apps Script Sheet does. Never both.
 *
 * No DOM in this file, so test/todoist.test.mjs can run it in Node.
 */
(function (root) {
  'use strict';

  var API = 'https://api.todoist.com/api/v1';

  /* Everything open that could matter today: late, due today, or undated.
   * Anything due later is deliberately out — a wall display is about today. */
  var FILTER = 'overdue | today | no date';

  /* Todoist counts priority downwards: 4 is p1 (urgent) in the UI, 1 is p4. */
  var PRIORITY = { 4: 'urgent', 3: 'high', 2: 'normal', 1: 'low' };
  var TO_TODOIST_PRIORITY = { urgent: 4, high: 3, normal: 2, low: 1 };
  var PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };

  var PAGE_LIMIT = 200;
  var MAX_PAGES = 20;   // a bad cursor must not spin forever on a wall display

  function ymd(d) {
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  /* due.date is 'YYYY-MM-DD' for a date-only task, but a full local datetime
   * ('2026-11-27T14:00:00') once the task has a time on it. Comparing the raw
   * string against a 'YYYY-MM-DD' today would make every timed task look
   * overdue, so keep the date part only. */
  function dueDate(task) {
    var due = task && task.due;
    if (!due) return '';
    var raw = due.date || due.datetime || '';
    return String(raw).slice(0, 10);
  }

  function normalize(task, todayYmd) {
    var due = dueDate(task);
    return {
      id: String(task.id),
      title: String(task.content || ''),
      priority: PRIORITY[task.priority] || 'normal',
      due: due,
      isToday: !!due && due === todayYmd,
      isOverdue: !!due && due < todayYmd,
      source: 'todoist'
    };
  }

  /* Late first, then priority, then soonest due, undated last. Matches
   * sortTasks_ in Code.gs so the two task sources look identical on screen. */
  function sort(list) {
    list.sort(function (a, b) {
      if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
      var pa = PRIORITY_RANK[a.priority], pb = PRIORITY_RANK[b.priority];
      if (pa !== pb) return pa - pb;
      if (!!a.due !== !!b.due) return a.due ? -1 : 1;
      if (a.due !== b.due) return a.due < b.due ? -1 : 1;
      return a.title.localeCompare(b.title, 'he');
    });
    return list;
  }

  /* The task half of the digest. The calendar half (free windows, next
   * meeting) is computed server-side, where the events are. */
  function counts(tasks) {
    var overdueCount = 0, urgentCount = 0;
    tasks.forEach(function (t) {
      if (t.isOverdue) overdueCount++;
      if (t.priority === 'urgent' || t.priority === 'high' || t.isToday) urgentCount++;
    });
    return { overdueCount: overdueCount, urgentCount: urgentCount };
  }

  function request(token, path, options, fetchImpl) {
    var opts = options || {};
    var headers = { Authorization: 'Bearer ' + token };
    if (opts.body) headers['Content-Type'] = 'application/json';
    return fetchImpl(API + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      if (res.status === 401) throw new Error('todoist_unauthorized');
      if (res.status === 403) throw new Error('todoist_forbidden');
      if (res.status === 429) throw new Error('todoist_rate_limited');
      if (!res.ok) throw new Error('todoist_http_' + res.status);
      if (res.status === 204) return null;
      return res.text().then(function (text) {
        if (!text) return null;
        try { return JSON.parse(text); }
        catch (e) { throw new Error('todoist_bad_json'); }
      });
    });
  }

  /* v1 paginates with {results, next_cursor}. Without following the cursor a
   * long "no date" backlog is silently cut off, and the overdue count on the
   * wall would be quietly wrong — the one number that has to be right. */
  function fetchTasks(token, opts) {
    opts = opts || {};
    var fetchImpl = opts.fetch || root.fetch;
    var todayYmd = opts.todayYmd || ymd(opts.now ? new Date(opts.now) : new Date());
    var out = [];
    var pages = 0;

    function page(cursor) {
      var url = '/tasks/filter?query=' + encodeURIComponent(FILTER) +
        '&limit=' + PAGE_LIMIT +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      return request(token, url, null, fetchImpl).then(function (body) {
        var items = Array.isArray(body) ? body : ((body && (body.results || body.items)) || []);
        items.forEach(function (t) { out.push(normalize(t, todayYmd)); });
        var next = Array.isArray(body) ? null : (body && body.next_cursor) || null;
        pages++;
        if (next && pages < MAX_PAGES) return page(next);
        return sort(out);
      });
    }
    return page(null);
  }

  function addTask(token, task, opts) {
    opts = opts || {};
    var body = { content: String(task.title || '').trim() };
    if (!body.content) return Promise.reject(new Error('empty_title'));
    body.priority = TO_TODOIST_PRIORITY[task.priority] || 2;
    if (task.dueDate) body.due_date = task.dueDate;   // 'YYYY-MM-DD'
    return request(token, '/tasks', { method: 'POST', body: body }, opts.fetch || root.fetch)
      .then(function (created) {
        return { ok: true, id: String((created && created.id) || ''), source: 'todoist' };
      });
  }

  function completeTask(token, id, opts) {
    opts = opts || {};
    return request(token, '/tasks/' + encodeURIComponent(id) + '/close',
      { method: 'POST' }, opts.fetch || root.fetch)
      .then(function () { return { ok: true, id: String(id), source: 'todoist' }; });
  }

  /* One round trip to prove the token works, used by the setup screen and the
   * diagnostics panel. Returns the open-task count, never the token. */
  function ping(token, opts) {
    opts = opts || {};
    return request(token, '/tasks/filter?query=' + encodeURIComponent(FILTER) + '&limit=1',
      null, opts.fetch || root.fetch)
      .then(function (body) {
        var items = Array.isArray(body) ? body : ((body && (body.results || body.items)) || []);
        return { ok: true, sample: items.length };
      });
  }

  root.JarvisTodoist = {
    API: API,
    FILTER: FILTER,
    PRIORITY: PRIORITY,
    TO_TODOIST_PRIORITY: TO_TODOIST_PRIORITY,
    ymd: ymd,
    dueDate: dueDate,
    normalize: normalize,
    sort: sort,
    counts: counts,
    fetchTasks: fetchTasks,
    addTask: addTask,
    completeTask: completeTask,
    ping: ping
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
