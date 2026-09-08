/* Development-only host stub. Never packaged - see .otzignore.

   Lets the plugin run in a plain browser by standing in for the injected
   window.Otzaria: storage goes to localStorage, dialogs go to the console,
   and plugin.boot is fired manually once the real scripts have loaded. */

(function () {
  var handlers = {};
  var KEY = 'otzstub:';

  function ok(data) { return Promise.resolve({ success: true, data: data, error: null }); }
  function err(code, message) {
    return Promise.resolve({ success: false, data: null, error: { code: code, message: message, category: 'validation' } });
  }

  window.__stubLog = [];

  window.Otzaria = {
    on: function (evt, cb) { (handlers[evt] = handlers[evt] || []).push(cb); },
    off: function (evt, cb) {
      if (!handlers[evt]) return;
      handlers[evt] = handlers[evt].filter(function (h) { return h !== cb; });
    },
    emit: function (evt, payload) {
      (handlers[evt] || []).forEach(function (h) { h(payload); });
    },
    call: function (method, payload) {
      payload = payload || {};
      window.__stubLog.push(method);
      switch (method) {
        case 'storage.get': {
          var raw = localStorage.getItem(KEY + payload.key);
          return ok(raw == null ? null : JSON.parse(raw));
        }
        case 'storage.set':
          if (payload.value === null) return err('error.invalid_params', 'value must not be null');
          localStorage.setItem(KEY + payload.key, JSON.stringify(payload.value));
          return ok(true);
        case 'storage.remove':
          localStorage.removeItem(KEY + payload.key);
          return ok(true);
        case 'storage.list': {
          var keys = [];
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k.indexOf(KEY) === 0) keys.push(k.slice(KEY.length));
          }
          return ok(keys);
        }
        case 'app.getInfo':
          return ok({ version: '0.9.97', buildNumber: '99701', platform: 'windows' });
        case 'ui.showMessage':
        case 'ui.showSuccess':
        case 'ui.showError':
          console.log('[' + method + ']', payload.message);
          return ok(true);
        case 'ui.showConfirm':
        case 'ui.showWarning':
          console.log('[' + method + ']', payload.title, payload.content);
          return ok({ confirmed: true });
        case 'fs.pickUserFile':
          return ok({ cancelled: true });
        case 'ui.exportPdf':
          return ok({ saved: false, name: null });
        default:
          return err('error.unknown_method', method);
      }
    }
  };

  window.__bootStub = function () {
    window.Otzaria.emit('plugin.boot', {
      plugin: { id: 'com.otzaria.seder-tracker', version: '1.0.0' },
      app: { version: '0.9.97', platform: 'windows', locale: 'he-IL', textDirection: 'rtl', runMode: 'foreground' },
      theme: {
        mode: 'light',
        colorScheme: {
          primary: '#6750A4', onPrimary: '#FFFFFF',
          secondary: '#625B71', onSecondary: '#FFFFFF',
          surface: '#FFFBFE', onSurface: '#1C1B1F', onSurfaceVariant: '#49454F',
          surfaceContainerHigh: '#ECE6F0', surfaceContainerHighest: '#E6E0E9',
          error: '#B3261E', onError: '#FFFFFF', outline: '#79747E'
        },
        typography: { fontFamily: 'FrankRuhlCLM', uiFontFamily: 'Rubik', fontSize: 18, lineHeight: 1.5 }
      },
      permissions: ['plugin.storage.read', 'plugin.storage.write', 'app.info.read', 'ui.feedback'],
      connectivity: { isOfflineMode: true, hasNetwork: false, isOnline: false }
    });
  };
})();
