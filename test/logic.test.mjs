/* Exercise Code.gs's pure logic in Node by stubbing the Apps Script globals.
   Catches date/digest bugs before anything is deployed. */
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(process.argv[2] || new URL("../apps-script/Code.gs", import.meta.url), 'utf8');

const pad = (n) => String(n).padStart(2, '0');
const sandbox = {
  console,
  Utilities: {
    formatDate(d, tz, fmt) {
      // Good enough for the formats Code.gs actually uses.
      if (fmt === 'yyyy-MM-dd') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      if (fmt === 'HH:mm') return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      return d.toISOString();
    },
    getUuid: () => 'uuid-' + Math.random().toString(36).slice(2)
  },
  Session: { getScriptTimeZone: () => 'Asia/Jerusalem' },
  Logger: { log: () => {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) },
  SpreadsheetApp: {}, CalendarApp: {}, LockService: {}, UrlFetchApp: {}, ContentService: {}
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);

const TZ = 'Asia/Jerusalem';
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

const at = (h, m = 0) => { const d = new Date(2026, 10, 27, h, m, 0, 0); return d; };
// Mirrors what readTodayEvents_ actually produces, startLabel included -
// buildDigest_ passes startLabel straight through to the client.
const ev = (sh, sm, eh, em, title = 'x', allDay = false) => ({
  title, allDay,
  start: at(sh, sm).toISOString(),
  end: at(eh, em).toISOString(),
  startLabel: allDay ? '' : `${pad(sh)}:${pad(sm)}`,
  endLabel: allDay ? '' : `${pad(eh)}:${pad(em)}`
});

console.log('\n--- computeFreeWindows_ ---');
{
  const now = at(8, 0);
  const w = sandbox.computeFreeWindows_([ev(9, 30, 9, 45), ev(12, 0, 13, 0)], now, TZ);
  check('finds gaps around two meetings', w.length === 3, JSON.stringify(w.map(x => x.label)));
  check('first gap is 08:00-09:30', w[0] && w[0].label === '08:00-09:30', w[0] && w[0].label);
  check('last gap ends at the day end', w[w.length - 1].label.endsWith('23:00'), w[w.length - 1].label);
}
{
  // Overlapping meetings must not manufacture a gap between them.
  const w = sandbox.computeFreeWindows_([ev(10, 0, 12, 0), ev(11, 0, 13, 0)], at(9, 0), TZ);
  const bad = w.find(x => x.label === '12:00-11:00' || x.minutes < 0);
  check('overlapping events merge', !bad, JSON.stringify(w.map(x => x.label)));
  check('gap after the merged block starts at 13:00', w.some(x => x.label.startsWith('13:00')), JSON.stringify(w.map(x => x.label)));
}
{
  const w = sandbox.computeFreeWindows_([], at(22, 45), TZ);
  check('no window shorter than the minimum', w.length === 0, JSON.stringify(w));
}
{
  const w = sandbox.computeFreeWindows_([], at(23, 30), TZ);
  check('past the day end returns nothing', w.length === 0, JSON.stringify(w));
}
{
  const w = sandbox.computeFreeWindows_([ev(0, 0, 23, 59, 'allday', true)], at(9, 0), TZ);
  check('all-day events do not block the day', w.length === 1, JSON.stringify(w.map(x => x.label)));
}
{
  // A meeting that started before now: the window must begin at now, not at its end.
  const w = sandbox.computeFreeWindows_([ev(8, 0, 9, 0)], at(10, 0), TZ);
  check('a finished meeting does not rewind the cursor', w[0].label === '10:00-23:00', w[0].label);
}

console.log('\n--- sortTasks_ ---');
{
  const list = [
    { title: 'c', priority: 'low', due: '', isOverdue: false },
    { title: 'a', priority: 'normal', due: '2026-11-20', isOverdue: true },
    { title: 'b', priority: 'urgent', due: '2026-11-27', isOverdue: false }
  ];
  sandbox.sortTasks_(list);
  check('overdue sorts first', list[0].title === 'a', list.map(x => x.title).join(','));
  check('then by priority', list[1].title === 'b', list.map(x => x.title).join(','));
}

console.log('\n--- buildDigest_ ---');
{
  const events = [ev(9, 30, 9, 45), ev(12, 0, 13, 0), ev(19, 0, 20, 0)];
  const tasks = {
    open: [
      { priority: 'urgent', isToday: true, isOverdue: false },
      { priority: 'normal', isToday: false, isOverdue: true },
      { priority: 'low', isToday: false, isOverdue: false }
    ],
    overdue: [{ priority: 'normal', isToday: false, isOverdue: true }]
  };
  const now = at(8, 0);
  const free = sandbox.computeFreeWindows_(events, now, TZ);
  const d = sandbox.buildDigest_(events, tasks, free, now, TZ);
  check('counts timed events', d.eventCount === 3, String(d.eventCount));
  check('counts overdue', d.overdueCount === 1, String(d.overdueCount));
  check('urgent counts urgent + high + due-today', d.urgentCount === 1, String(d.urgentCount));
  check('next meeting is the earliest upcoming', d.next && d.next.startLabel === '09:30', JSON.stringify(d.next));
  check('longest free window is reported', d.longestFree && d.longestFree.minutes >= 180, JSON.stringify(d.longestFree));
}
{
  // Late in the day: nothing upcoming.
  const events = [ev(9, 0, 10, 0)];
  const now = at(21, 0);
  const d = sandbox.buildDigest_(events, { open: [], overdue: [] }, [], now, TZ);
  check('no next meeting late in the day', d.next === null, JSON.stringify(d.next));
  check('empty day does not crash', d.eventCount === 1 && d.urgentCount === 0);
}

console.log('\n--- the server must not hold a second Todoist client ---');
{
  // Todoist is read by the browser (todoist.js, covered by todoist.test.mjs).
  // Two implementations of one task list drift, and the stale one shows on a wall.
  check('Code.gs has no Todoist code path', !/todoistFetch_|TODOIST_V1|readTasksTodoist_/.test(src));
  check('Code.gs still owns the calendar', typeof sandbox.computeFreeWindows_ === 'function');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
