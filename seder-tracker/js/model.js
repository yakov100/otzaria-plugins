/* ---------------------------------------------------------------------------
   Data model and persistence.

   Storage layout:
     'settings'      one object: schedules, grades, thresholds, preferences
     'm:YYYY-MM'     one object per Gregorian month: { 'YYYY-MM-DD': dayRecord }

   Records are keyed by Gregorian date even when the user works in the Hebrew
   calendar, because the Gregorian date is the unambiguous identity of a day.
   The Hebrew view is a presentation of the same records, so switching calendars
   never migrates or duplicates data. A Hebrew month simply spans two storage
   keys, which is why loadRange() exists.

   Seder hours are versioned rather than overwritten: the spec forbids changing
   the hours of a month already in use, so a change records a new entry that
   takes effect from a given date and leaves history intact.

   Upgrades never destroy data. Otzaria keys plugin storage by plugin id, not by
   plugin version, so installing a newer build over an older one leaves every
   row in place - and this file is written so that the *plugin* does not undo
   that. Two rules make it hold:

     1. Stored data is migrated in place, never replaced. loadSettings() merges
        what it finds over the current defaults instead of falling back to the
        defaults whenever something is unfamiliar, so a field this build has
        never heard of survives, and a field added by this build appears with
        its default without touching the rest.
     2. A build never "downgrades" storage it does not understand. If the
        recorded schema is newer than SCHEMA - the user rolled back to an older
        build - the data is left exactly as it is rather than rewritten.

   The one operation that really can lose data is a restore from a backup file,
   which overwrites everything. It therefore takes a snapshot of the current
   state first, which is what undoRestore() puts back.
--------------------------------------------------------------------------- */

'use strict';

var Model = (function () {

  // Every seder a plugin can ever hold, in display order. Ids are positional
  // letters rather than anything the user types, which is what keeps them from
  // ever colliding with a structural field on a schedule entry - `from`,
  // `weekDays`, `byDay` - since a schedule entry carries each seder's hours
  // under its own id. Four because a calendar cell is 96px wide and cannot show
  // more chips than that legibly; the limit is the layout's, not the code's.
  var ALL_SEDER_IDS = ['a', 'b', 'c', 'd'];
  var MAX_SEDARIM = ALL_SEDER_IDS.length;
  // Bumped only when stored data needs converting. 2 dropped the `cancelled`
  // flag: a seder is a standing obligation, so a day the user was not there is
  // an absence with a reason in the note, not a seder that "did not happen".
  // 3 moved the short-exit threshold and the lateness bands out of `sedarim`
  // and into the dated schedule entries, so a rule change can leave already
  // recorded months judged by the rule they were recorded under.
  // 4 moved `weekDays` in there too, for the same reason: dropping Friday from
  // the timetable must not reach back and un-record the Fridays already learned.
  // 5 made the number of sedarim the user's to choose. Which ones run became a
  // field on the dated entry beside `weekDays`, for the same reason again:
  // stopping seder ב today must leave every month that had one alone.
  // 6 turned the no-seder ranges into periods: a dated range can now change the
  // hours and the running sedarim as well as switch seder off entirely.
  // 7 dropped the study-week tick boxes. Which days have seder is said once,
  // on each seder's own row, and a day nobody learns on is a day whose sedarim
  // are all switched off. `weekDays` on an entry is now only what those boxes
  // add up to - still written, so rolling back to an older build finds the
  // study week where that build looks for it.
  var SCHEMA = 7;
  var SNAPSHOT_KEY = 'snapshot:pre-restore';
  var settings = null;
  var monthCache = {};

  function defaultGrades() {
    return [
      { maxMinutes: 10,   name: 'ללא איחור', isLate: false },
      { maxMinutes: 20,   name: 'דרגה א׳',   isLate: true  },
      { maxMinutes: 30,   name: 'דרגה ב׳',   isLate: true  },
      { maxMinutes: null, name: 'דרגה ג׳',   isLate: true  }
    ];
  }

  function defaultSettings() {
    return {
      version: SCHEMA,
      calendarKind: 'hebrew',
      viewMode: 'calendar',
      // Kept only so a schema-3 file still has somewhere to be read from during
      // migration; the live value is the one on each schedule entry.
      weekDays: [0, 1, 2, 3, 4],
      // Everything that can legitimately differ between one month and another
      // lives in a dated entry: the hours, the short-exit threshold and the
      // lateness bands alike. Editing a rule therefore never silently rewrites
      // months that were already judged by the old one - the user is asked.
      //
      // `byDay` overrides the hours for one weekday (erev Shabbos usually runs
      // shorter). Only the hours: grading a Friday on its own bands would be a
      // different rule, not a different timetable.
      schedules: [
        {
          from: '0000-01-01',
          // Which sedarim run at all, beside which days do. Both belong to the
          // dated entry for the same reason: a kollel that drops seder ב in Elul
          // still had one in Av, and Av has to go on being counted as it was.
          sedarim: ['a', 'b'],
          // Which days have seder at all is derived, never set: it is whatever
          // the per-seder day boxes below add up to. Stored anyway, because a
          // backup written here is read by builds that still treat it as the
          // study week, and because several screens ask the question.
          weekDays: [0, 1, 2, 3, 4],
          a: { start: '09:00', end: '13:00', shortExitMinutes: 10, grades: defaultGrades() },
          b: { start: '16:00', end: '19:00', shortExitMinutes: 10, grades: defaultGrades() },
          // A fresh install learns Sunday to Thursday. Said the only way it can
          // be said now - Friday and Shabbos are weekdays no seder runs on -
          // rather than left to the migration to write on first load.
          byDay: { '5': { sedarim: [] }, '6': { sedarim: [] } }
        }
      ],
      // Keyed by id rather than a list: a schedule entry carries each seder's
      // hours under its own id, so the ids have to be stable and few. Display
      // order is the order of ALL_SEDER_IDS.
      sedarim: {
        a: { label: 'סדר א׳' },
        b: { label: 'סדר ב׳' }
      },
      // Which sedarim the screens show, or null for all of them. A set rather
      // than one id: with three sedarim, "one or all" is not enough to ask for
      // the two that belong to one kollel. Null rather than the full list, so a
      // seder added later shows up instead of being silently filtered out.
      // Nothing here changes what is recorded.
      display: { sedarim: null },
      // Kept only so a schema-5 file has somewhere to be migrated from; the
      // live ranges are periods with `noSeder` set. Left in place rather than
      // emptied, so rolling back to an older build finds its data intact.
      noSeder: [],
      // A stretch of the calendar that runs differently and then stops - זמן
      // אלול, בין הזמנים, a week of sheva brachos. Each states only what it
      // changes; whatever it leaves empty goes on following the timetable.
      // Dates are concrete and one-off: a period never repeats by itself.
      periods: [],
      // The pop-up that offers to record an arrival without opening the plugin.
      // On by default - it is the whole point of the reminder that the user
      // does not have to remember it exists - and switchable from settings.
      reminder: { enabled: true },
      categories: {
        gradeCounts: true,
        lateCount: true,
        lateMinutes: true,
        earlyLeaveMinutes: true,
        outsideMinutes: true,
        studyMinutes: true,
        absent: true,
        noSeder: true,
        missing: true,
        shortExitMinutes: false
      }
    };
  }

  // ------------------------------------------------------------- transport
  async function get(key) {
    var res = await Otzaria.call('storage.get', { key: key });
    if (!res.success) return null;
    return res.data;
  }

  async function set(key, value) {
    var res = await Otzaria.call('storage.set', { key: key, value: value });
    return res.success;
  }

  // -------------------------------------------------------------- settings
  async function loadSettings() {
    var stored = await get('settings');
    if (!stored || typeof stored !== 'object') {
      settings = defaultSettings();
      return settings;
    }
    settings = adoptSettings(stored);
    // Only an actual upgrade is worth a write; storage from this build or from a
    // newer one is left exactly as it was found.
    if ((stored.version || 1) < SCHEMA) await set('settings', settings);
    return settings;
  }

  /**
   * Bring a settings object from any build into the shape this one expects.
   *
   * Belongs to the data, not to one entry point: a restore hands over settings
   * written by whatever build made the backup, so it needs the same treatment
   * stored settings get. Skipping it is how a schema-2 backup - whose schedule
   * entries predate `weekDays` and `grades` - used to replace the defaults
   * wholesale and leave the plugin reading fields that were not there.
   */
  function adoptSettings(raw) {
    var stored = (raw && typeof raw === 'object') ? raw : {};
    // Merge, don't replace: the user's stored values win over the defaults, and
    // any field this build does not know about is carried through untouched.
    var s = merge(defaultSettings(), stored);
    // 1.8.0 shipped the view filter as a single id before it was clear that two
    // of three sedarim is a thing people ask for.
    if (s.display && s.display.seder) {
      s.display.sedarim = [s.display.seder];
      delete s.display.seder;
    }
    migrateSchedules(s);
    migratePeriods(s);
    normalizeGrades(s);
    var was = stored.version || 1;
    // Written by a newer build. Leave the recorded schema alone - claiming this
    // build's number over it would quietly disown whatever that build added.
    s.version = was > SCHEMA ? was : SCHEMA;
    return s;
  }

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  /**
   * Move the grading rules into the dated schedule entries.
   *
   * Older builds kept `shortExitMinutes`, `grades` and `weekDays` outside time,
   * on `sedarim` and on the settings root. Copying them into *every* existing
   * entry is what keeps the upgrade honest: each past month goes on being
   * judged by exactly the rule it was judged by yesterday, and only a
   * deliberate edit from here on can differ.
   */
  function migrateSchedules(s) {
    if (!s.schedules || !s.schedules.length) s.schedules = defaultSettings().schedules;
    for (var i = 0; i < s.schedules.length; i++) {
      var entry = s.schedules[i];
      if (!entry.byDay || typeof entry.byDay !== 'object') entry.byDay = {};
      if (!Array.isArray(entry.weekDays)) {
        entry.weekDays = clone(Array.isArray(s.weekDays) ? s.weekDays : [0, 1, 2, 3, 4]);
      }
      // Until schema 7 a day outside `weekDays` was off for everyone, and the
      // seder rows said nothing about it. Written out here as a weekday with no
      // seder running on it - the same sentence, in the only place that says it
      // now. Without this every Shabbos would come back ticked on every seder.
      for (var w = 0; w < 7; w++) {
        if (entry.weekDays.indexOf(w) >= 0) continue;
        var off = entry.byDay[String(w)] || (entry.byDay[String(w)] = {});
        if (!Array.isArray(off.sedarim)) off.sedarim = [];
      }
      // Every seder the settings declare - which before schema 5 was always
      // exactly two, and from here on is whatever the user has left.
      var ids = declaredIds(s);
      if (!Array.isArray(entry.sedarim)) entry.sedarim = clone(ids);
      // The defaults describe two sedarim, because that is what a fresh install
      // has. A third or fourth is the user's addition, so there is no default
      // shaped like it to copy - and copying `undefined` threw on every load
      // for exactly the people who used the feature. The second seder's shape
      // is the prototype for any seder the defaults have never heard of.
      var proto = defaultSettings().schedules[0];
      for (var j = 0; j < ids.length; j++) {
        var id = ids[j];
        var legacy = (s.sedarim && s.sedarim[id]) || {};
        if (!entry[id]) entry[id] = clone(proto[id] || proto.b);
        if (entry[id].shortExitMinutes == null) {
          entry[id].shortExitMinutes = legacy.shortExitMinutes == null ? 10 : legacy.shortExitMinutes;
        }
        if (!entry[id].grades || !entry[id].grades.length) {
          entry[id].grades = clone(legacy.grades && legacy.grades.length ? legacy.grades : defaultGrades());
        }
      }
      syncWeekDays(entry);
    }
  }

  /**
   * Turn the old no-seder ranges into periods.
   *
   * They were a list of their own that could only ever say "no seder here". A
   * period says that and more, so the two are one mechanism now and there is
   * one place to look for "why is this stretch different".
   *
   * The originals are read and left alone, never deleted: a user who rolls back
   * to an older build finds their bein hazmanim where that build looks for it,
   * and a re-upgrade recognises a range it has already converted by its dates
   * rather than converting it twice.
   */
  function migratePeriods(s) {
    if (!Array.isArray(s.periods)) s.periods = [];
    var ranges = Array.isArray(s.noSeder) ? s.noSeder : [];
    for (var i = 0; i < ranges.length; i++) {
      var r = ranges[i];
      if (!r || !r.from || !r.to) continue;
      var seen = false;
      for (var j = 0; j < s.periods.length; j++) {
        if (s.periods[j].from === r.from && s.periods[j].to === r.to) seen = true;
      }
      if (seen) continue;
      s.periods.push({
        id: nextPeriodId(s),
        label: r.label || 'אין סדר',
        from: r.from, to: r.to,
        noSeder: true, sedarim: null, hours: {}
      });
    }
    s.periods.sort(byFrom);
  }

  function byFrom(x, y) { return x.from < y.from ? -1 : x.from > y.from ? 1 : 0; }

  function nextPeriodId(s) {
    var n = 1;
    var list = s.periods || [];
    for (var i = 0; i < list.length; i++) {
      var v = parseInt(String(list[i].id).replace(/\D/g, ''), 10);
      if (v >= n) n = v + 1;
    }
    return 'p' + n;
  }

  /**
   * The first band is the grace window by definition - the settings screen
   * says so in words - so it can never count as late. Enforced here, on load,
   * so an older record or a hand-edited backup cannot smuggle one in.
   */
  function normalizeGrades(s) {
    for (var i = 0; i < s.schedules.length; i++) {
      var ids = declaredIds(s);
      for (var j = 0; j < ids.length; j++) {
        var g = s.schedules[i][ids[j]] && s.schedules[i][ids[j]].grades;
        if (g && g.length) g[0].isLate = false;
      }
    }
  }

  /** Shallow-merge stored settings over defaults so new fields appear on upgrade. */
  function merge(base, over) {
    var out = {};
    for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    for (var j in over) {
      if (!Object.prototype.hasOwnProperty.call(over, j)) continue;
      var v = over[j];
      if (v && typeof v === 'object' && !Array.isArray(v) && base[j] && typeof base[j] === 'object' && !Array.isArray(base[j])) {
        out[j] = merge(base[j], v);
      } else if (v !== undefined) {
        out[j] = v;
      }
    }
    return out;
  }

  function getSettings() { return settings; }

  async function saveSettings(next) {
    settings = next || settings;
    return set('settings', settings);
  }

  /** Seder hours in force on a given day. */
  function scheduleFor(dayKey) {
    var list = settings.schedules.slice().sort(function (x, y) {
      return x.from < y.from ? -1 : x.from > y.from ? 1 : 0;
    });
    var chosen = list[0];
    for (var i = 0; i < list.length; i++) {
      if (list[i].from <= dayKey) chosen = list[i];
    }
    return chosen;
  }

  // ---------------------------------------------------------------- periods
  /**
   * The period covering a day, or null.
   *
   * Periods are not meant to overlap - the settings screen says so when one is
   * created over another - but a user who has made two overlap deserves a
   * defined answer rather than whichever happened to be stored first, so the
   * one that starts latest wins: it is the more recent decision.
   */
  function periodFor(dayKey) {
    var list = periods();
    var chosen = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].from <= dayKey && dayKey <= list[i].to) chosen = list[i];
    }
    return chosen;
  }

  /** Every period, earliest first. Live objects - `periodList` copies. */
  function periods() {
    return (settings.periods || []).slice().sort(byFrom);
  }

  /**
   * The periods, as copies, for a screen that only means to list them.
   *
   * A screen handed a live period could edit one by holding on to it, and an
   * edit that never went through updatePeriod would skip the question about
   * how many recorded days it re-judges.
   */
  function periodList() {
    return periods().map(clone);
  }

  function findPeriod(id) {
    var list = periods();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function addPeriod(fields) {
    if (!Array.isArray(settings.periods)) settings.periods = [];
    var p = {
      id: nextPeriodId(settings),
      label: (fields.label || '').trim(),
      from: fields.from,
      to: fields.to,
      noSeder: !!fields.noSeder,
      sedarim: Array.isArray(fields.sedarim) ? clone(fields.sedarim) : null,
      hours: cleanHours(fields.hours)
    };
    settings.periods.push(p);
    settings.periods.sort(byFrom);
    return p;
  }

  function updatePeriod(id, fields) {
    var p = findPeriod(id);
    if (!p) return null;
    p.label = (fields.label || '').trim();
    p.from = fields.from;
    p.to = fields.to;
    p.noSeder = !!fields.noSeder;
    p.sedarim = Array.isArray(fields.sedarim) ? clone(fields.sedarim) : null;
    p.hours = cleanHours(fields.hours);
    settings.periods.sort(byFrom);
    return p;
  }

  function removePeriod(id) {
    var list = settings.periods || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) { list.splice(i, 1); return true; }
    }
    return false;
  }

  /**
   * Hide a period that has finished, without changing anything it decided.
   *
   * Tidying the list and undoing the period are two different wishes, and only
   * one of them is what "this is over, get it off my screen" means. The hours a
   * day was judged by are not stored on the day - they are worked out from the
   * rules every time the month is drawn - so deleting a finished period would
   * silently re-judge every day in it. Hiding keeps the past exactly as it was
   * and still clears the screen.
   */
  function hidePeriod(id, hidden) {
    var p = findPeriod(id);
    if (!p) return false;
    if (hidden) p.hidden = true; else delete p.hidden;
    return true;
  }

  /** A period's hours, with the half-filled and the empty dropped. */
  function cleanHours(hours) {
    var out = {};
    if (!hours) return out;
    for (var i = 0; i < ALL_SEDER_IDS.length; i++) {
      var id = ALL_SEDER_IDS[i];
      var h = hours[id];
      if (h && h.start && h.end) out[id] = { start: h.start, end: h.end };
    }
    return out;
  }

  /**
   * The hours in force for one seder on one day.
   *
   * Three layers, narrowest first. A weekday that runs differently beats a
   * period, because erev Shabbos is still erev Shabbos in the middle of זמן
   * אלול - a rule about one day of the week is narrower than a rule about six
   * weeks of the year. A period beats the standing timetable. Anything a layer
   * leaves empty falls through to the one beneath it, which is what lets a
   * period move seder א and say nothing at all about seder ב.
   */
  function hoursFor(entry, sederId, dayKey) {
    var over = entry.byDay && entry.byDay[String(Hebcal.weekday(dayKey))];
    var h = over && over[sederId];
    if (h && h.start && h.end) return h;
    var p = periodFor(dayKey);
    var ph = p && p.hours && p.hours[sederId];
    if (ph && ph.start && ph.end) return ph;
    return entry[sederId];
  }

  /** Full definition for one seder on one day: hours plus grading rules. */
  function defFor(sederId, dayKey) {
    var entry = scheduleFor(dayKey);
    // A seder added this month has no hours on last year's entry, and a month
    // from before it existed still has to render its own columns. Defaults
    // rather than a crash: the day shows nothing recorded, which is the truth.
    var base = entry[sederId] || defaultSettings().schedules[0].a;
    // The same fallback for the hours, and for the same reason. A seder added
    // in the middle of a month has no hours on the rule that governs the days
    // before it, and those days are still drawn - as an empty column, since the
    // seder does not run on them. Reading `.start` off nothing threw instead,
    // which was invisible while every rule began on the first of a month.
    var hours = hoursFor(entry, sederId, dayKey) || base;
    return {
      id: sederId,
      label: settings.sedarim[sederId].label,
      start: hours.start,
      end: hours.end,
      shortExitMinutes: base.shortExitMinutes,
      grades: base.grades
    };
  }

  /**
   * Apply a change to the dated seder settings.
   *
   * `apply(entry)` mutates one schedule entry. Without `retroactive` the change
   * takes effect on `fromDay` - written to an entry starting there, created as
   * a copy of whatever was in force, so nothing else shifts - and every earlier
   * day keeps the rule it was already judged by. With `retroactive` the same
   * change is written to every entry, which is what the user asks for when they
   * mean "this was always the rule, fix the history too".
   *
   * "From here on" has to mean it. A rule that already starts at a later date -
   * next month's hours, or an entry created by an edit made while looking at a
   * later month - used to end the change at its own start date, so a change
   * made on the 15th quietly stopped at the next entry and the old hours came
   * back with nothing on screen to say so. The change is therefore written to
   * the later entries too. It is their *change* that carries forward, not the
   * whole rule: a later entry that differs in something this edit does not
   * touch goes on differing in it.
   */
  function updateSchedule(fromDay, applyRaw, retroactive) {
    var list = settings.schedules;
    // `weekDays` is derived, never edited: it is what the per-seder day boxes
    // add up to. Recomputed here, at the one place every schedule change passes
    // through, so no caller can leave it disagreeing with the boxes it came
    // from.
    var apply = function (entry) { applyRaw(entry); syncWeekDays(entry); };
    if (retroactive) {
      for (var i = 0; i < list.length; i++) apply(list[i]);
      return;
    }
    var existing = null;
    for (var j = 0; j < list.length; j++) if (list[j].from === fromDay) existing = list[j];
    if (!existing) {
      existing = clone(scheduleFor(fromDay));
      existing.from = fromDay;
      list.push(existing);
    }
    apply(existing);
    for (var k = 0; k < list.length; k++) if (list[k].from > fromDay) apply(list[k]);
    list.sort(function (x, y) { return x.from < y.from ? -1 : x.from > y.from ? 1 : 0; });
  }

  /**
   * The study week, recomputed from the per-seder day boxes.
   *
   * Kept as a field rather than asked for on the spot because a backup written
   * here is read by builds that still treat it as the study week - and because
   * "does this timetable have seder on this day at all" is a question several
   * screens ask, and none of them should have to loop over four sedarim to
   * answer it.
   */
  function syncWeekDays(entry) {
    var ids = Array.isArray(entry.sedarim) ? entry.sedarim : sederIds();
    var out = [];
    for (var w = 0; w < 7; w++) {
      for (var i = 0; i < ids.length; i++) {
        if (sederRunsOn(entry, ids[i], w)) { out.push(w); break; }
      }
    }
    entry.weekDays = out;
  }

  /**
   * The dated rule changes, earliest first.
   *
   * A copy of the list, because it is handed to the settings screen only to be
   * listed: the screen must not be able to edit a rule by holding on to one.
   */
  function scheduleEntries() {
    return settings.schedules.slice().sort(function (x, y) {
      return x.from < y.from ? -1 : x.from > y.from ? 1 : 0;
    }).map(function (e) { return clone(e); });
  }

  /**
   * Drop the rule change that starts on `fromDay`, so the rule before it runs
   * on through those days.
   *
   * The very first entry is not a change - it is the rule the plugin started
   * with, and every day before every change is judged by it - so it stays.
   */
  function removeScheduleEntry(fromDay) {
    var list = settings.schedules;
    var earliest = scheduleEntries()[0];
    if (!earliest || earliest.from === fromDay) return false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].from === fromDay) { list.splice(i, 1); return true; }
    }
    return false;
  }

  /**
   * How many recorded days fall before `dayKey`. Zero means a change taking
   * effect here cannot rewrite anything already recorded, so there is nothing
   * to ask the user about.
   *
   * A Hebrew month starts mid-Gregorian-month, so the storage month containing
   * `dayKey` has to be opened and looked at day by day; comparing month keys
   * alone would miss the first half of it.
   */
  async function daysRecordedBefore(dayKey) {
    return countRecorded(dayKey, false);
  }

  /**
   * How many recorded days fall on `dayKey` or after it - the days a change
   * taking effect there will re-judge.
   *
   * Worth asking about whenever the date is chosen by hand: a change that
   * starts in the middle of a month lands on days that are already filled in,
   * and their lateness and their grades are recalculated the moment it is
   * saved.
   */
  async function daysRecordedFrom(dayKey) {
    return countRecorded(dayKey, true);
  }

  /**
   * How many recorded days fall inside a range.
   *
   * Asked before a period is added, changed or removed. A period reaches into
   * days that are already filled in, and their lateness and their grades are
   * recalculated the moment it is saved - so the screen has a number to put in
   * the question rather than asking the user to take it on trust.
   */
  async function daysRecordedIn(from, to) {
    var keys = await recordedDayKeys(from, to);
    return keys.length;
  }

  /** The recorded days inside a range, earliest first. */
  async function recordedDayKeys(from, to) {
    var res = await Otzaria.call('storage.list', {});
    var keys = (res.success && res.data) ? res.data : [];
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var k = typeof keys[i] === 'string' ? keys[i] : (keys[i] && keys[i].key);
      if (!k || k.indexOf('m:') !== 0) continue;
      var name = k.slice(2);
      // A range can start mid-month, so the months at either end have to be
      // opened and looked at day by day; comparing month keys alone would take
      // in half a month that is not in the range.
      if (name < from.slice(0, 7) || name > to.slice(0, 7)) continue;
      var month = await loadMonth(name);
      var days = Object.keys(month);
      for (var j = 0; j < days.length; j++) {
        if (days[j] >= from && days[j] <= to) out.push(days[j]);
      }
    }
    return out.sort();
  }

  /**
   * Erase the records inside a range.
   *
   * Only ever from the question the settings screen asks when a period says
   * there is no seder over days that were recorded. Marking a stretch as bein
   * hazmanim does not by itself mean the learning written there did not happen,
   * so the default is to keep it - but a user who marked the wrong dates in the
   * first place has to have a way to say so.
   */
  async function clearRecordsIn(from, to) {
    var days = await recordedDayKeys(from, to);
    var touched = {};
    for (var i = 0; i < days.length; i++) {
      var ym = days[i].slice(0, 7);
      var month = await loadMonth(ym);
      delete month[days[i]];
      touched[ym] = true;
    }
    for (var k in touched) {
      if (Object.prototype.hasOwnProperty.call(touched, k)) {
        await set('m:' + k, monthCache[k]);
      }
    }
    return days.length;
  }

  /**
   * Recorded days on one side of `dayKey`.
   *
   * A Hebrew month starts mid-Gregorian-month, so the storage month containing
   * `dayKey` has to be opened and looked at day by day; comparing month keys
   * alone would miss the half of it that lies the other way.
   */
  async function countRecorded(dayKey, onOrAfter) {
    var ym = dayKey.slice(0, 7);
    var res = await Otzaria.call('storage.list', {});
    var keys = (res.success && res.data) ? res.data : [];
    var n = 0;
    for (var i = 0; i < keys.length; i++) {
      var k = typeof keys[i] === 'string' ? keys[i] : (keys[i] && keys[i].key);
      if (!k || k.indexOf('m:') !== 0) continue;
      var name = k.slice(2);
      if (onOrAfter ? name < ym : name > ym) continue;
      var month = await loadMonth(name);
      var days = Object.keys(month);
      for (var j = 0; j < days.length; j++) {
        if (onOrAfter ? days[j] >= dayKey : days[j] < dayKey) n++;
      }
    }
    return n;
  }

  // ------------------------------------------------------------ the sedarim

  // The letters a seder called simply 'סדר א׳' is numbered by. Only as many as
  // there can be sedarim - beyond that the label is a name, not a number.
  var ORDINAL_LETTERS = ['א', 'ב', 'ג', 'ד'];

  /**
   * Where a label sits in the plain numbering, or -1 if it is a name.
   *
   * 'סדר ב׳', 'ב׳' and 'ב' are all the second seder; 'מוצ״ש' is not a number
   * at all. The geresh is optional because it is the kind of character people
   * leave out when they retype a label.
   */
  function ordinalRank(label) {
    var s = String(label == null ? '' : label).trim()
      .replace(/^סדר\s+/, '')
      .replace(/[׳״'"]/g, '')
      .trim();
    return ORDINAL_LETTERS.indexOf(s);
  }

  /**
   * The ids a settings object declares, in display order.
   *
   * Numbered sedarim first and in their own order, then everything else in the
   * order the ids were handed out. Adding a seder takes the next free id, so a
   * 'יום שישי' added between 'סדר א׳' and 'סדר ב׳' used to be drawn between
   * them - and the two numbered ones, which read as a pair, ended up at
   * opposite ends of the filter row with a name sitting between them.
   */
  function declaredIds(s) {
    var numbered = [], named = [];
    for (var i = 0; i < ALL_SEDER_IDS.length; i++) {
      var id = ALL_SEDER_IDS[i];
      if (!(s && s.sedarim && s.sedarim[id])) continue;
      var rank = ordinalRank(s.sedarim[id].label);
      if (rank >= 0) numbered.push({ id: id, rank: rank });
      else named.push(id);
    }
    // Two sedarim both called 'סדר ב׳' keep the id order between them, which is
    // the order they were created in.
    numbered.sort(function (a, b) { return a.rank - b.rank; });
    var out = numbered.map(function (n) { return n.id; }).concat(named);
    return out.length ? out : ['a'];
  }

  /** Every seder that exists at all, whether or not it runs today. */
  function sederIds() { return declaredIds(settings); }

  /** The next free id, or null when the plugin is full. */
  function freeSederId() {
    for (var i = 0; i < ALL_SEDER_IDS.length; i++) {
      if (!settings.sedarim[ALL_SEDER_IDS[i]]) return ALL_SEDER_IDS[i];
    }
    return null;
  }

  /**
   * The sedarim that run on one day: what the timetable in force says, narrowed
   * by the weekday's own exception if it has one. A Friday that runs only the
   * morning seder says so here and nowhere else.
   */
  /**
   * The sedarim a period runs at all, before any weekday exception narrows it.
   *
   * The question the settings screen asks. Asking the day's question there is
   * what made a seder switched off on, say, Fridays disappear from the settings
   * the moment the displayed month happened to begin on a Friday - and with it
   * went its hours, its bands and the boxes that would have switched it back on.
   */
  function sederIdsOfPeriod(dayKey) {
    var entry = scheduleFor(dayKey);
    var running = Array.isArray(entry.sedarim) ? entry.sedarim : sederIds();
    return sederIds().filter(function (id) { return running.indexOf(id) >= 0; });
  }

  function sederIdsFor(dayKey) {
    var entry = scheduleFor(dayKey);
    var running = Array.isArray(entry.sedarim) ? entry.sedarim : sederIds();
    // Each layer narrows: a period can take a seder out of a stretch of weeks,
    // and a weekday exception can take one out of a day, and neither can put
    // back one the timetable does not run at all.
    var p = periodFor(dayKey);
    if (p && p.noSeder) return [];
    if (p && Array.isArray(p.sedarim)) {
      running = running.filter(function (id) { return p.sedarim.indexOf(id) >= 0; });
    }
    var over = entry.byDay && entry.byDay[String(Hebcal.weekday(dayKey))];
    if (over && Array.isArray(over.sedarim)) {
      running = running.filter(function (id) { return over.sedarim.indexOf(id) >= 0; });
    }
    return sederIds().filter(function (id) { return running.indexOf(id) >= 0; });
  }

  /**
   * What one day has to show, which is not the same question.
   *
   * A seder that stopped running in Elul still has months of records behind it,
   * and a day it was recorded on has to keep showing it - otherwise stopping a
   * seder would look exactly like losing its history. Requires the day's month
   * to be loaded; callers into the views always have it.
   */
  function sederIdsOn(dayKey) {
    var running = sederIdsFor(dayKey);
    var d = dayRecord(dayKey);
    if (!d) return running;
    return sederIds().filter(function (id) {
      return running.indexOf(id) >= 0 || !!d[id];
    });
  }

  /** The union over a range - the columns a month's table and report need. */
  function sederIdsIn(dayKeys) {
    var seen = {};
    for (var i = 0; i < dayKeys.length; i++) {
      var ids = sederIdsOn(dayKeys[i]);
      for (var j = 0; j < ids.length; j++) seen[ids[j]] = true;
    }
    var out = sederIds().filter(function (id) { return seen[id]; });
    // A month with nothing recorded and no seder running - a whole month of
    // bein hazmanim - still needs columns to be a table at all.
    return out.length ? out : sederIds();
  }

  // ------------------------------------------------------------ no-seder
  /** The period that switches seder off entirely on a day, or null. */
  function isNoSederRange(dayKey) {
    var p = periodFor(dayKey);
    return (p && p.noSeder) ? p : null;
  }

  /**
   * A day is off if it lies inside a no-seder range, or has no seder running on
   * it at all. The second half covers the study week too: a day nobody learns
   * on is a day every seder is switched off for, and there is no longer a
   * separate list of study days that could disagree with that.
   */
  function isOffDay(dayKey) {
    if (isNoSederRange(dayKey)) return true;
    return sederIdsFor(dayKey).length === 0;
  }

  /**
   * Start running another seder from `fromDay` on.
   *
   * A seder that was switched off keeps its label and its months, so switching
   * one back on is the same operation as adding one - which is what makes a
   * mis-clicked ✕ recoverable rather than final.
   */
  function addSeder(fromDay, label) {
    var running = sederIdsOfPeriod(fromDay);
    var dormant = sederIds().filter(function (id) { return running.indexOf(id) < 0; });
    var id = dormant.length ? dormant[0] : freeSederId();
    if (!id) return null;
    if (!settings.sedarim[id]) {
      settings.sedarim[id] = { label: label || ('סדר ' + Hebcal.gematria(running.length + 1)) };
    }
    updateSchedule(fromDay, function (entry) {
      if (!entry[id]) entry[id] = clone(defaultSettings().schedules[0].b);
      if (!Array.isArray(entry.sedarim)) entry.sedarim = sederIds();
      if (entry.sedarim.indexOf(id) < 0) entry.sedarim.push(id);
      entry.sedarim = sederIds().filter(function (x) { return entry.sedarim.indexOf(x) >= 0; });
    }, false);
    return id;
  }

  /**
   * Stop running a seder from `fromDay` on.
   *
   * Nothing is deleted. The label stays, the records stay, and every month
   * before `fromDay` goes on showing the seder exactly as it was - the same
   * promise the dated hours already make. Refuses to remove the last one.
   */
  function removeSeder(fromDay, sederId) {
    if (sederIdsOfPeriod(fromDay).length <= 1) return false;
    updateSchedule(fromDay, function (entry) {
      var list = Array.isArray(entry.sedarim) ? entry.sedarim : sederIds();
      entry.sedarim = list.filter(function (x) { return x !== sederId; });
    }, false);
    return true;
  }

  /** Which sedarim run on one weekday, as an exception to the timetable. */
  function setDaySedarim(fromDay, weekday, ids) {
    updateSchedule(fromDay, function (entry) {
      var over = entry.byDay[String(weekday)] || (entry.byDay[String(weekday)] = {});
      over.sedarim = clone(ids);
    }, false);
  }

  /** Does one seder run on one weekday, under the rules `entry` describes? */
  function sederRunsOn(entry, sederId, weekday) {
    var all = Array.isArray(entry.sedarim) ? entry.sedarim : sederIds();
    if (all.indexOf(sederId) < 0) return false;
    var over = entry.byDay && entry.byDay[String(weekday)];
    if (over && Array.isArray(over.sedarim)) return over.sedarim.indexOf(sederId) >= 0;
    return true;
  }

  /**
   * Turn one seder on or off for one weekday, from `fromDay` on.
   *
   * Written as the per-weekday exception the timetable already understands, so
   * there is one answer to "does this seder run today" and not two that can
   * disagree. A day whose list ends up matching the full one carries no
   * exception at all: "runs on every day" stays the absence of a rule rather
   * than becoming a rule of its own, which is what keeps the "different hours
   * for one day" table from filling with rows that say nothing.
   *
   * A weekday left with no seder on it is not refused. Since the study-week
   * tick boxes went away, that is exactly how the user says "no seder on
   * Shabbos", and the study week follows the boxes rather than standing beside
   * them as a second answer that can disagree.
   */
  function setSederDay(fromDay, sederId, weekday, on) {
    updateSchedule(fromDay, function (entry) {
      setSederDayOn(entry, sederId, weekday, on);
    }, false);
  }

  /**
   * The same, on a schedule entry already in hand.
   *
   * Several day boxes confirmed together are written to the same entry one
   * after another, and each has to read the list the one before it left rather
   * than the list that was in force before any of them - otherwise the last
   * box wins and the others are silently dropped.
   *
   * A day whose list ends up holding every seder carries no list at all: "all
   * of them" is what an absent entry already means, and storing it would make
   * a seder added later fail to appear on that day.
   */
  function setSederDayOn(entry, sederId, weekday, on) {
    var all = Array.isArray(entry.sedarim) ? entry.sedarim.slice() : sederIds();
    var key = String(weekday);
    var running = all.filter(function (x) { return sederRunsOn(entry, x, weekday); });
    var next = on
      ? all.filter(function (x) { return x === sederId || running.indexOf(x) >= 0; })
      : running.filter(function (x) { return x !== sederId; });
    var over = entry.byDay[key];
    if (next.length === all.length) {
      if (!over) return;
      delete over.sedarim;
      if (!Object.keys(over).length) delete entry.byDay[key];
      return;
    }
    if (!over) over = entry.byDay[key] = {};
    over.sedarim = clone(next);
  }

  // -------------------------------------------------------------- records
  async function loadMonth(ymKey) {
    if (monthCache[ymKey]) return monthCache[ymKey];
    var data = await get('m:' + ymKey);
    data = (data && typeof data === 'object') ? data : {};
    // Migrating lazily, one month at a time, means an upgrade never has to walk
    // the whole history at boot - and a month nobody opens keeps its old shape
    // harmlessly until it is needed.
    if (migrateMonth(data)) await set('m:' + ymKey, data);
    monthCache[ymKey] = data;
    return data;
  }

  /**
   * Convert a month from an older schema. Returns true if anything changed.
   *
   * Schema 2 removed `cancelled`. Such a day is rewritten as an absence with
   * the old meaning spelled out in the note, so nothing the user recorded is
   * thrown away - it just moves to where the reason now lives.
   */
  function migrateMonth(month) {
    var changed = false;
    var days = Object.keys(month);
    for (var d = 0; d < days.length; d++) {
      var day = month[days[d]];
      if (!day || typeof day !== 'object') continue;
      for (var i = 0; i < ALL_SEDER_IDS.length; i++) {
        var s = day[ALL_SEDER_IDS[i]];
        if (!s || !s.cancelled) continue;
        s.absent = true;
        var mark = 'הסדר סומן בעבר כ"לא התקיים"';
        s.note = s.note ? (s.note + ' · ' + mark) : mark;
        delete s.cancelled;
        changed = true;
      }
    }
    return changed;
  }

  /** Load every storage month touched by a list of day keys. */
  async function loadRange(dayKeys) {
    var months = {};
    for (var i = 0; i < dayKeys.length; i++) months[dayKeys[i].slice(0, 7)] = true;
    var names = Object.keys(months);
    for (var j = 0; j < names.length; j++) await loadMonth(names[j]);
  }

  function dayRecord(dayKey) {
    var m = monthCache[dayKey.slice(0, 7)];
    if (!m) return null;
    return m[dayKey] || null;
  }

  function sederRecord(dayKey, sederId) {
    var d = dayRecord(dayKey);
    if (!d) return null;
    return d[sederId] || null;
  }

  async function updateSeder(dayKey, sederId, mutate) {
    var ym = dayKey.slice(0, 7);
    var month = await loadMonth(ym);
    if (!month[dayKey]) month[dayKey] = {};
    if (!month[dayKey][sederId]) month[dayKey][sederId] = { events: [] };
    mutate(month[dayKey][sederId], month[dayKey]);
    prune(month, dayKey);
    monthCache[ym] = month;
    return set('m:' + ym, month);
  }

  /** Drop records that carry no information, so storage stays small. */
  function prune(month, dayKey) {
    var d = month[dayKey];
    if (!d) return;
    for (var i = 0; i < ALL_SEDER_IDS.length; i++) {
      var s = d[ALL_SEDER_IDS[i]];
      if (!s) continue;
      // `absent` is meaningful on its own - a seder marked as an absence has no
      // events by definition, and pruning it would silently undo the marking.
      var empty = (!s.events || !s.events.length) && !s.absent && !s.note;
      if (empty) delete d[ALL_SEDER_IDS[i]];
    }
    // Asked of the seder list rather than of `a` and `b` by name, which is what
    // let a third and fourth seder arrive without a hunt for the places that
    // spelled the two out.
    var used = d.note ? true : false;
    for (var j = 0; !used && j < ALL_SEDER_IDS.length; j++) used = !!d[ALL_SEDER_IDS[j]];
    if (!used) delete month[dayKey];
  }

  /** Append an arrival or departure at the current clock time. */
  async function punch(dayKey, sederId, nowHHMM) {
    var rec = sederRecord(dayKey, sederId);
    var open = rec && Calc.isOpen(rec.events);
    return updateSeder(dayKey, sederId, function (s) {
      s.events = s.events || [];
      s.events.push({ k: open ? 'out' : 'in', t: nowHHMM });
      // Showing up contradicts "I was not there". The tap wins: an absence is a
      // statement made in advance or in hindsight, and the person is here now.
      s.absent = false;
    });
  }

  /**
   * Close every arrival that was never followed by a departure, once the seder
   * it belongs to is over. The exit is written at the official end time and
   * marked `auto`, so the day keeps its study time instead of silently counting
   * for nothing - and the user can see it was the plugin, not them, who closed it.
   *
   * Only days already in the cache are examined; callers load the range first.
   * Returns true if anything was written.
   */
  async function autoClose(dayKeys, todayKey, nowMinutes) {
    var dirty = {};
    for (var i = 0; i < dayKeys.length; i++) {
      var day = dayKeys[i];
      if (day > todayKey) continue;
      var d = dayRecord(day);
      if (!d) continue;
      var ids = sederIdsFor(day);
      for (var j = 0; j < ids.length; j++) {
        var s = d[ids[j]];
        if (!s || !Calc.isOpen(s.events)) continue;
        var def = defFor(ids[j], day);
        var end = Calc.toMinutes(def.end);
        if (end == null) continue;
        if (day === todayKey && nowMinutes < end) continue;   // still in progress
        var lastIn = Calc.toMinutes(s.events[s.events.length - 1].t);
        // An arrival after the end (the user confirmed an out-of-hours punch)
        // cannot be closed before it began; close it where it started instead.
        var closeAt = Math.max(end, lastIn == null ? end : lastIn);
        s.events.push({ k: 'out', t: Calc.toHHMM(closeAt), auto: true });
        dirty[day.slice(0, 7)] = true;
      }
    }
    var months = Object.keys(dirty);
    for (var k = 0; k < months.length; k++) await set('m:' + months[k], monthCache[months[k]]);
    return months.length > 0;
  }

  // --------------------------------------------------------- backup / restore
  async function exportAll() {
    var payload = {
      format: 'otzaria-seder-tracker',
      version: 1,
      schema: SCHEMA,
      exportedAt: new Date().toISOString(),
      settings: settings,
      months: {}
    };
    var res = await Otzaria.call('storage.list', {});
    var keys = (res.success && res.data) ? res.data : [];
    for (var i = 0; i < keys.length; i++) {
      var k = typeof keys[i] === 'string' ? keys[i] : (keys[i] && keys[i].key);
      if (!k || k.indexOf('m:') !== 0) continue;
      var name = k.slice(2);
      // Otzaria's call budget refills slowly enough that one fetch per month can
      // strand a long history mid-backup. A cached month is the same data that
      // fetch would return, so only the months nobody opened cost a call. The
      // copy matters: the cache stays live and later edits must not reach into
      // a backup that was already taken.
      payload.months[name] = monthCache[name] ? clone(monthCache[name]) : await get(k);
    }
    return payload;
  }

  /** How much is actually stored, for the settings screen to show. */
  async function dataStats() {
    var res = await Otzaria.call('storage.list', {});
    var keys = (res.success && res.data) ? res.data : [];
    var months = 0;
    for (var i = 0; i < keys.length; i++) {
      var k = typeof keys[i] === 'string' ? keys[i] : (keys[i] && keys[i].key);
      if (k && k.indexOf('m:') === 0) months++;
    }
    return { months: months, lastBackupAt: settings && settings.lastBackupAt };
  }

  async function noteBackupTaken() {
    settings.lastBackupAt = new Date().toISOString();
    return set('settings', settings);
  }

  async function importAll(payload) {
    if (!payload || payload.format !== 'otzaria-seder-tracker') {
      throw new Error('הקובץ אינו קובץ גיבוי של שמירת סדרים');
    }
    // A restore is the one operation here that overwrites existing records, so
    // the state it replaces is kept aside first and can be put back.
    await set(SNAPSHOT_KEY, await exportAll());

    if (payload.settings) {
      settings = adoptSettings(payload.settings);
      await set('settings', settings);
    }
    monthCache = {};
    var months = payload.months || {};
    var names = Object.keys(months);
    for (var i = 0; i < names.length; i++) {
      var month = months[names[i]] || {};
      migrateMonth(month);
      await set('m:' + names[i], month);
      monthCache[names[i]] = month;
    }
    return names.length;
  }

  async function hasUndo() {
    var snap = await get(SNAPSHOT_KEY);
    return snap && snap.format === 'otzaria-seder-tracker' ? snap.exportedAt : null;
  }

  /** Put back whatever the last restore replaced. */
  async function undoRestore() {
    var snap = await get(SNAPSHOT_KEY);
    if (!snap || snap.format !== 'otzaria-seder-tracker') {
      throw new Error('אין מצב קודם לשחזור');
    }
    settings = adoptSettings(snap.settings);
    await set('settings', settings);
    monthCache = {};
    var months = snap.months || {};
    var names = Object.keys(months);
    for (var i = 0; i < names.length; i++) {
      await set('m:' + names[i], months[names[i]]);
      monthCache[names[i]] = months[names[i]];
    }
    // Months the restore introduced were not in the snapshot, so putting the
    // snapshot back has to remove them too - otherwise "undo" would leave the
    // imported file's extra months behind.
    var res = await Otzaria.call('storage.list', {});
    var keys = (res.success && res.data) ? res.data : [];
    for (var j = 0; j < keys.length; j++) {
      var k = typeof keys[j] === 'string' ? keys[j] : (keys[j] && keys[j].key);
      if (!k || k.indexOf('m:') !== 0) continue;
      if (!Object.prototype.hasOwnProperty.call(months, k.slice(2))) {
        await Otzaria.call('storage.remove', { key: k });
      }
    }
    await Otzaria.call('storage.remove', { key: SNAPSHOT_KEY });
    return names.length;
  }

  function clearCache() { monthCache = {}; }

  return {
    ALL_SEDER_IDS: ALL_SEDER_IDS,
    MAX_SEDARIM: MAX_SEDARIM,
    sederIds: sederIds,
    sederIdsFor: sederIdsFor,
    sederIdsOfPeriod: sederIdsOfPeriod,
    sederIdsOn: sederIdsOn,
    sederIdsIn: sederIdsIn,
    freeSederId: freeSederId,
    addSeder: addSeder,
    removeSeder: removeSeder,
    setDaySedarim: setDaySedarim,
    sederRunsOn: sederRunsOn,
    setSederDay: setSederDay,
    setSederDayOn: setSederDayOn,
    defaultSettings: defaultSettings,
    defaultGrades: defaultGrades,
    loadSettings: loadSettings,
    getSettings: getSettings,
    saveSettings: saveSettings,
    scheduleFor: scheduleFor,
    defFor: defFor,
    hoursFor: hoursFor,
    updateSchedule: updateSchedule,
    scheduleEntries: scheduleEntries,
    removeScheduleEntry: removeScheduleEntry,
    daysRecordedBefore: daysRecordedBefore,
    daysRecordedFrom: daysRecordedFrom,
    clone: clone,
    isNoSederRange: isNoSederRange,
    periodFor: periodFor,
    periodList: periodList,
    findPeriod: findPeriod,
    addPeriod: addPeriod,
    updatePeriod: updatePeriod,
    removePeriod: removePeriod,
    hidePeriod: hidePeriod,
    daysRecordedIn: daysRecordedIn,
    clearRecordsIn: clearRecordsIn,
    isOffDay: isOffDay,
    loadMonth: loadMonth,
    loadRange: loadRange,
    dayRecord: dayRecord,
    sederRecord: sederRecord,
    updateSeder: updateSeder,
    punch: punch,
    autoClose: autoClose,
    exportAll: exportAll,
    importAll: importAll,
    dataStats: dataStats,
    noteBackupTaken: noteBackupTaken,
    hasUndo: hasUndo,
    undoRestore: undoRestore,
    clearCache: clearCache
  };
})();
