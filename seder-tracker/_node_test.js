/* Headless assertions for periods. Development-only.

   The browser suites exercise the same code through a real DOM and real
   storage; this one exists so the rules can be run in a second from a terminal
   while they are being changed. Node has no localStorage and no window, so a
   short stand-in is enough.

   Run: node _node_test.js
*/

'use strict';

var fs = require('fs');
var path = require('path');

function load(file) {
  var src = fs.readFileSync(path.join(__dirname, 'js', file), 'utf8');
  var name = { 'hebcal.js': 'Hebcal', 'calc.js': 'Calc', 'model.js': 'Model' }[file];
  global[name] = eval(src + ';' + name);
}

global.localStorage = {
  store: {},
  getItem: function (k) { return this.store[k] == null ? null : this.store[k]; },
  setItem: function (k, v) { this.store[k] = String(v); },
  removeItem: function (k) { delete this.store[k]; },
  clear: function () { this.store = {}; }
};
global.Otzaria = {
  call: function (m, p) {
    p = p || {};
    var ls = global.localStorage;
    if (m === 'storage.get') {
      var raw = ls.getItem(p.key);
      return Promise.resolve({ success: true, data: raw == null ? null : JSON.parse(raw) });
    }
    if (m === 'storage.set') {
      ls.setItem(p.key, JSON.stringify(p.value));
      return Promise.resolve({ success: true, data: true });
    }
    if (m === 'storage.remove') { ls.removeItem(p.key); return Promise.resolve({ success: true, data: true }); }
    if (m === 'storage.list') return Promise.resolve({ success: true, data: Object.keys(ls.store) });
    return Promise.resolve({ success: true, data: null });
  },
  on: function () {}
};

load('hebcal.js');
load('calc.js');
load('model.js');

var pass = 0, fail = 0;
function group(name) { console.log('\n--- ' + name + ' ---'); }
function check(label, actual, expected) {
  var ok = String(actual) === String(expected);
  if (ok) pass++; else fail++;
  console.log((ok ? '  PASS  ' : '  FAIL  ') + label + ': ' + actual +
              (ok ? '' : '   EXPECTED ' + expected));
}

function fresh() {
  global.localStorage.clear();
  Model.clearCache();
  return Model.loadSettings();
}

// 2026-08 opens on a Shabbos, so every weekday in it is easy to name.
var SUN = '2026-08-02';
var FRI = '2026-08-07';

(async function () {
  var s;

  group('a fresh install');
  s = await fresh();
  check('גרסת הסכימה', s.version, 7);
  check('שעת סדר א׳', Model.defFor('a', SUN).start, '09:00');
  check('אין תקופות', s.periods.length, 0);
  check('שישי אינו יום לימוד', Model.isOffDay(FRI), true);
  check('וראשון כן', Model.isOffDay(SUN), false);

  // ---------------------------------------------------------------------
  // The row of study-day tick boxes is gone: each seder says which days it
  // runs on, and a day no seder runs on is a day without seder. The study week
  // is no longer a setting of its own, only what those boxes add up to.
  group('the week is what the per-seder day boxes add up to');
  s = await fresh();
  Model.setSederDay('0000-01-01', 'a', 5, true);
  check('סדר א׳ הודלק בשישי – שישי חזר', Model.isOffDay(FRI), false);
  check('ורק הוא רץ בו', Model.sederIdsFor(FRI).join(','), 'a');
  check('ושבוע הלימוד נגזר מאליו', Model.scheduleFor(FRI).weekDays.join(','), '0,1,2,3,4,5');
  Model.setSederDay('0000-01-01', 'a', 5, false);
  check('וכיבויו מחזיר את שישי להיות יום ללא סדר', Model.isOffDay(FRI), true);

  group('turning off the last seder of a day empties the day');
  s = await fresh();
  Model.setSederDay('0000-01-01', 'a', 0, false);
  check('אחרי כיבוי סדר א׳ בראשון', Model.sederIdsFor(SUN).join(','), 'b');
  check('היום עדיין יום לימוד', Model.isOffDay(SUN), false);
  Model.setSederDay('0000-01-01', 'b', 0, false);
  check('אחרי כיבוי שניהם – יום ללא סדר', Model.isOffDay(SUN), true);
  check('וראשון ירד משבוע הלימוד', Model.scheduleFor(SUN).weekDays.join(','), '1,2,3,4');

  group('data written by schema 6 keeps its study week');
  global.localStorage.clear();
  Model.clearCache();
  global.localStorage.setItem('settings', JSON.stringify({
    version: 6,
    schedules: [{
      from: '0000-01-01', sedarim: ['a', 'b'], weekDays: [0, 1, 2, 3],
      a: { start: '09:00', end: '13:00', shortExitMinutes: 10, grades: Model.defaultGrades() },
      b: { start: '16:00', end: '19:00', shortExitMinutes: 10, grades: Model.defaultGrades() },
      byDay: {}
    }],
    sedarim: { a: { label: 'סדר א׳' }, b: { label: 'סדר ב׳' } }
  }));
  s = await Model.loadSettings();
  check('שודרג', s.version, 7);
  // 2026-08-06 is a Thursday, which this kollel did not learn on.
  check('חמישי שלא למדו בו נשאר יום ללא סדר', Model.isOffDay('2026-08-06'), true);
  check('ולא נדלק על אף סדר', Model.sederIdsFor('2026-08-06').join(','), '');
  check('וראשון נשאר כשהיה', Model.sederIdsFor(SUN).join(','), 'a,b');

  // ---------------------------------------------------------------------
  group('a period changes the hours while it lasts, then stops');
  s = await fresh();
  Model.addPeriod({
    label: 'זמן אלול', from: '2026-08-14', to: '2026-09-21',
    hours: { a: { start: '07:30', end: '13:00' } }
  });
  check('לפני התקופה', Model.defFor('a', '2026-08-13').start, '09:00');
  check('ביום הראשון שלה', Model.defFor('a', '2026-08-14').start, '07:30');
  check('באמצעה', Model.defFor('a', '2026-09-01').start, '07:30');
  check('ביום האחרון שלה', Model.defFor('a', '2026-09-21').start, '07:30');
  check('למחרת – חזרה לרגיל מאליו', Model.defFor('a', '2026-09-22').start, '09:00');

  group('a seder the period says nothing about is untouched');
  check('סדר ב׳ בתוך התקופה', Model.defFor('b', '2026-09-01').start, '16:00');
  check('ושינוי רגיל בו כן נכנס לתוקף בתוכה', (function () {
    Model.updateSchedule('2026-08-20', function (e) { e.b.start = '17:00'; });
    return Model.defFor('b', '2026-09-01').start;
  })(), '17:00');
  check('אבל לא נוגע בסדר א׳ שהתקופה קבעה', Model.defFor('a', '2026-09-01').start, '07:30');

  // ---------------------------------------------------------------------
  group('a period that switches seder off entirely');
  s = await fresh();
  Model.addPeriod({ label: 'בין הזמנים', from: '2026-08-10', to: '2026-08-20', noSeder: true });
  check('יום לימוד רגיל לפניו', Model.isOffDay('2026-08-09'), false);
  check('בתוכו', Model.isOffDay('2026-08-12'), true);
  check('מזוהה בשמו', (Model.isNoSederRange('2026-08-12') || {}).label, 'בין הזמנים');
  check('אחריו', Model.isOffDay('2026-08-24'), false);

  group('a period that runs only some of the sedarim');
  s = await fresh();
  Model.addPeriod({ label: 'זמן קיץ', from: '2026-08-10', to: '2026-08-20', sedarim: ['a'] });
  check('לפניו – שני סדרים', Model.sederIdsFor('2026-08-09').join(','), 'a,b');
  check('בתוכו – רק סדר א׳', Model.sederIdsFor('2026-08-12').join(','), 'a');
  check('והיום אינו יום חופש', Model.isOffDay('2026-08-12'), false);
  check('אחריו', Model.sederIdsFor('2026-08-24').join(','), 'a,b');

  // ---------------------------------------------------------------------
  group('erev Shabbos beats a period, as the narrower rule');
  s = await fresh();
  Model.updateSchedule('0000-01-01', function (e) {
    e.byDay['5'] = { a: { start: '09:00', end: '11:30' } };
  });
  // Friday is off for everyone on a fresh install, so seder א׳ has to be
  // switched on for it before its Friday hours mean anything.
  Model.setSederDay('0000-01-01', 'a', 5, true);
  Model.addPeriod({
    label: 'זמן אלול', from: '2026-08-01', to: '2026-08-31',
    hours: { a: { start: '07:30', end: '13:00' } }
  });
  check('ראשון בתוך התקופה – התקופה קובעת', Model.defFor('a', '2026-08-02').end, '13:00');
  check('שישי בתוך התקופה – ערב שבת קובע', Model.defFor('a', FRI).end, '11:30');
  check('שישי אחרי התקופה', Model.defFor('a', '2026-09-04').end, '11:30');

  // ---------------------------------------------------------------------
  group('two periods that overlap: the later start wins');
  s = await fresh();
  Model.addPeriod({ label: 'א', from: '2026-08-01', to: '2026-08-31',
                    hours: { a: { start: '08:00', end: '13:00' } } });
  Model.addPeriod({ label: 'ב', from: '2026-08-10', to: '2026-08-15',
                    hours: { a: { start: '10:00', end: '13:00' } } });
  check('לפני החפיפה', Model.defFor('a', '2026-08-05').start, '08:00');
  check('בתוך החפיפה', Model.defFor('a', '2026-08-12').start, '10:00');
  check('אחרי החפיפה', Model.defFor('a', '2026-08-20').start, '08:00');

  // ---------------------------------------------------------------------
  group('a period dated into the past re-judges what is recorded there');
  s = await fresh();
  await Model.updateSeder('2026-08-03', 'a', function (r) {
    r.events = [{ k: 'in', t: '09:20' }, { k: 'out', t: '13:00' }];
  });
  var def = Model.defFor('a', '2026-08-03');
  check('לפי הזמנים הרגילים – איחור', Calc.evaluate(def, Model.sederRecord('2026-08-03', 'a')).lateMinutes, 20);
  Model.addPeriod({ label: 'תיקון', from: '2026-08-01', to: '2026-08-31',
                    hours: { a: { start: '09:30', end: '13:00' } } });
  def = Model.defFor('a', '2026-08-03');
  check('אחרי התקופה – בזמן', Calc.evaluate(def, Model.sederRecord('2026-08-03', 'a')).lateMinutes, 0);
  check('והתוסף יודע לספור את הימים שנגעו בהם', await Model.daysRecordedIn('2026-08-01', '2026-08-31'), 1);
  check('ולא סופר מחוץ לטווח', await Model.daysRecordedIn('2026-09-01', '2026-09-30'), 0);

  // ---------------------------------------------------------------------
  group('hiding a finished period leaves its days exactly as they were');
  s = await fresh();
  Model.addPeriod({ label: 'זמן שעבר', from: '2026-08-01', to: '2026-08-31',
                    hours: { a: { start: '07:00', end: '12:00' } } });
  var pid = Model.periodList()[0].id;
  check('לפני ההסתרה', Model.defFor('a', '2026-08-05').start, '07:00');
  Model.hidePeriod(pid, true);
  check('אחרי ההסתרה – ללא שינוי', Model.defFor('a', '2026-08-05').start, '07:00');
  check('והיא מסומנת כמוסתרת', Model.findPeriod(pid).hidden, true);
  Model.removePeriod(pid);
  check('מחיקה – זה מה שכן משנה', Model.defFor('a', '2026-08-05').start, '09:00');

  // ---------------------------------------------------------------------
  group('erasing the records inside a range');
  s = await fresh();
  await Model.updateSeder('2026-08-03', 'a', function (r) {
    r.events = [{ k: 'in', t: '09:00' }];
  });
  await Model.updateSeder('2026-08-25', 'a', function (r) {
    r.events = [{ k: 'in', t: '09:00' }];
  });
  check('שני ימים רשומים', await Model.daysRecordedIn('2026-08-01', '2026-08-31'), 2);
  check('נמחק אחד', await Model.clearRecordsIn('2026-08-01', '2026-08-10'), 1);
  check('נשאר אחד', await Model.daysRecordedIn('2026-08-01', '2026-08-31'), 1);
  check('והשני הוא הנכון', !!Model.sederRecord('2026-08-25', 'a'), true);

  // ---------------------------------------------------------------------
  group('data written by schema 5 keeps its meaning');
  global.localStorage.clear();
  Model.clearCache();
  global.localStorage.setItem('settings', JSON.stringify({
    version: 5,
    schedules: [{
      from: '0000-01-01', sedarim: ['a', 'b'], weekDays: [0, 1, 2, 3, 4],
      a: { start: '09:15', end: '13:00', shortExitMinutes: 7, grades: Model.defaultGrades() },
      b: { start: '16:00', end: '19:00', shortExitMinutes: 7, grades: Model.defaultGrades() },
      byDay: {}
    }],
    sedarim: { a: { label: 'סדר א׳' }, b: { label: 'סדר ב׳' } },
    noSeder: [{ from: '2026-08-10', to: '2026-08-20', label: 'בין הזמנים' }]
  }));
  s = await Model.loadSettings();
  check('שודרג', s.version, 7);
  check('השעות נשמרו', Model.defFor('a', SUN).start, '09:15');
  check('בין הזמנים הפך לתקופה', s.periods.length, 1);
  check('בשמו', s.periods[0].label, 'בין הזמנים');
  check('והוא עדיין פועל', Model.isOffDay('2026-08-12'), true);
  check('המקור לא נמחק – חזרה לגרסה ישנה בטוחה', s.noSeder.length, 1);
  s = await Model.loadSettings();
  check('טעינה שנייה אינה מכפילה', s.periods.length, 1);

  console.log('\n' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
