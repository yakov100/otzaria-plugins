/* Browser host: stands in for Otzaria so the unchanged plugin runs as a page.

   The plugin talks to its host only through window.Otzaria (call / on). This
   file answers those calls the way a browser can:

     storage.*        localStorage, under a prefix of our own
     ui.show*         a message strip drawn by the page; a tap on one raises
                      ui.messageClicked exactly as Otzaria does
     ui.showConfirm   a dialog drawn by the page, in the plugin's own style
     fs.pickUserFile  the browser's file picker; fs.readTextFile reads it
     theme            the device's light/dark setting

   The page runs twice, like the plugin: the visible copy runs app.js, and a
   hidden copy of the same file (an iframe, `?seder-bg=1`) runs background.js -
   the plugin's background instance, reminder timer and all. Both copies share
   the same storage, so each re-reads rather than trusting memory, as they do
   inside Otzaria. The hidden copy's messages are drawn by the visible one, and
   when they are allowed and the page is out of sight, also as a notification
   of the device.
*/
'use strict';

var WebHost = (function () {

  var BG = /[?&]seder-bg=1\b/.test(location.search);
  var KEY = 'seder-tracker:';
  var handlers = {};
  var BASE_PERMISSIONS = [
    'app.info.read', 'plugin.storage.read', 'plugin.storage.write', 'ui.feedback',
    'fs.user_files.read'
  ];

  function ok(data) { return Promise.resolve({ success: true, data: data === undefined ? null : data, error: null }); }
  function fail(code, message) {
    return Promise.resolve({ success: false, data: null, error: { code: code, message: message, category: 'host' } });
  }

  function emit(evt, payload) {
    (handlers[evt] || []).slice().forEach(function (h) {
      try {
        var r = h(payload);
        if (r && r.catch) r.catch(function (e) { console.error(evt, e); });
      } catch (e) { console.error(evt, e); }
    });
  }

  // ---------------------------------------------------------------- storage
  function storageCall(method, p) {
    try {
      switch (method) {
        case 'storage.get': {
          var raw = localStorage.getItem(KEY + p.key);
          return ok(raw == null ? null : JSON.parse(raw));
        }
        case 'storage.set':
          if (p.value === null || p.value === undefined) return fail('error.invalid_params', 'value must not be null');
          localStorage.setItem(KEY + p.key, JSON.stringify(p.value));
          return ok(true);
        case 'storage.remove':
          localStorage.removeItem(KEY + p.key);
          return ok(true);
        case 'storage.list': {
          var keys = [];
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k && k.indexOf(KEY) === 0) keys.push(k.slice(KEY.length));
          }
          return ok(keys);
        }
      }
    } catch (e) {
      // Private windows and full storage both end here.
      return fail('error.storage', 'הדפדפן לא מאפשר לשמור נתונים (' + (e && e.name || e) + ').');
    }
  }

  // ------------------------------------------------------------------ theme
  var LIGHT = {
    primary: '#6750A4', onPrimary: '#FFFFFF', secondary: '#625B71', onSecondary: '#FFFFFF',
    surface: '#FFFBFE', onSurface: '#1C1B1F', onSurfaceVariant: '#49454F',
    surfaceContainerHigh: '#ECE6F0', surfaceContainerHighest: '#E6E0E9',
    error: '#B3261E', onError: '#FFFFFF', outline: '#79747E'
  };
  var DARK = {
    primary: '#D0BCFF', onPrimary: '#381E72', secondary: '#CCC2DC', onSecondary: '#332D41',
    surface: '#1C1B1F', onSurface: '#E6E1E5', onSurfaceVariant: '#CAC4D0',
    surfaceContainerHigh: '#2B2930', surfaceContainerHighest: '#36343B',
    error: '#F2B8B5', onError: '#601410', outline: '#938F99'
  };
  var darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function theme() {
    var dark = !!(darkQuery && darkQuery.matches);
    return { mode: dark ? 'dark' : 'light', colorScheme: dark ? DARK : LIGHT };
  }

  // ---------------------------------------------------------- notifications
  function notifySupported() { return typeof Notification !== 'undefined'; }
  function notifyGranted() { return notifySupported() && Notification.permission === 'granted'; }
  function permissions() {
    // The settings screen warns when this one is missing; here it stands for
    // "the reminder can reach the user while the page is out of sight".
    return notifyGranted() ? BASE_PERMISSIONS.concat(['app.run_on_startup']) : BASE_PERMISSIONS.slice();
  }
  var lastPermission = notifySupported() ? Notification.permission : 'unsupported';
  function recheckPermission() {
    var now = notifySupported() ? Notification.permission : 'unsupported';
    if (now === lastPermission) return;
    lastPermission = now;
    emit('plugin.permissions_changed', { permissions: permissions() });
  }

  /** The warning under the reminder switch, in place of Otzaria's. */
  function notifyWarnHtml() {
    if (!notifySupported()) {
      return '<div class="warn">הדפדפן הזה אינו תומך בהתראות, ולכן התזכורת תופיע רק בתוך הדף עצמו.</div>';
    }
    if (Notification.permission === 'denied') {
      return '<div class="warn">ההתראות של הדף חסומות בדפדפן, ולכן כשהדף ברקע התזכורת תופיע רק בתוכו. ' +
        'לביטול החסימה: סמל המנעול או הקובץ שליד הכתובת ← התראות ← לאפשר.</div>';
    }
    return '<div class="warn">ההתראות של הדף כבויות, ולכן כשהדף ברקע התזכורת תופיע רק בתוכו. ' +
      '<button class="link-btn" type="button" id="web-allow-notify">להפעלת התראות</button></div>';
  }

  // ------------------------------------------------ message strip (visible)
  var toastBox = null;
  function ensureToastBox() {
    if (toastBox) return toastBox;
    toastBox = document.createElement('div');
    toastBox.className = 'web-toasts';
    toastBox.setAttribute('role', 'status');
    toastBox.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastBox);
    return toastBox;
  }

  function tap(payload) {
    var data = { payload: payload };
    emit('ui.messageClicked', data);
    var f = bgFrame && bgFrame.contentWindow;
    if (f && f.WebHost) f.WebHost._emit('ui.messageClicked', data);
  }

  function showToast(method, p) {
    var box = ensureToastBox();
    var kind = method === 'ui.showError' ? 'is-error' : method === 'ui.showSuccess' ? 'is-success' : '';
    var payload = p.tapPayload || null;
    // The reminder waits for its answer; everything else goes away by itself.
    var sticky = !!(payload && payload.kind === 'arrival');
    var el = document.createElement('div');
    el.className = 'web-toast ' + kind + (payload ? ' is-tappable' : '');
    var text = document.createElement('span');
    text.className = 'web-toast-text';
    text.textContent = String(p.message || '');
    el.appendChild(text);
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'web-toast-close';
    close.title = 'סגירה';
    close.textContent = '✕';
    el.appendChild(close);

    var timer = null;
    function remove() {
      if (timer) clearTimeout(timer);
      if (el.parentNode) el.parentNode.removeChild(el);
    }
    close.addEventListener('click', function (e) { e.stopPropagation(); remove(); });
    if (payload) {
      el.addEventListener('click', function () { remove(); tap(payload); });
    }
    // One of each kind at a time: a newer message replaces an older plain one.
    var olds = box.querySelectorAll('.web-toast:not(.is-sticky)');
    for (var i = 0; i < olds.length; i++) olds[i].parentNode.removeChild(olds[i]);
    if (sticky) el.classList.add('is-sticky');
    box.appendChild(el);
    if (!sticky) timer = setTimeout(remove, payload ? 8000 : 4500);

    if (sticky && notifyGranted() && (document.hidden || !document.hasFocus())) {
      try {
        var n = new Notification('שמירת סדרים', { body: String(p.message || ''), tag: 'seder-arrival', requireInteraction: true });
        n.onclick = function () {
          try { window.focus(); } catch (e) { /* ignore */ }
          n.close();
          remove();
          tap(payload);
        };
      } catch (e) { /* the strip above is still there */ }
    }
    return ok(true);
  }

  // ------------------------------------------------------- confirm dialog
  var dialogOpen = false;
  function showConfirm(p) {
    if (dialogOpen) return fail('error.busy', 'another dialog is open');
    dialogOpen = true;
    return new Promise(function (resolve) {
      var scrim = document.createElement('div');
      scrim.className = 'scrim web-confirm';
      scrim.innerHTML =
        '<div class="panel is-narrow" role="alertdialog" aria-modal="true">' +
          '<header class="panel-head"><h2 class="panel-title"></h2></header>' +
          '<div class="panel-body web-confirm-body"></div>' +
          '<footer class="panel-foot">' +
            '<button class="btn is-primary" type="button" data-a="ok">אישור</button>' +
            '<button class="btn" type="button" data-a="cancel">ביטול</button>' +
          '</footer>' +
        '</div>';
      scrim.querySelector('.panel-title').textContent = String(p.title || '');
      scrim.querySelector('.web-confirm-body').textContent = String(p.content || '');
      document.body.appendChild(scrim);
      var before = document.activeElement;

      function done(confirmed) {
        document.removeEventListener('keydown', onKey, true);
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        dialogOpen = false;
        if (before && before.focus) { try { before.focus(); } catch (e) { /* gone */ } }
        resolve({ success: true, data: { confirmed: confirmed }, error: null });
      }
      // Captured first, so Escape closes this and not the day panel beneath.
      function onKey(e) {
        if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); done(false); }
      }
      document.addEventListener('keydown', onKey, true);
      scrim.addEventListener('click', function (e) {
        var a = e.target.getAttribute && e.target.getAttribute('data-a');
        if (a === 'ok') done(true);
        else if (a === 'cancel') done(false);
      });
      scrim.querySelector('[data-a="ok"]').focus();
    });
  }

  // -------------------------------------------------------------- files
  var picked = {};
  var pickSeq = 0;
  function pickUserFile(p) {
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file';
      var ext = (p.extensions || []).map(function (x) { return '.' + x; });
      if (ext.length) input.accept = ext.join(',');
      input.style.display = 'none';
      document.body.appendChild(input);
      var settled = false;
      function finish(file) {
        if (settled) return;
        settled = true;
        window.removeEventListener('focus', onFocus);
        if (input.parentNode) input.parentNode.removeChild(input);
        if (!file) { resolve({ success: true, data: { cancelled: true }, error: null }); return; }
        var token = 'f' + (++pickSeq);
        picked[token] = file;
        resolve({ success: true, data: { cancelled: false, token: token, name: file.name, size: file.size }, error: null });
      }
      input.addEventListener('change', function () { finish(input.files && input.files[0]); });
      input.addEventListener('cancel', function () { finish(null); });
      // Browsers without the cancel event: the window gets focus back when
      // the picker closes, and a choice, if any, arrives just before that.
      function onFocus() { setTimeout(function () { if (!(input.files && input.files.length)) finish(null); }, 800); }
      window.addEventListener('focus', onFocus);
      input.click();
    });
  }
  function readTextFile(p) {
    var file = picked[p.token];
    if (!file) return fail('error.not_found', 'unknown file');
    delete picked[p.token];
    return file.text().then(function (t) { return { success: true, data: t, error: null }; },
                            function (e) { return { success: false, data: null, error: { code: 'error.io', message: String(e) } }; });
  }

  // ------------------------------------------------------ background copy
  var bgFrame = null;
  var sleeping = false;      // in the hidden copy: background.js said "done for now"
  var midnightTimer = null;

  /** Hidden copy: someone may be at the page, or the rules may have changed. */
  function poke() {
    if (!BG) return;
    if (sleeping) {
      sleeping = false;
      if (midnightTimer) { clearTimeout(midnightTimer); midnightTimer = null; }
      emit('plugin.boot', bootPayload());
    } else {
      emit('navigation.changed', {});
    }
  }

  function backgroundDone() {
    sleeping = true;
    // Otzaria raises the instance again at its next startup; a page left open
    // overnight has no startup, so the new day does it instead.
    var now = new Date();
    var next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 1, 0);
    if (midnightTimer) clearTimeout(midnightTimer);
    midnightTimer = setTimeout(poke, Math.max(60000, next - now));
    return ok(true);
  }

  // ------------------------------------------------------------ dispatch
  function call(method, p) {
    p = p || {};
    if (method.indexOf('storage.') === 0) return storageCall(method, p);
    switch (method) {
      case 'app.getInfo':
        return ok({ version: 'web', buildNumber: '0', platform: 'web' });
      case 'ui.showMessage':
      case 'ui.showSuccess':
      case 'ui.showError':
        if (BG) {
          var top = parent && parent !== window && parent.WebHost;
          return top ? top._toast(method, p) : fail('error.unavailable', 'no page to show it on');
        }
        return showToast(method, p);
      case 'ui.showConfirm':
      case 'ui.showWarning':
        if (BG) return fail('error.unavailable', 'no dialogs in the background');
        return showConfirm(p);
      case 'fs.pickUserFile':
        return pickUserFile(p);
      case 'fs.readTextFile':
        return readTextFile(p);
      case 'plugin.backgroundDone':
        return BG ? backgroundDone() : ok(true);
      default:
        return fail('error.unknown_method', method);
    }
  }

  function bootPayload() {
    return {
      plugin: { id: 'com.otzaria.seder-tracker', version: WEB_BUILD.base },
      app: { version: 'web', platform: 'web', locale: 'he-IL', textDirection: 'rtl',
             runMode: BG ? 'background' : 'foreground' },
      theme: theme(),
      permissions: permissions(),
      connectivity: { isOfflineMode: true, hasNetwork: false, isOnline: false }
    };
  }

  window.Otzaria = {
    on: function (evt, cb) { (handlers[evt] = handlers[evt] || []).push(cb); },
    off: function (evt, cb) {
      if (!handlers[evt]) return;
      handlers[evt] = handlers[evt].filter(function (h) { return h !== cb; });
    },
    call: call
  };

  // -------------------------------------------------------------- start
  function startVisible() {
    emit('plugin.boot', bootPayload());

    if (darkQuery) {
      var onScheme = function () { emit('theme.changed', theme()); };
      if (darkQuery.addEventListener) darkQuery.addEventListener('change', onScheme);
      else if (darkQuery.addListener) darkQuery.addListener(onScheme);
    }

    document.addEventListener('click', function (e) {
      if (e.target && e.target.id === 'web-allow-notify' && notifySupported()) {
        Notification.requestPermission().then(recheckPermission, recheckPermission);
      }
    });

    // Back to the page: what another tab or the hidden copy wrote while it was
    // out of sight is read again - the plugin's own `plugin.resumed`.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { recheckPermission(); emit('plugin.resumed', {}); }
      pokeBg();
    });
    window.addEventListener('focus', function () { recheckPermission(); pokeBg(); });

    // Another tab, or the hidden copy, changed the records. The mark of which
    // seder was asked about changes nothing on screen.
    var storageTimer = null;
    window.addEventListener('storage', function (e) {
      if (e.key && (e.key.indexOf(KEY) !== 0 || e.key === KEY + 'reminder:asked')) return;
      clearTimeout(storageTimer);
      storageTimer = setTimeout(function () { emit('plugin.resumed', {}); }, 300);
    });

    // User movement, for the hidden copy - Otzaria's navigation.changed.
    var lastPoke = 0;
    function pokeBg() {
      var now = Date.now();
      if (now - lastPoke < 10000) return;
      lastPoke = now;
      var f = bgFrame && bgFrame.contentWindow;
      if (f && f.WebHost) f.WebHost._poke();
    }
    ['click', 'keydown'].forEach(function (t) { document.addEventListener(t, pokeBg, true); });

    // The hidden copy starts once the visible one has had its first read.
    setTimeout(function () {
      var url = location.href.split('#')[0];
      url += (url.indexOf('?') < 0 ? '?' : '&') + 'seder-bg=1';
      bgFrame = document.createElement('iframe');
      bgFrame.className = 'web-bg';
      bgFrame.setAttribute('aria-hidden', 'true');
      bgFrame.tabIndex = -1;
      bgFrame.src = url;
      document.body.appendChild(bgFrame);
    }, 1500);
  }

  function startBackground() {
    // The visible copy saved new settings: re-plan now instead of at the next
    // minute, and wake up if the day had been given up on.
    window.addEventListener('storage', function (e) {
      if (e.key === KEY + 'settings' || e.key === KEY + 'reminder:enabled') poke();
    });
    emit('plugin.boot', bootPayload());
  }

  return {
    BG: BG,
    notifyWarnHtml: notifyWarnHtml,
    start: function () { if (BG) startBackground(); else startVisible(); },
    _emit: emit,
    _toast: showToast,
    _poke: poke
  };
})();
