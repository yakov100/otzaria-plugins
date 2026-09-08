/* The arrival reminder.
 *
 * Recording an arrival is a five-second job that has to happen at one exact
 * moment, and the plugin's own tab is the last place the user is looking at
 * that moment - they came to Otzaria to learn, not to file attendance. So the
 * plugin offers the arrival where the user already is: a message from the
 * background instance, inside the app, with nothing to open.
 *
 * Two host facts shape everything below.
 *
 * A tappable message - one where the tap itself records the arrival - exists
 * only from 0.9.97. On an older host the same message is shown without it, as a
 * reminder to open the plugin, so the feature degrades rather than disappears.
 * The host version is read at run time, not assumed from `minAppVersion`.
 *
 * The background instance runs alongside the visible tab rather than instead of
 * it, so the records this module reads may have been changed under it by the
 * user punching in on the month screen. Nothing here trusts a cache: the
 * settings and the day are re-read from storage before the question is decided.
 * Those reads are rationed by `wake`, which answers the common case - no seder
 * running, or one already dealt with - from memory alone.
 */
var Reminder = (function () {

  // Which seder the user has already been asked about. One key is enough: the
  // question is only ever about the seder running now, and the clock only moves
  // forward, so a newer mark can never be one we still need.
  var ASKED_KEY = 'reminder:asked';
  // Named rather than left to default, so a tap can never be confused with some
  // other message this plugin might show later.
  var TAP_EVENT = 'seder.arrivalTapped';
  var TAPPABLE_FROM = '0.9.97';
  // How stale the in-memory copy of the settings may get before the cheap
  // pre-check stops being trusted. It used to be five minutes, on the reasoning
  // that an old timetable is invisible - but it is exactly the timetable the
  // user edits when they want the reminder to fire, and five minutes of holding
  // the old one is five minutes of silence with no way to tell why. Fifteen
  // seconds costs one storage read per wake-up and removes the whole class.
  var SETTINGS_TTL_MS = 15000;

  var settingsReadAt = 0;
  var askedMark = null;
  var asking = false;

  function nowMinutes() {
    var n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  }

  /** Compare two dotted version strings numerically. */
  function cmpVersion(a, b) {
    var x = String(a || '').split('.'), y = String(b || '').split('.');
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  /* Asked rather than remembered. The answer cannot change while the app runs,
     but the call is cheap and reached at most twice a day, and a value cached
     here would be one no test and no reinstall could ever correct. */
  async function hostAtLeast(want) {
    var res = await Otzaria.call('app.getInfo');
    var v = (res && res.success && res.data && res.data.version) || '0';
    return cmpVersion(v, want) >= 0;
  }

  async function getAsked() {
    var res = await Otzaria.call('storage.get', { key: ASKED_KEY });
    return (res && res.success) ? res.data : null;
  }

  /**
   * The seder whose hours contain `now`, or null.
   *
   * Null on an off day and in the gap between the two sedarim, which is the
   * whole of "do not disturb outside the hours".
   */
  function windowNow(dayKey, now) {
    if (Model.isOffDay(dayKey)) return null;
    var ids = Model.sederIdsFor(dayKey);
    for (var i = 0; i < ids.length; i++) {
      var def = Model.defFor(ids[i], dayKey);
      var s = Calc.toMinutes(def.start), e = Calc.toMinutes(def.end);
      if (s != null && e != null && now >= s && now <= e) return def;
    }
    return null;
  }

  /** The next minute today at which a seder begins, or null if none is left. */
  function nextStart(dayKey, now) {
    if (Model.isOffDay(dayKey)) return null;
    var soonest = null;
    var ids = Model.sederIdsFor(dayKey);
    for (var i = 0; i < ids.length; i++) {
      var s = Calc.toMinutes(Model.defFor(ids[i], dayKey).start);
      if (s == null || s <= now) continue;
      if (soonest === null || s < soonest) soonest = s;
    }
    return soonest;
  }

  /**
   * Put the question in front of the user, on whichever surface this host has
   * that can carry an answer.
   *
   * From 0.9.97 that is the message itself: a tap on it records the arrival,
   * and the message stays out of the way at the bottom of the screen until
   * then. Before 0.9.97 a message cannot be tapped, and a dialog is the only
   * surface with a button on it - more interruptive, and the price of being
   * able to answer at all. The dialog's buttons are the host's own and cannot
   * be relabelled, so the question is phrased for a plain yes.
   */
  async function show(def, dayKey) {
    var opened = def.label + ' התחיל ב־' + def.start;
    if (await hostAtLeast(TAPPABLE_FROM)) {
      // Kept to one short line. Otzaria draws this strip itself and sizes it to
      // the text, so every word costs screen: the opening time and the "no
      // arrival recorded yet" both said what the plugin's own screen already
      // says, and wrapped the strip onto a second line to say it. The one word
      // that earns its place is "here": a bare "tap to record" was read as an
      // instruction to go open the plugin's own tab and record there.
      var tappable = await Otzaria.call('ui.showMessage', {
        message: def.label + ' התחיל · לחצו כאן לרישום',
        tapEvent: TAP_EVENT,
        tapPayload: { dayKey: dayKey, sederId: def.id }
      });
      return !!(tappable && tappable.success);
    }
    var dlg = await Otzaria.call('ui.showConfirm', {
      title: opened,
      // No time is named. The dialog can sit unanswered for a while, and the
      // arrival is recorded at the moment it is answered - a question that
      // promised 22:53 and wrote 22:58 would be lying about the record.
      content: 'טרם נרשמה הגעה. לרשום אותה עכשיו?'
    });
    if (dlg && dlg.success) {
      if (dlg.data && dlg.data.confirmed) await record(dayKey, def.id);
      return true;
    }
    // The host refused the dialog. Not every surface is available from every
    // instance, and a reminder that vanishes because its preferred surface was
    // unavailable is worse than a plainer one: the message is what this plugin
    // showed before there was a button, and it is known to work from here.
    var msg = await Otzaria.call('ui.showMessage', {
      message: def.label + ' התחיל · פתחו את שמירת סדרים לרישום'
    });
    return !!(msg && msg.success);
  }

  /**
   * Write the arrival, at the clock time the user answered.
   *
   * The month is re-read first because this can run in an instance whose cache
   * predates the punch - the user may have recorded the arrival in the plugin's
   * own tab while the reminder was still on screen. A seder that already has
   * events is left alone rather than punched a second time, which would read as
   * a departure.
   */
  async function record(dayKey, sederId) {
    await Model.loadSettings();
    Model.clearCache();
    await Model.loadMonth(dayKey.slice(0, 7));

    var rec = Model.sederRecord(dayKey, sederId);
    if (rec && rec.events && rec.events.length) {
      return Otzaria.call('ui.showMessage', { message: 'ההגעה כבר נרשמה' });
    }
    var at = Calc.toHHMM(nowMinutes());
    await Model.punch(dayKey, sederId, at);
    return Otzaria.call('ui.showSuccess', { message: 'נרשמה הגעה ב־' + at });
  }

  /**
   * Decide, from storage, whether to ask - and ask.
   *
   * The mark is written only once the question has actually reached the user.
   * It used to be written first, to stop two wake-ups arriving together from
   * asking twice - but that also meant a question the host refused to show
   * counted as asked, and the seder was then silently skipped for the rest of
   * the day, with nothing anywhere to say why. The double-ask is held off by
   * `asking` instead, which costs nothing and cannot outlive the attempt.
   */
  async function check() {
    await Model.loadSettings();
    settingsReadAt = Date.now();
    var s = Model.getSettings();
    if (!s.reminder || !s.reminder.enabled) return false;

    var dayKey = Hebcal.todayKey();
    // Whether a seder is running is answerable from the timetable alone, and on
    // all but two wake-ups a day the answer is no. Asking it first keeps the
    // routine cost of a wake-up at the one settings read above, which is what
    // makes it affordable to wake up every minute.
    var def = windowNow(dayKey, nowMinutes());
    if (!def) return false;

    // The visible tab may have recorded an arrival since this instance last
    // looked, and a reminder for a seder already punched into is exactly the
    // nagging the feature is supposed to avoid.
    Model.clearCache();
    await Model.loadMonth(dayKey.slice(0, 7));
    var rec = Model.sederRecord(dayKey, def.id);
    if (rec && ((rec.events && rec.events.length) || rec.absent)) return false;

    var mark = dayKey + ':' + def.id;
    askedMark = await getAsked();
    if (askedMark === mark || asking) return false;

    asking = true;
    try {
      if (!await show(def, dayKey)) return false;
    } finally {
      asking = false;
    }
    askedMark = mark;
    await Otzaria.call('storage.set', { key: ASKED_KEY, value: mark });
    return true;
  }

  /**
   * The entry point every wake-up goes through - the timer, app startup, and
   * the user's own movement around Otzaria.
   *
   * Most wake-ups can be answered without touching the host at all: outside the
   * hours of both sedarim, and once this seder has been asked about, no reading
   * of storage could change the answer. Only when the in-memory picture says a
   * seder is running unasked does the full check pay for a fresh read - twice a
   * day in practice.
   *
   * Errors are swallowed. A failed reminder must not take down the instance it
   * runs in, and the background one has nobody to report to.
   */
  async function wake(force) {
    try {
      var s = Model.getSettings();
      var fresh = s && (Date.now() - settingsReadAt) < SETTINGS_TTL_MS;
      if (!force && fresh) {
        if (!s.reminder || !s.reminder.enabled) return false;
        var dayKey = Hebcal.todayKey();
        var def = windowNow(dayKey, nowMinutes());
        if (!def) return false;
        if (askedMark === dayKey + ':' + def.id) return false;
      }
      return await check();
    } catch (e) {
      return false;
    }
  }

  /** A tap on a 0.9.97 message. The payload says which seder it was about. */
  async function handleTap(data) {
    var p = (data && data.payload) || {};
    if (!p.dayKey || !p.sederId) return;
    return record(p.dayKey, p.sederId);
  }

  return {
    TAP_EVENT: TAP_EVENT,
    wake: wake,
    check: check,
    handleTap: handleTap,
    record: record,
    windowNow: windowNow,
    nextStart: nextStart,
    nowMinutes: nowMinutes
  };
})();
