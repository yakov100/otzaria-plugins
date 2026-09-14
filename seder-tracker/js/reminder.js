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
 * The question is a tappable message: the tap itself records the arrival.
 * That needs a 0.9.97 host, which `minAppVersion` guarantees. If the host
 * still refuses the tappable strip, a plain message says the same thing
 * without the button, so the feature degrades rather than disappears.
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
  // The tap arrives as the SDK's own `ui.messageClicked`, the only event name
  // the host's validator accepts; the payload's `kind` says what the message
  // was about, so a tap can never be confused with another message this
  // plugin shows (the punch's undo rides on the same event).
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
   * Put the question in front of the user: the message itself. A tap on it
   * records the arrival, and until then it stays out of the way at the bottom
   * of the screen.
   *
   * Kept to one short line. Otzaria draws this strip itself and sizes it to
   * the text, so every word costs screen: the opening time and the "no
   * arrival recorded yet" both said what the plugin's own screen already
   * says, and wrapped the strip onto a second line to say it. The one word
   * that earns its place is "here": a bare "tap to record" was read as an
   * instruction to go open the plugin's own tab and record there.
   */
  async function show(def, dayKey) {
    var tappable = await Otzaria.call('ui.showMessage', {
      message: def.label + ' התחיל · לחצו כאן לרישום',
      tapPayload: { kind: 'arrival', dayKey: dayKey, sederId: def.id }
    });
    if (tappable && tappable.success) return true;
    // The host refused the tappable strip. Not every surface is available from
    // every instance, and a reminder that vanishes because its preferred
    // surface was unavailable is worse than a plainer one that has to be
    // followed up in the plugin's own tab.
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

    // The message can sit on screen for hours, or overnight. A tap that comes
    // after the seder ended - or on another day - must not write an arrival
    // into a seder that is over: the record would say the user came at 14:00
    // to a seder that ended at 13:00.
    var now = nowMinutes();
    var def = Model.defFor(sederId, dayKey);
    var s = Calc.toMinutes(def.start), e = Calc.toMinutes(def.end);
    if (dayKey !== Hebcal.todayKey() || s == null || e == null || now < s || now > e) {
      return Otzaria.call('ui.showMessage', { message: 'ההודעה כבר אינה עדכנית — לרישום פתחו את שמירת סדרים' });
    }
    var rec = Model.sederRecord(dayKey, sederId);
    if (rec && rec.events && rec.events.length) {
      return Otzaria.call('ui.showMessage', { message: 'ההגעה כבר נרשמה' });
    }
    var at = Calc.toHHMM(now);
    await Model.recordArrival(dayKey, sederId, at);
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
      // The mark is written before `asking` is released: a second wake-up
      // arriving between the two used to find neither and ask again.
      askedMark = mark;
      await Otzaria.call('storage.set', { key: ASKED_KEY, value: mark });
    } finally {
      asking = false;
    }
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
      // Swallowed, but not silently: a reminder that dies every minute with no
      // trace was the worst kind of quiet.
      if (typeof console !== 'undefined' && console.error) console.error('reminder', e);
      return false;
    }
  }

  /**
   * A `ui.messageClicked` for one of this plugin's messages. Only the
   * reminder's own is answered here; the payload says which seder it was about.
   */
  async function handleTap(data) {
    var p = (data && data.payload) || {};
    if (p.kind !== 'arrival' || !p.dayKey || !p.sederId) return;
    return record(p.dayKey, p.sederId);
  }

  return {

    wake: wake,
    check: check,
    handleTap: handleTap,
    record: record,
    windowNow: windowNow,
    nextStart: nextStart,
    nowMinutes: nowMinutes
  };
})();
