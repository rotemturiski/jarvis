/* Exercise todoist.js in Node with a stubbed fetch.
   The cases that matter are the ones that would be silently wrong on a wall:
   a timed due date read as overdue, and a paginated backlog cut short. */
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../todoist.js', import.meta.url), 'utf8');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const T = sandbox.JarvisTodoist;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

const TODAY = '2026-11-27';

/* A fetch stub that replays canned pages and records what was asked for. */
function stubFetch(pages) {
  const calls = [];
  let i = 0;
  return {
    calls,
    fetch(url, options) {
      calls.push({ url, options });
      const page = pages[Math.min(i++, pages.length - 1)];
      if (typeof page.status === 'number' && page.status !== 200) {
        return Promise.resolve({ ok: false, status: page.status, text: () => Promise.resolve('{"error":"x"}') });
      }
      return Promise.resolve({
        ok: true, status: 200,
        text: () => Promise.resolve(JSON.stringify(page.body))
      });
    }
  };
}

console.log('\n--- dueDate: date-only vs timed ---');
{
  check('plain date passes through',
    T.dueDate({ due: { date: '2026-11-27' } }) === '2026-11-27');
  // The bug this guards: '2026-11-27T14:00:00' > '2026-11-27' as a string,
  // so a naive compare marks every timed task due today as NOT today.
  check('timed due date keeps only the date part',
    T.dueDate({ due: { date: '2026-11-27T14:00:00' } }) === '2026-11-27',
    T.dueDate({ due: { date: '2026-11-27T14:00:00' } }));
  check('datetime field is read when date is absent',
    T.dueDate({ due: { datetime: '2026-11-27T12:00:00Z' } }) === '2026-11-27');
  check('no due date is empty, not undefined',
    T.dueDate({}) === '' && T.dueDate({ due: null }) === '');

  /* The API documents three shapes, and the third is a trap:
   *   YYYY-MM-DD / YYYY-MM-DDTHH:MM:SS (floating, user's own timezone)
   *   YYYY-MM-DDTHH:MM:SSZ             "stored in UTC"
   * Truncating the UTC form to ten characters dates a 23:00Z task to the
   * previous day anywhere east of Greenwich, and the wall then calls a task
   * due tonight overdue. */
  const lateUtc = '2026-11-27T23:00:00Z';
  const localDay = T.ymd(new Date(lateUtc));
  check('a UTC timestamp converts to the local date, not the UTC one',
    T.dueDate({ due: { date: lateUtc } }) === localDay,
    `got ${T.dueDate({ due: { date: lateUtc } })}, local day is ${localDay}`);
  if (new Date(lateUtc).getTimezoneOffset() < 0) {
    // Only meaningful east of UTC, which includes Israel, where this runs.
    check('and east of UTC that is genuinely a different day from the slice',
      T.dueDate({ due: { date: lateUtc } }) !== lateUtc.slice(0, 10),
      `slice would have said ${lateUtc.slice(0, 10)}`);
  }
  check('an explicit offset is handled too',
    T.dueDate({ due: { date: '2026-11-27T23:00:00+00:00' } }) === T.ymd(new Date('2026-11-27T23:00:00+00:00')));
  check('a floating datetime is NOT shifted',
    T.dueDate({ due: { date: '2026-11-27T23:00:00' } }) === '2026-11-27');
}

console.log('\n--- priority: 1 is the default, not "low" ---');
{
  /* Docs: "a number between 1 and 4, 4 for very urgent and 1 for natural",
   * and "very urgent is the priority 1 on clients. So, p1 will return 4".
   * Getting this backwards labels every unflagged task "low" on the wall, and
   * writes a flag into his real Todoist that he never set. */
  check('4 is urgent', T.PRIORITY[4] === 'urgent', T.PRIORITY[4]);
  check('3 is high', T.PRIORITY[3] === 'high', T.PRIORITY[3]);
  check('2 is medium', T.PRIORITY[2] === 'medium', T.PRIORITY[2]);
  check('1 is normal — the unflagged default, never "low"',
    T.PRIORITY[1] === 'normal', T.PRIORITY[1]);
  check('nothing maps to low, which only Sheet tasks use',
    !Object.values(T.PRIORITY).includes('low'), JSON.stringify(T.PRIORITY));

  check('writing "normal" sends 1, leaving the task unflagged',
    T.TO_TODOIST_PRIORITY.normal === 1, String(T.TO_TODOIST_PRIORITY.normal));
  check('writing "urgent" sends 4', T.TO_TODOIST_PRIORITY.urgent === 4);

  // The order on screen must still follow Todoist's own 4 > 3 > 2 > 1.
  const ordered = [1, 2, 3, 4].map(p => T.normalize({ id: p, content: 'p' + p, priority: p }, TODAY));
  T.sort(ordered);
  check('sorting keeps Todoist order: 4, 3, 2, 1',
    ordered.map(t => t.title).join(',') === 'p4,p3,p2,p1',
    ordered.map(t => t.title).join(','));
}

console.log('\n--- normalize ---');
{
  const timedToday = T.normalize({ id: 1, content: 'שיחה', priority: 4, due: { date: TODAY + 'T14:00:00' } }, TODAY);
  check('a task due later today is today, not overdue',
    timedToday.isToday === true && timedToday.isOverdue === false,
    JSON.stringify(timedToday));
  check('priority 4 is urgent', timedToday.priority === 'urgent', timedToday.priority);

  const late = T.normalize({ id: 2, content: 'late', priority: 1, due: { date: '2026-11-20' } }, TODAY);
  check('an earlier date is overdue', late.isOverdue === true && late.isToday === false);
  check('an unflagged task reads as normal, so it gets no label on the wall',
    late.priority === 'normal', late.priority);

  const undated = T.normalize({ id: 3, content: 'someday', priority: 2 }, TODAY);
  check('an undated task is neither today nor overdue',
    undated.isOverdue === false && undated.isToday === false && undated.due === '');
  check('id is a string, so it survives a DOM round trip',
    typeof undated.id === 'string', typeof undated.id);
  check('an unknown priority falls back to normal',
    T.normalize({ id: 4, content: 'x', priority: 99 }, TODAY).priority === 'normal');
}

console.log('\n--- sort ---');
{
  const list = [
    T.normalize({ id: 1, content: 'c', priority: 1 }, TODAY),
    T.normalize({ id: 2, content: 'a', priority: 2, due: { date: '2026-11-20' } }, TODAY),
    T.normalize({ id: 3, content: 'b', priority: 4, due: { date: TODAY } }, TODAY)
  ];
  T.sort(list);
  check('overdue sorts first', list[0].title === 'a', list.map(x => x.title).join(','));
  check('then by priority', list[1].title === 'b', list.map(x => x.title).join(','));
  check('undated sorts last', list[2].title === 'c', list.map(x => x.title).join(','));
}

console.log('\n--- counts (the task half of the digest) ---');
{
  const tasks = [
    T.normalize({ id: 1, content: 'u', priority: 4, due: { date: TODAY } }, TODAY),
    T.normalize({ id: 2, content: 'o', priority: 2, due: { date: '2026-11-20' } }, TODAY),
    T.normalize({ id: 3, content: 'l', priority: 1 }, TODAY)
  ];
  const c = T.counts(tasks);
  check('overdue counted once', c.overdueCount === 1, JSON.stringify(c));
  // Urgent + high + anything due today, each task counted once.
  check('urgent counts the urgent-and-today task once', c.urgentCount === 1, JSON.stringify(c));
  check('empty list gives zeros',
    T.counts([]).overdueCount === 0 && T.counts([]).urgentCount === 0);
}

console.log('\n--- fetchTasks: pagination ---');
{
  const s = stubFetch([
    { body: { results: [{ id: 1, content: 'p1', priority: 2 }], next_cursor: 'CUR2' } },
    { body: { results: [{ id: 2, content: 'p2', priority: 2 }], next_cursor: null } }
  ]);
  const tasks = await T.fetchTasks('tok', { fetch: s.fetch, todayYmd: TODAY });
  check('both pages are collected', tasks.length === 2, JSON.stringify(tasks.map(t => t.title)));
  check('the second request carries the cursor',
    s.calls.length === 2 && s.calls[1].url.includes('cursor=CUR2'),
    s.calls.map(c => c.url).join(' | '));
  check('the filter is url-encoded in the query',
    s.calls[0].url.includes('query=overdue%20%7C%20today%20%7C%20no%20date'),
    s.calls[0].url);
  check('the token travels in the Authorization header',
    s.calls[0].options.headers.Authorization === 'Bearer tok');
}
{
  // A server that keeps handing back the same cursor must not hang the kiosk.
  const s = stubFetch([{ body: { results: [{ id: 1, content: 'x', priority: 2 }], next_cursor: 'SAME' } }]);
  const tasks = await T.fetchTasks('tok', { fetch: s.fetch, todayYmd: TODAY });
  check('a repeating cursor stops at the page cap',
    s.calls.length === 20 && tasks.length === 20, `calls=${s.calls.length} tasks=${tasks.length}`);
}
{
  // Older deployments answered with a bare array and no cursor.
  const s = stubFetch([{ body: [{ id: 1, content: 'bare', priority: 2 }] }]);
  const tasks = await T.fetchTasks('tok', { fetch: s.fetch, todayYmd: TODAY });
  check('a bare array response is accepted', tasks.length === 1 && tasks[0].title === 'bare');
}

console.log('\n--- fetchTasks: errors must be distinguishable ---');
{
  const s = stubFetch([{ status: 401 }]);
  let err = null;
  await T.fetchTasks('bad', { fetch: s.fetch, todayYmd: TODAY }).catch(e => { err = e; });
  check('401 says unauthorized, not "failed to fetch"',
    err && err.message === 'todoist_unauthorized', err && err.message);
}
{
  const s = stubFetch([{ status: 429 }]);
  let err = null;
  await T.fetchTasks('tok', { fetch: s.fetch, todayYmd: TODAY }).catch(e => { err = e; });
  check('429 is reported as rate limited', err && err.message === 'todoist_rate_limited', err && err.message);
}
{
  const s = stubFetch([{ status: 500 }]);
  let err = null;
  await T.fetchTasks('tok', { fetch: s.fetch, todayYmd: TODAY }).catch(e => { err = e; });
  check('other failures carry the status', err && err.message === 'todoist_http_500', err && err.message);
}

console.log('\n--- addTask / completeTask ---');
{
  const s = stubFetch([{ body: { id: 987 } }]);
  const r = await T.addTask('tok', { title: 'קנה חלב', priority: 'urgent', dueDate: '2026-11-28' }, { fetch: s.fetch });
  const sent = JSON.parse(s.calls[0].options.body);
  check('POSTs to /tasks', s.calls[0].url.endsWith('/tasks') && s.calls[0].options.method === 'POST', s.calls[0].url);
  check('urgent maps back to Todoist 4', sent.priority === 4, JSON.stringify(sent));
  check('due date is sent as due_date', sent.due_date === '2026-11-28', JSON.stringify(sent));
  check('the title survives as content', sent.content === 'קנה חלב', sent.content);
  check('the new id comes back as a string', r.id === '987', JSON.stringify(r));
}
{
  let err = null;
  await T.addTask('tok', { title: '   ' }, { fetch: stubFetch([{ body: {} }]).fetch }).catch(e => { err = e; });
  check('a blank title is refused before the request', err && err.message === 'empty_title', err && err.message);
}
{
  const s = stubFetch([{ body: {} }]);
  await T.completeTask('tok', '987', { fetch: s.fetch });
  check('completing posts to /close',
    s.calls[0].url.endsWith('/tasks/987/close') && s.calls[0].options.method === 'POST', s.calls[0].url);
}

console.log('\n--- no v2 anywhere ---');
{
  check('the client only ever talks to /api/v1', T.API === 'https://api.todoist.com/api/v1', T.API);
  // The comment may discuss v2; no code may address it. /rest/v2 answers 410 Gone,
  // and a fallback onto it would mask a 401 from a bad token behind a 410.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check('no code path addresses rest/v2', !code.includes('rest/v2'),
    (code.match(/.{0,40}rest\/v2.{0,40}/) || [''])[0]);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
