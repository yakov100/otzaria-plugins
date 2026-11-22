/* Builds the browser edition of שמירת סדרים: one self-contained HTML file.

   The plugin's own files are read as they are - nothing in seder-tracker/ is
   edited - and only a handful of sentences that speak about Otzaria are
   swapped for ones that speak about the page. Each swap must match exactly
   once, so a change to the plugin's wording stops the build instead of
   silently shipping the old sentence.

   Usage:  node seder-tracker-web/build.js
*/
'use strict';

var fs = require('fs');
var path = require('path');

// The page's own version. Separate from the plugin's; see version-numbering:
// at most three components, each a single digit.
var WEB_VERSION = '1.0.7';

var ROOT = path.join(__dirname, '..', 'seder-tracker');
var OUT = path.join(__dirname, 'שמירת-סדרים.html');

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function readHere(rel) { return fs.readFileSync(path.join(__dirname, rel), 'utf8'); }

var manifest = JSON.parse(read('manifest.json'));
var BASE = manifest.version;

var SWAPS = {
  'js/app.js': [
    ['להזכיר בתוך אוצריא כשסדר התחיל וטרם נרשמה הגעה',
     'להזכיר כשסדר התחיל וטרם נרשמה הגעה'],
    ['היא נשענת על ההרשאה "הרצה ברקע" של התוסף באוצריא.',
     'היא מופיעה כל עוד הדף הזה פתוח, גם כשהוא בלשונית ברקע.'],
    ['\'<div class="warn">ההרשאה "הרצה ברקע" כבויה כרגע, ולכן התזכורת לא תופיע. להדלקה: תוספים ← שמירת סדרים ← הרשאות.</div>\'',
     'WebHost.notifyWarnHtml()'],
    ['הנתונים נשמרים אצל אוצריא לפי מזהה התוסף ולא לפי הגרסה, ולכן \' +',
     'הנתונים נשמרים בדפדפן הזה בלבד. דפדפן אחר או מכשיר אחר לא יראו אותם. \' +'],
    ['\'התקנת גרסה חדשה על גבי הקיימת שומרת על הרישומים וההגדרות. הסרת התוסף כן מוחקת אותם — \' +',
     '\'גרסה חדשה של הדף שומרת על הרישומים כשהיא מחליפה את הקובץ הישן באותו מקום ובאותו שם. ' +
     '"ניקוי נתוני גלישה" בדפדפן כן מוחק אותם — \' +'],
    ['\'לפני הסרה כדאי להוריד גיבוי.</div>\' +',
     '\'לכן כדאי להוריד גיבוי מדי פעם. קובץ הגיבוי מתאים גם לתוסף "שמירת סדרים" באוצריא, בשני הכיוונים.</div>\' +'],
    ['כל הנתונים נשמרים במחשב זה בלבד.',
     'כל הנתונים נשמרים בדפדפן זה בלבד. גרסת דפדפן ' + WEB_VERSION + ', על בסיס התוסף ' + BASE + '.']
  ]
};

function swapped(rel) {
  var src = read(rel);
  (SWAPS[rel] || []).forEach(function (pair) {
    var n = src.split(pair[0]).length - 1;
    if (n !== 1) throw new Error(rel + ': expected exactly one "' + pair[0] + '", found ' + n);
    src = src.replace(pair[0], function () { return pair[1]; });
  });
  return src;
}

function inlineSafe(code, rel) {
  if (/<\/script/i.test(code)) throw new Error(rel + ' contains </script');
  return code;
}

// ------------------------------------------------------------------ the page
var index = read('index.html');
var body = index.slice(index.indexOf('<body>') + 6, index.indexOf('</body>'));
body = body.replace(/\s*<!--[^>]*?-->\s*(?=<script)/g, '\n').replace(/<script[^>]*><\/script>\s*/g, '');

var css = read('css/style.css') + '\n' + readHere('host.css');
var icon = fs.readFileSync(path.join(ROOT, 'icon', 'icon.png')).toString('base64');

// Loaded as plain scripts in both copies of the page.
var shared = ['js/hebcal.js', 'js/calc.js', 'js/model.js', 'js/reminder.js', 'js/export.js'];

var html = [
  '<!doctype html>',
  '<html lang="he" dir="rtl">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta name="color-scheme" content="light dark">',
  '<title>שמירת סדרים</title>',
  '<link rel="icon" type="image/png" href="data:image/png;base64,' + icon + '">',
  '<style>\n' + css + '\n</style>',
  '</head>',
  '<body>',
  body.trim(),
  '<script>var WEB_BUILD = ' + JSON.stringify({ version: WEB_VERSION, base: BASE }) + ';</script>',
  '<script>\n' + inlineSafe(readHere('host.js'), 'host.js') + '\n</script>'
];
shared.forEach(function (rel) {
  html.push('<script>/* ' + rel + ' */\n' + inlineSafe(read(rel), rel) + '\n</script>');
});
// Only one of these runs: the visible copy runs the screens, the hidden copy
// the reminder. Held as text until the page knows which copy it is.
html.push('<script type="text/plain" id="src-app">\n' + inlineSafe(swapped('js/app.js'), 'js/app.js') + '\n</script>');
html.push('<script type="text/plain" id="src-bg">\n' + inlineSafe(read('js/background.js'), 'js/background.js') + '\n</script>');
html.push('<script>\n' +
  '(function () {\n' +
  '  var s = document.createElement("script");\n' +
  '  s.textContent = document.getElementById(WebHost.BG ? "src-bg" : "src-app").textContent;\n' +
  '  document.body.appendChild(s);\n' +
  '  WebHost.start();\n' +
  '})();\n' +
  '</script>');
html.push('</body>', '</html>', '');

fs.writeFileSync(OUT, html.join('\n'), 'utf8');
console.log('built ' + path.relative(process.cwd(), OUT) + '  (web ' + WEB_VERSION + ', plugin ' + BASE + ', ' +
  Math.round(fs.statSync(OUT).size / 1024) + ' KB)');
