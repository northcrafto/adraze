'use strict';
/* Körs i varje webbsidas kontext (isolerat). Sköter autofyll av sparade
 * inloggningar och fångar nya när du loggar in. Allt defensivt – får aldrig
 * krascha sidan. */
const { ipcRenderer } = require('electron');
/* adraze://-sidorna (adraze://adblock): blockerarens inställningar. Huvudprocessen kontrollerar
 * dessutom själv att anropen kommer från en adraze://-sida. */
if (location.protocol === 'adraze:') {
  try {
    const { contextBridge } = require('electron');
    const boot = ipcRenderer.sendSync('blockinst:boot') || { tema: 'light', sprak: 'sv' };
    try { localStorage.setItem('adraze-lang', boot.sprak || 'sv'); } catch {}
    contextBridge.exposeInMainWorld('locale', { load: (l) => ipcRenderer.sendSync('blockinst:locale', l) || {} });
    contextBridge.exposeInMainWorld('adraze', {
      boot: () => boot,
      hamta: () => ipcRenderer.invoke('blockinst:get'),
      satt: (nyckel, varde) => ipcRenderer.invoke('blockinst:set', nyckel, varde),
      pa: (on) => ipcRenderer.invoke('blockinst:pa', on),
      https: (on) => ipcRenderer.invoke('blockinst:https', on),
      uppdatera: () => ipcRenderer.invoke('blockinst:uppdatera'),
      taBortElement: (host, sel) => ipcRenderer.invoke('blockinst:ta-bort-element', host, sel),
      rapport: (data) => ipcRenderer.invoke('blockinst:rapport', data),
      onAndrat: (cb) => ipcRenderer.on('blockinst:andrat', () => cb()),
      onTema: (cb) => ipcRenderer.on('blockinst:tema', (_e, t) => cb(t)),
    });
  } catch (e) {}
}
/* Popunder-vakt: huvudprocessen får veta vad senaste klicket satt på (länk eller inte) INNAN
 * sidans egna hanterare hinner öppna något. En ny flik till en annan sajt tillåts sedan bara
 * om klicket satt på en riktig länk dit. Synkront så ordningen är garanterad. */
(function () {
  const report = (href, knapp) => { try { ipcRenderer.sendSync('page:click', { href: href || null, knapp: !!knapp }); } catch {} };
  const linkOf = (t) => { try { const a = t && t.closest ? t.closest('a[href]') : null; return a ? a.href : null; } catch { return null; } };
  // Satt klicket på en riktig, synlig knapp/länk? (Betalknappar som öppnar ett kassafönster.)
  // Piratsajternas popunder-trick klickar på en osynlig yta över hela sidan – den räknas inte.
  const knappOf = (t) => {
    try {
      const el = t && t.closest ? t.closest('button,a[href],[role="button"],input[type="submit"],input[type="button"],input[type="image"],label,summary') : null;
      if (!el) return false;
      const r = el.getBoundingClientRect(), vw = innerWidth || 1, vh = innerHeight || 1;
      if (r.width * r.height > vw * vh * 0.5) return false;      // "knapp" som täcker halva sidan = overlay
      const cs = getComputedStyle(el);
      return !(cs.opacity === '0' || cs.visibility === 'hidden');
    } catch { return false; }
  };
  window.addEventListener('pointerdown', (e) => { if (!e.isTrusted) return; report(linkOf(e.target), knappOf(e.target)); }, true);
  window.addEventListener('mousedown', (e) => { if (!e.isTrusted) return; report(linkOf(e.target), knappOf(e.target)); }, true);
  window.addEventListener('keydown', (e) => { if (!e.isTrusted) return; if (e.key === 'Enter' || e.key === ' ') report(linkOf(document.activeElement), knappOf(document.activeElement)); }, true);
})();

/* Få Säkerkoll att se ut EXAKT som riktiga Google Chrome för sajternas JavaScript
 * (t.ex. Googles inloggnings-BotGuard). Electron läcker skillnader mot Chrome:
 *   - window.chrome saknar loadTimes/csi/app  → vi lägger till dem
 *   - navigator.languages är duplicerat        → vi normaliserar
 *   - navigator.userAgentData sa "Chromium"    → vi säger även "Google Chrome"
 * Körs i sidans MAIN-world vid document-start via contextBridge.executeInMainWorld
 * (deterministiskt, inget DOM-injektions-race). */
try {
  const { contextBridge } = require('electron');
  contextBridge.executeInMainWorld({
    func: () => {
      try {
        if (window.chrome) {
          if (!window.chrome.loadTimes) window.chrome.loadTimes = function () { var t = (window.performance && performance.timing) || {}; var base = (t.navigationStart || Date.now()) / 1000; return { requestTime: base, startLoadTime: base, commitLoadTime: base + 0.05, finishDocumentLoadTime: base + 0.1, finishLoadTime: base + 0.15, firstPaintTime: base + 0.12, firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false, connectionInfo: 'h2' }; };
          if (!window.chrome.csi) window.chrome.csi = function () { var t = (window.performance && performance.timing) || {}; return { startE: Date.now(), onloadT: t.domContentLoadedEventEnd || Date.now(), pageT: (window.performance && performance.now()) || 0, tran: 15 }; };
          if (!window.chrome.app) window.chrome.app = { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }, getDetails: function () { return null; }, getIsInstalled: function () { return false; }, installState: function (cb) { if (typeof cb === 'function') setTimeout(function () { cb('not_installed'); }, 0); }, runningState: function () { return 'cannot_run'; } };
        }
        try { var langs = ['sv-SE', 'sv', 'en-US', 'en']; Object.defineProperty(Navigator.prototype, 'languages', { get: function () { return langs.slice(); }, configurable: true }); } catch (e) {}
        try {
          var ua = navigator.userAgent, v = (ua.match(/Chrome\/(\d+)/) || [])[1] || '150', fv = (ua.match(/Chrome\/([\d.]+)/) || [])[1] || v + '.0.0.0';
          var brands = [{ brand: 'Not;A=Brand', version: '8' }, { brand: 'Chromium', version: v }, { brand: 'Google Chrome', version: v }];
          var fvl = [{ brand: 'Not;A=Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: fv }, { brand: 'Google Chrome', version: fv }];
          var plat = (navigator.userAgentData && navigator.userAgentData.platform) || 'Windows';
          // Anpassa: sidopanel – en app i mobilvy har Androids UA; ledtrådarna ska säga samma sak
          var mob = /Android|Mobile/.test(ua); if (mob) plat = 'Android';
          var o = { brands: brands, mobile: mob, platform: plat, getHighEntropyValues: function () { return Promise.resolve({ architecture: mob ? '' : 'x86', bitness: mob ? '' : '64', brands: brands, fullVersionList: fvl, mobile: mob, model: mob ? 'K' : '', platform: plat, platformVersion: '', uaFullVersion: fv, wow64: false }); }, toJSON: function () { return { brands: brands, mobile: mob, platform: plat }; } };
          Object.defineProperty(Navigator.prototype, 'userAgentData', { get: function () { return o; }, configurable: true });
        } catch (e) {}
      } catch (e) {}
    }
  });
} catch (e) {}


function findFields(near) {
  // Lösenordsfältet i samma formulär som fältet man står i (annars sidans första synliga)
  const visible = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return true; } };
  const scope0 = (near && (near.form || near.closest('form'))) || document;
  let pws = Array.from(scope0.querySelectorAll('input[type=password]')).filter(visible);
  if (!pws.length && scope0 !== document) pws = Array.from(document.querySelectorAll('input[type=password]')).filter(visible);
  const pw = (near && near.type === 'password') ? near : pws[0];
  const scope = (pw && (pw.form || pw.closest('form'))) || scope0;
  const inputs = Array.from(scope.querySelectorAll('input')).filter(visible);
  let user = null;
  for (const inp of inputs) {
    if (inp === pw) break;
    const t = (inp.type || 'text').toLowerCase();
    if (['text', 'email', 'tel'].includes(t) || /user|email|e-?post|login|namn/i.test(inp.name || '')) user = inp;
  }
  if (!user) user = inputs.find((i) => i !== pw && ['text', 'email', 'tel'].includes((i.type || 'text').toLowerCase()) && /user|mail|login|namn|anv/i.test((i.name || '') + (i.id || '') + (i.autocomplete || ''))) || null;
  if (!pw && !user) return null;
  const all = pws.filter((x) => (x.form || null) === ((pw && pw.form) || null));
  return { pw: pw || null, user, all: all.length ? all : (pw ? [pw] : []), isSignup: all.length >= 2 || /new-password/i.test((pw && pw.autocomplete) || '') };
}

let _logins; // undefined = ej hämtat
async function getLogins() {
  if (_logins !== undefined) return _logins;
  try { _logins = await ipcRenderer.invoke('pw:for-origin', location.origin); } catch { _logins = []; }
  return _logins || [];
}
const PW_CSS = `
:host{all:initial}
.box{position:fixed;z-index:2147483647;min-width:260px;max-width:420px;box-sizing:border-box;
  font:13px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#fff;color:#16181d;
  border:1px solid rgba(17,17,19,.14);border-radius:6px;box-shadow:0 10px 28px rgba(17,17,19,.18);overflow:hidden;padding:4px}
.hd{padding:7px 10px 5px;font-size:11px;font-weight:600;color:rgba(17,17,19,.5)}
.row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:4px;cursor:pointer}
.row:hover,.row.on{background:rgba(17,17,19,.06)}
.ic{flex:none;width:26px;height:26px;border-radius:4px;display:grid;place-items:center;background:#f1f1f3;color:#45464d}
.ic svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.t{min-width:0;flex:1}
.t1{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.t2{font-size:11.5px;color:rgba(17,17,19,.5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;letter-spacing:.06em}
.sep{height:1px;background:rgba(17,17,19,.09);margin:4px 2px}
.mng{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:4px;cursor:pointer;font-size:12.5px;font-weight:600;color:rgba(17,17,19,.65)}
.mng:hover,.mng.on{background:rgba(17,17,19,.06);color:#16181d}
.box.dark{background:#1c1c1f;color:#f2f2f4;border-color:rgba(255,255,255,.12);box-shadow:0 12px 30px rgba(0,0,0,.5)}
.box.dark .hd,.box.dark .t2{color:rgba(242,242,244,.5)}
.box.dark .ic{background:rgba(255,255,255,.08);color:#d4d4d8}
.box.dark .row:hover,.box.dark .row.on,.box.dark .mng:hover,.box.dark .mng.on{background:rgba(255,255,255,.08)}
.box.dark .sep{background:rgba(255,255,255,.1)}
.box.dark .mng{color:rgba(242,242,244,.65)}`;
const PW_KEY_SVG = '<svg viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2"/></svg>';
const PW_SPARK_SVG = '<svg viewBox="0 0 24 24"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>';
let pwHost = null, pwRows = [], pwIdx = -1, pwField = null;
function pwClose() { try { if (pwHost) pwHost.remove(); } catch {} pwHost = null; pwRows = []; pwIdx = -1; pwField = null; }
function pwPosition() {
  if (!pwHost || !pwField) return;
  const box = pwHost.shadowRoot_ && pwHost.shadowRoot_.querySelector('.box'); if (!box) return;
  const r = pwField.getBoundingClientRect();
  if (!r.width && !r.height) return pwClose();
  const vw = window.innerWidth, vh = window.innerHeight;
  box.style.width = Math.max(260, Math.min(420, Math.round(r.width))) + 'px';
  const h = box.offsetHeight || 120, w = box.offsetWidth || 260;
  let top = r.bottom + 4;
  if (top + h > vh - 8 && r.top - 4 - h > 8) top = r.top - 4 - h;
  box.style.top = Math.max(8, Math.min(top, vh - h - 8)) + 'px';
  box.style.left = Math.max(8, Math.min(r.left, vw - w - 8)) + 'px';
}
function pwHighlight(i) { pwIdx = i; pwRows.forEach((el, n) => el.classList.toggle('on', n === i)); }
// Sätter värdet så att React/Vue m.fl. märker det (input + change), och markerar fältet som ifyllt
function pwSet(el, v) {
  if (!el) return;
  try { el.focus({ preventScroll: true }); } catch {}
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
function pwFill(login, field) {
  const f = findFields(field);
  if (f && f.user && login.username) pwSet(f.user, login.username);
  if (f && f.pw) pwSet(f.pw, login.password);
  else if (field && field.type !== 'password' && login.username) pwSet(field, login.username);   // tvåstegsinloggning: bara namnet nu
}
function pwStrong() {
  const A = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', S = '-_.!?#';
  const b = new Uint32Array(18); crypto.getRandomValues(b);
  let out = '';
  for (let i = 0; i < 18; i++) out += (i === 6 || i === 12) ? S[b[i] % S.length] : A[b[i] % A.length];
  return out;
}
function pwShow(field, items) {
  pwClose();
  pwField = field;
  pwHost = document.createElement('adraze-pw-picker');
  const sh = pwHost.attachShadow({ mode: 'closed' }); pwHost.shadowRoot_ = sh;
  const st = document.createElement('style'); st.textContent = PW_CSS; sh.appendChild(st);
  const box = document.createElement('div'); box.className = 'box' + (pageIsDark(field) ? ' dark' : ''); sh.appendChild(box);
  for (const it of items) {
    if (it.hd) { const hd = document.createElement('div'); hd.className = 'hd'; hd.textContent = it.hd; box.appendChild(hd); continue; }
    if (it.sep) { const sp = document.createElement('div'); sp.className = 'sep'; box.appendChild(sp); continue; }
    const row = document.createElement('div'); row.className = it.mng ? 'mng' : 'row';
    if (it.mng) row.textContent = it.t1;
    else {
      const ic = document.createElement('div'); ic.className = 'ic'; ic.innerHTML = it.icon || PW_KEY_SVG;
      const t = document.createElement('div'); t.className = 't';
      const t1 = document.createElement('div'); t1.className = 't1'; t1.textContent = it.t1;
      const t2 = document.createElement('div'); t2.className = 't2'; t2.textContent = it.t2 || '';
      t.appendChild(t1); if (it.t2) t.appendChild(t2);
      row.appendChild(ic); row.appendChild(t);
    }
    row._pick = it.pick;
    box.appendChild(row); pwRows.push(row);
  }
  // Klick i listan får inte ta fokus från fältet
  box.addEventListener('pointerdown', (e) => e.preventDefault(), true);
  box.addEventListener('mousedown', (e) => e.preventDefault(), true);
  pwRows.forEach((el, i) => {
    el.addEventListener('mouseenter', () => pwHighlight(i));
    el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!e.isTrusted) return; const fn = el._pick; pwClose(); if (fn) fn(); });
  });
  (document.body || document.documentElement).appendChild(pwHost);
  pwPosition();
}
// tr('Sparade lösenord för {host}', { host }) – platshållarna fylls i efter översättningen (sandlådan når inte i18n-fyll.js)
const tr = (s, v) => { let x = s; try { x = ipcRenderer.sendSync('i18n:t', s) || s; } catch {} return v ? String(x).replace(/\{([a-z]\w*)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(v, n) && v[n] != null ? String(v[n]) : m)) : x; };
function isLoginField(el) {
  if (!el || el.tagName !== 'INPUT' || el.readOnly || el.disabled) return false;
  const t = (el.type || 'text').toLowerCase();
  if (t === 'password') return true;
  if (!['text', 'email', 'tel', ''].includes(t)) return false;
  // Bara riktiga inloggnings-/registreringsformulär: användarnamnsfältet i ett formulär som HAR ett lösenordsfält,
  // eller ett fält som sidan själv märkt som användarnamn (tvåstegsinloggning, t.ex. Google). Vanliga textfält
  // (födelsedatum, namn, sök, adress …) får aldrig väljaren.
  if (/\b(username|webauthn)\b/i.test(el.getAttribute('autocomplete') || '')) return true;
  const f = findFields(el);
  return !!(f && f.pw && f.user === el && hasPwInScope(el));
}
function hasPwInScope(el) {
  const vis = (x) => { try { const r = x.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return true; } };
  const form = el.form || el.closest('form');
  return Array.from((form || document).querySelectorAll('input[type=password]')).some(vis);
}
function looksLikeUsername(el) {
  if (!el) return false;
  const ac = el.getAttribute('autocomplete') || '';
  if (/\b(username|email|webauthn)\b/i.test(ac)) return true;
  if ((el.type || '').toLowerCase() === 'email') return true;
  return /user|e-?mail|e-?post|login|anv(ä|a)ndar/i.test((el.name || '') + ' ' + (el.id || ''));
}
async function pwOpenFor(field) {
  if (pwHost && pwField === field) return;
  const items = [];
  const isNew = field.type === 'password' && /new-password/i.test(field.autocomplete || '');
  const logins = isNew ? [] : await getLogins();
  if (document.activeElement !== field) return;
  if (logins.length) {
    let host = location.hostname.replace(/^www\./, '');
    items.push({ hd: tr('Sparade lösenord för {host}', { host }) });
    for (const l of logins) items.push({ t1: l.username || tr('(inget användarnamn)'), t2: '••••••••••', pick: () => pwFill(l, field) });
  }
  if (isNew || (field.type === 'password' && !logins.length && findFields(field) && findFields(field).isSignup)) {
    const strong = pwStrong();
    items.push({ icon: PW_SPARK_SVG, t1: tr('Använd ett starkt lösenord'), t2: strong, pick: () => {
      const f = findFields(field);
      for (const el of (f && f.all) || [field]) pwSet(el, strong);
    } });
  }
  if (!items.length) return;
  items.push({ sep: 1 });
  items.push({ mng: 1, t1: tr('Hantera lösenord'), pick: () => { try { ipcRenderer.send('pw:open-manager'); } catch {} } });
  pwShow(field, items);
}
function pwRun() {
  document.addEventListener('focusin', (e) => { const t = e.target; if (isLoginField(t)) pwOpenFor(t); else if (pwHost) pwClose(); }, true);
  document.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (pwHost && t !== pwField && t !== pwHost) pwClose();
    else if (e.isTrusted && !pwHost && isLoginField(t) && document.activeElement === t) setTimeout(() => pwOpenFor(t), 0);   // klick i redan fokuserat fält
  }, true);
  document.addEventListener('input', (e) => { if (pwHost && e.target === pwField && e.isTrusted) pwClose(); }, true);
  document.addEventListener('keydown', (e) => {
    // Bara riktiga tangenttryck: sidans eget skript kan skicka påhittade ↓/Enter (isTrusted=false) och fick
    // förr välja en sparad inloggning åt dig – och sen läsa lösenordet ur fältet.
    if (!e.isTrusted) return;
    if (!pwHost) {
      if (e.key === 'ArrowDown' && isLoginField(e.target)) pwOpenFor(e.target);
      return;
    }
    if (e.key === 'Escape') { pwClose(); e.preventDefault(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const n = pwRows.length; if (!n) return;
      pwHighlight(((pwIdx + (e.key === 'ArrowDown' ? 1 : -1)) + n) % n); e.preventDefault(); e.stopPropagation(); return;
    }
    if (e.key === 'Enter' && pwIdx >= 0) { const fn = pwRows[pwIdx]._pick; pwClose(); if (fn) fn(); e.preventDefault(); e.stopPropagation(); }
    if (e.key === 'Tab') pwClose();
  }, true);
  window.addEventListener('scroll', () => pwPosition(), true);
  window.addEventListener('resize', () => pwPosition());
  window.addEventListener('blur', () => pwClose());
}

function hookCapture() {
  try {
    let last = null;          // senast ifyllda inloggning – uppdateras medan man skriver
    let sentSig = '';         // dedup: skicka inte samma inloggning två gånger
    function capture() {
      const a = document.activeElement && document.activeElement.tagName === 'INPUT' ? document.activeElement : null;
      const f = findFields(a);
      if (f && f.pw && f.pw.value) last = { origin: location.origin, username: (f.user && f.user.value) || (last && last.origin === location.origin && last.username) || '', password: f.pw.value };
      // Tvåstegsinloggning (namn först, lösenord på nästa steg): bara ett riktigt användarnamnsfält, och bara INNAN
      // något lösenord skrivits – annars blev t.ex. födelsedatumet i en registrering "användarnamnet" och rutan dök upp igen.
      else if (f && f.user && f.user.value && !f.pw && f.user === a && looksLikeUsername(a) && !(last && last.password)) last = { origin: location.origin, username: f.user.value, password: '' };
    }
    function fire() {
      if (!last || !last.password) return;
      const sig = last.origin + '|' + last.username + '|' + last.password;
      if (sig === sentSig) return;
      sentSig = sig;
      ipcRenderer.send('pw:capture', last);
      last = null;   // en fråga per inloggning; senare steg (födelsedatum, profil …) ska inte fråga igen
    }
    const LOGINBTN = /logga ?in|logga|sign ?in|log ?in|login|fortsätt|forts|continue|nästa|next|verifiera|verify|submit|skicka/i;
    // Håll inloggningen i minnet medan användaren skriver – så värdet finns kvar även om sidans JS tömmer fältet.
    document.addEventListener('input', (e) => { const t = e.target; if (t && t.tagName === 'INPUT') capture(); }, true);
    // 1) Klassiskt <form>-submit.
    document.addEventListener('submit', () => { capture(); setTimeout(fire, 0); }, true);
    // 2) Klick på inloggningsknapp (SPA/JS-login helt utan form-submit).
    document.addEventListener('click', (e) => {
      const t = e.target && e.target.closest && e.target.closest('button,[type=submit],[role=button],a,input[type=submit],input[type=button]');
      if (!t) return;
      const txt = ((t.innerText || t.textContent || '') + ' ' + (t.value || '') + ' ' + ((t.getAttribute && t.getAttribute('aria-label')) || '')).trim();
      if (LOGINBTN.test(txt)) { capture(); setTimeout(fire, 250); }
    }, true);
    // 3) Enter i lösenords-/inloggningsfält.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const t = e.target;
      if (t && t.tagName === 'INPUT' && ['password', 'text', 'email', 'tel'].includes((t.type || '').toLowerCase())) { capture(); setTimeout(fire, 250); }
    }, true);
    // 4) SPA: lösenordsfältet försvinner ur DOM (inloggningen gick igenom, vyn byttes) → erbjud att spara.
    try {
      const mo = new MutationObserver(() => { if (last && last.password && !document.querySelector('input[type=password]')) fire(); });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch {}
  } catch {}
}

/* ── Säkerkoll Plånbok: kortfält i kassor ──────────────────────────────────────
 * Hittar kortfält (nummer/giltighet/CVC/namn) och fäller ut en väljare med
 * dina sparade kort under fältet du klickar i (Chrome-stil). Ett klick fyller
 * i hela kortet. Vid köp fångas nya kort → erbjudande om att spara.
 *
 * IFRAME-KASSOR: Stripe, PayPal, Klarna m.fl. lägger varje kortfält i en EGEN
 * iframe på sin egen domän. Preloaden körs i alla ramar, men väljaren måste
 * ritas i den ÖVERSTA ramen (annars klipps den av den enradiga iframen).
 *   'open'/'close' skickas uppåt med postMessage (varje förälder översätter
 *          koordinaterna till sin egen vy) tills den översta ramen ritar
 *          väljaren ovanpå iframen. De kan bara flytta/stänga väljaren.
 *   Tangenterna från en underram och själva ifyllningen går via HUVUDPROCESSEN,
 *          aldrig med postMessage (som sidornas egna skript också ser): när du
 *          väljer ett kort fyller huvudprocessen i ramar med sidans eget
 *          ursprung och ramen där DU klickade/skrev i kortfältet – aldrig en
 *          främmande inbäddad ram (annons, widget) på samma kassasida. */
const CARD_SEL = 'input, select, [contenteditable="true"]';
function fieldHay(el) {
  try {
    return [el.getAttribute && el.getAttribute('autocomplete'), el.name, el.id,
      el.getAttribute && el.getAttribute('aria-label'), el.placeholder,
      el.getAttribute && el.getAttribute('data-testid')]
      .map((s) => (s || '').toLowerCase()).join(' ');
  } catch { return ''; }
}
const RE_NUMBER = /\bcc-number\b|cardnumber|card-number|cardnum|ccnum|\bcc-num\b/;
const RE_NUMBER2 = /\bcard\b.*\bnumber\b|\bnumber\b.*\bcard\b/;
const RE_EXP = /\bcc-exp\b|cc-expiry|card-expiry|\bexpiry\b|\bexp-date\b|expiration|\bmm\s*\/?\s*yy\b/;
const RE_MM = /(^|[^a-z])mm([^a-z]|$)/;
const RE_YY = /(^|[^a-z])yy(yy)?([^a-z]|$)/;
const RE_CVC = /\bcc-csc\b|\bcvc\b|\bcvv\b|\bcsc\b|security-code|securitycode/;
const RE_HOLDER = /\bcc-name\b|cardholder|card-name|card-holder|name-on-card|nameoncard/;
/* Ett svep där varje fält får EN roll. Ordningen är viktig: "cc-exp-month" är
 * en månadsrullgardin, inte ett samlat giltighetsfält. */
function scanCardFields(root) {
  const f = { number: null, exp: null, expMonth: null, expYear: null, cvc: null, holder: null };
  let els = [];
  try { els = Array.from(root.querySelectorAll(CARD_SEL)); } catch {}
  for (const el of els) {
    if (el.type === 'hidden' || el.type === 'password') continue;
    const h = fieldHay(el);
    if (!f.number && (RE_NUMBER.test(h) || RE_NUMBER2.test(h))) { f.number = el; continue; }
    if (!f.cvc && RE_CVC.test(h)) { f.cvc = el; continue; }
    if (!f.holder && RE_HOLDER.test(h)) { f.holder = el; continue; }
    if (/month|year/.test(h)) {                        // delad giltighet
      if (!f.expMonth && /month/.test(h)) f.expMonth = el;
      else if (!f.expYear && /year/.test(h)) f.expYear = el;
      continue;
    }
    const mm = RE_MM.test(h), yy = RE_YY.test(h);
    if (!f.exp && mm && yy) { f.exp = el; continue; }   // "MM/ÅÅ" i ett och samma fält
    if (!f.exp && RE_EXP.test(h)) { f.exp = el; continue; }
    if (!f.expMonth && mm) { f.expMonth = el; continue; }
    if (!f.expYear && yy) { f.expYear = el; continue; }
  }
  if (f.exp) { f.expMonth = null; f.expYear = null; }   // samlat fält vinner över delade
  return f;
}
/* Alla kortfält i den HÄR ramen – även när kortnumret ligger i en annan iframe
 * (hosted fields), vilket är hela poängen med att fylla i per ram. */
function findCardFieldsLoose() { return scanCardFields(document); }
/* Strikt: kräver ett kortnummerfält. Håller sig till kassans formulär om det finns. */
function findCardFields() {
  const all = scanCardFields(document);
  if (!all.number) return null;
  if (all.number.form) { const inForm = scanCardFields(all.number.form); if (inForm.number) return inForm; }
  return all;
}
function cardRoleOf(el, f) {
  if (!el || !f) return null;
  if (el === f.number) return 'number';
  if (el === f.exp || el === f.expMonth || el === f.expYear) return 'exp';
  if (el === f.cvc) return 'cvc';
  if (el === f.holder) return 'holder';
  return null;
}
/* Sätt värde så att även React/Vue-kassor uppfattar det (native setter + input/change). */
function setVal(el, v, force) {
  if (!el || v == null || v === '') return;
  try {
    if (el.isContentEditable) { if (!force && el.textContent) return; el.textContent = v; }
    else {
      if (el.value && !force) return;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, v); else el.value = v;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } catch {}
}
/* Rullgardin (månad/år): välj den option vars värde eller text matchar. */
function setSelect(el, cands, force) {
  if (!el || !el.options) return false;
  if (el.selectedIndex > 0 && !force) return true;
  const want = cands.filter(Boolean).map((s) => String(s).replace(/^0+/, '') || '0');
  for (const o of Array.from(el.options)) {
    for (const cand of [o.value, o.textContent]) {
      const c = String(cand || '').trim().replace(/^0+/, '');
      if (c && want.includes(c)) { setVal(el, o.value, true); return true; }
    }
  }
  return false;
}
function expParts(exp) {
  const d = String(exp || '').replace(/\D/g, '');
  if (d.length < 3) return null;
  const mm = d.slice(0, 2), rest = d.slice(2);
  return { mm, yy2: rest.slice(-2), yy4: rest.length >= 4 ? rest.slice(-4) : '20' + rest.slice(-2) };
}
function fillCard(f, card) {
  if (!f || !card) return;
  setVal(f.number, card.number, true);
  setVal(f.holder, card.holder, true);
  setVal(f.cvc, card.cvc, true);
  const p = expParts(card.exp);
  if (f.exp) {
    // Behåll sajtens egen formatering om fältet bara tar siffror (maxlength 4).
    const ml = parseInt(f.exp.getAttribute && f.exp.getAttribute('maxlength'), 10);
    setVal(f.exp, p && ml === 4 ? p.mm + p.yy2 : card.exp, true);
  }
  if (p && f.expMonth && !setSelect(f.expMonth, [p.mm], true)) setVal(f.expMonth, p.mm, true);
  if (p && f.expYear && !setSelect(f.expYear, [p.yy4, p.yy2], true)) {
    const ml = parseInt(f.expYear.getAttribute && f.expYear.getAttribute('maxlength'), 10);
    setVal(f.expYear, ml === 2 ? p.yy2 : p.yy4, true);
  }
}
function readCard(f) {
  const val = (el) => (el ? (el.isContentEditable ? el.textContent : el.value) || '' : '');
  let exp = val(f.exp);
  if (!exp && (f.expMonth || f.expYear)) {
    const m = val(f.expMonth), y = val(f.expYear);
    if (m && y) exp = String(m).padStart(2, '0') + '/' + String(y).slice(-2);
  }
  return { number: val(f.number), exp, cvc: val(f.cvc), holder: val(f.holder) };
}

/* ── Kortväljaren ── */
const IS_TOP = (() => { try { return window.top === window; } catch { return false; } })();
const WL_MSG = '__adrazeWallet';
// Hemlig nyckel per flik (från huvudprocessen, syns aldrig för sidans egen kod): en sida kan inte
// förfalska "fyll i kortet"-meddelanden till sina egna ramar
let _wlTok = null;
function wlTok() { if (_wlTok === null) { try { _wlTok = ipcRenderer.sendSync('wallet:token') || ''; } catch { _wlTok = ''; } } return _wlTok; }
const WL_KEYS = ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'];
let wlHost = null, wlShadow = null, wlRows = [], wlIdx = -1, wlBusy = false, wlOppnad = 0;   // wlOppnad: när väljaren ritades (klick ignoreras de första 500 ms – klickskydd)
let wlAnchor = null;      // () => DOMRect i den här ramens vy
let wlOnPick = null;      // (id) => void
let wlStatic = false;     // ankaret är en fryst rektangel (fält i en iframe) → stäng vid scroll
let wlField = null;       // fältet i DENNA ram (lokalt fall)
let wlFields = null;
let wlChildWin = null;    // barnram som bad om väljaren – dit går svaret nedåt
let wlUpOpen = false;     // vi (underram) har bett om en väljare längre upp
let wlSenastAkta = 0;     // senaste ÄKTA mus-/tangenttryck i den här ramen (sidans skript kan inte fejka dem)
const WL_CSS = `
:host{all:initial}
.box{position:fixed;z-index:2147483647;min-width:270px;max-width:460px;box-sizing:border-box;
  font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  background:#fff;color:#0e2a47;border:1px solid rgba(14,42,71,.14);border-radius:12px;
  box-shadow:0 12px 34px rgba(14,42,71,.22);overflow:hidden;padding:4px}
.hd{display:flex;align-items:center;gap:6px;padding:7px 10px 6px;font-size:11px;font-weight:700;
  letter-spacing:.03em;text-transform:uppercase;color:rgba(14,42,71,.45)}
.hd svg{width:13px;height:13px;flex:none}
.row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:9px;cursor:pointer}
.row:hover,.row.on{background:rgba(14,42,71,.07)}
.badge{flex:none;width:34px;height:23px;border-radius:5px;background:linear-gradient(135deg,#0e2a47,#1e4b7a);
  color:#fff;font-size:8px;font-weight:800;display:flex;align-items:center;justify-content:center;letter-spacing:.02em}
.t{min-width:0;flex:1}
.t1{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.t2{font-size:11px;color:rgba(14,42,71,.5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sep{height:1px;background:rgba(14,42,71,.1);margin:4px 6px}
.mng{padding:8px 10px;border-radius:9px;cursor:pointer;font-size:12px;font-weight:600;color:rgba(14,42,71,.62)}
.mng:hover,.mng.on{background:rgba(14,42,71,.07);color:#0e2a47}
.box.dark{background:#141b24;color:#e8eef6;border-color:rgba(255,255,255,.12);box-shadow:0 12px 34px rgba(0,0,0,.55)}
.box.dark .hd{color:rgba(232,238,246,.45)}
.box.dark .row:hover,.box.dark .row.on,.box.dark .mng:hover,.box.dark .mng.on{background:rgba(255,255,255,.09)}
.box.dark .t2{color:rgba(232,238,246,.5)}
.box.dark .sep{background:rgba(255,255,255,.12)}
.box.dark .mng{color:rgba(232,238,246,.6)}`;
/* Följ SIDANS ljusa/mörka läge (inte systemets) – annars blir väljaren mörk på en vit kassa. */
function pageIsDark(el) {
  try {
    let n = el || document.body;
    while (n && n.nodeType === 1) {
      const m = (getComputedStyle(n).backgroundColor || '').match(/rgba?\(([^)]+)\)/);
      if (m) {
        const p = m[1].split(',').map(Number), a = p.length > 3 ? p[3] : 1;
        if (a > 0.2) return (0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]) / 255 < 0.5;
      }
      n = n.parentElement;
    }
    const cs = getComputedStyle(document.documentElement).colorScheme || '';
    if (/dark/.test(cs) && !/light/.test(cs)) return true;
  } catch {}
  return false;
}
const BRAND_TAG = { Visa: 'VISA', Mastercard: 'MC', Amex: 'AMEX', Discover: 'DISC' };
function wlClose() {
  try { if (wlHost) wlHost.remove(); } catch {}
  wlHost = null; wlShadow = null; wlRows = []; wlIdx = -1;
  wlAnchor = null; wlOnPick = null; wlStatic = false; wlField = null; wlFields = null; wlChildWin = null;
}
function wlPosition() {
  if (!wlHost || !wlShadow || !wlAnchor) return;
  const box = wlShadow.querySelector('.box'); if (!box) return;
  let r;
  try { r = wlAnchor(); } catch { return wlClose(); }
  if (!r || (!r.width && !r.height)) return wlClose();
  const vw = window.innerWidth, vh = window.innerHeight;
  box.style.width = Math.max(270, Math.min(460, Math.round(r.width))) + 'px';
  const h = box.offsetHeight || 140, w = box.offsetWidth || 280;
  let top = r.bottom != null ? r.bottom + 4 : r.top + r.height + 4;
  if (top + h > vh - 8 && r.top - 4 - h > 8) top = r.top - 4 - h;   // fäll uppåt om det inte får plats
  box.style.top = Math.max(8, Math.min(top, vh - h - 8)) + 'px';
  box.style.left = Math.max(8, Math.min(r.left, vw - w - 8)) + 'px';
}
function wlHighlight(i) { wlIdx = i; wlRows.forEach((el, n) => el.classList.toggle('on', n === i)); }
function wlPickRow(i) {
  const el = wlRows[i]; if (!el || wlBusy) return;
  if (el.dataset.act === 'manage') { wlClose(); try { ipcRenderer.send('wallet:open-manager'); } catch {} return; }
  const id = el.dataset.id, cb = wlOnPick;
  wlClose();
  if (cb) cb(id);
}
function wlNav(key) {
  if (!wlHost) return false;
  if (key === 'Escape') { wlClose(); return true; }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const n = wlRows.length; if (!n) return true;
    wlHighlight(((wlIdx + (key === 'ArrowDown' ? 1 : -1)) + n) % n);
    return true;
  }
  if (key === 'Enter' && wlIdx >= 0) { wlPickRow(wlIdx); return true; }
  return false;
}
/* Ritar väljaren i den här ramen. anchor() ger fältets rektangel i vår vy. */
function wlShow(menu, anchor, onPick, darkRef, isStatic) {
  wlClose();
  wlAnchor = anchor; wlOnPick = onPick; wlStatic = !!isStatic;
  const L = menu.labels || {};
  wlHost = document.createElement('adraze-wallet-picker');
  const sh = wlHost.attachShadow({ mode: 'closed' });
  wlShadow = sh;
  const st = document.createElement('style'); st.textContent = WL_CSS; sh.appendChild(st);
  const box = document.createElement('div'); box.className = 'box' + (pageIsDark(darkRef) ? ' dark' : ''); sh.appendChild(box);
  const hd = document.createElement('div'); hd.className = 'hd';
  hd.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19"/></svg>';
  hd.appendChild(document.createTextNode(L.choose || 'Välj kort'));
  box.appendChild(hd);
  wlRows = [];
  for (const c of menu.cards) {
    const row = document.createElement('div'); row.className = 'row'; row.dataset.id = c.id;
    const b = document.createElement('div'); b.className = 'badge'; b.textContent = BRAND_TAG[c.brand] || (L.kort || 'Kort').toLocaleUpperCase();
    const t = document.createElement('div'); t.className = 't';
    const t1 = document.createElement('div'); t1.className = 't1'; t1.textContent = (c.nick || (c.brand && c.brand !== 'Kort' ? c.brand : (L.kort || 'Kort'))) + ' •••• ' + (c.last4 || '');
    const t2 = document.createElement('div'); t2.className = 't2';
    t2.textContent = [c.holder, c.exp ? (L.expMall ? L.expMall.replace('{x}', c.exp) : (L.exp || 'Giltigt till') + ' ' + c.exp) : ''].filter(Boolean).join(' · ');
    t.appendChild(t1); if (t2.textContent) t.appendChild(t2);
    row.appendChild(b); row.appendChild(t);
    box.appendChild(row); wlRows.push(row);
  }
  const sep = document.createElement('div'); sep.className = 'sep'; box.appendChild(sep);
  const mng = document.createElement('div'); mng.className = 'mng'; mng.dataset.act = 'manage';
  mng.textContent = L.manage || 'Hantera kort';
  box.appendChild(mng); wlRows.push(mng);
  // Klick i väljaren får aldrig ta fokus från fältet (då stängs den).
  box.addEventListener('pointerdown', (e) => e.preventDefault(), true);
  box.addEventListener('mousedown', (e) => e.preventDefault(), true);
  wlRows.forEach((el, i) => {
    el.addEventListener('mouseenter', () => wlHighlight(i));
    el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (e.isTrusted && Date.now() - wlOppnad >= 500) wlPickRow(i); });   // klickskydd: ett kort väljs inte av ett klick de första 500 ms efter att väljaren dök upp
  });
  (document.body || document.documentElement).appendChild(wlHost);
  wlOppnad = Date.now();
  wlPosition();
  wlLog('visar', { kort: menu.cards.length });
}
async function wlMenu() {
  try { const m = await ipcRenderer.invoke('wallet:menu'); return (m && m.cards && m.cards.length) ? m : null; } catch { return null; }
}
/* Fältet ligger i DENNA ram (vanlig kassa utan iframe). */
async function wlOpenLocal(field, fields) {
  if (wlHost && wlField === field) return;
  const menu = await wlMenu();
  if (!menu) { wlLog('inga-kort'); return; }
  if (document.activeElement !== field) { wlLog('fokus-flyttade'); return; }
  try { ipcRenderer.send('wallet:want'); } catch {}   // huvudramens eget fält: glöm tidigare iframe-klick
  wlShow(menu, () => field.getBoundingClientRect(), (id) => wlFillEverywhere(id), field, false);
  wlField = field; wlFields = fields;
}
/* Fältet ligger i en iframe: barnramen bad oss rita väljaren över den. */
async function wlOpenForChild(rect, childWin) {
  const menu = await wlMenu(); if (!menu) return;
  wlShow(menu, () => rect, (id) => wlFillEverywhere(id), document.body, true);
  wlChildWin = childWin;
}
/* Du valde ett kort (äkta klick/tangent, väljaren ritas alltid i huvudramen). Huvudprocessen ger
 * tillbaka kortet hit och fyller själv i kassans ramar som får det (se 'wallet:valj' i main.js). */
async function wlFillEverywhere(id) {
  if (!id) return;
  try {
    const card = await ipcRenderer.invoke('wallet:valj', id);
    const f = findCardFieldsLoose();
    if (card && f) fillCard(f, card);
  } catch {}
}
// Underram: huvudprocessen fyller i våra kortfält (bara om ramen fick kortet). Kommer aldrig från sidor.
ipcRenderer.on('wallet-fyll', (_e, card) => {
  try { if (IS_TOP) return; const f = findCardFieldsLoose(); if (card && f) fillCard(f, card); } catch {}
});
// Huvudramen: ↑/↓/Enter/Esc som du tryckte i ett kortfält i en underram (vidarebefordrat av huvudprocessen)
ipcRenderer.on('wallet-nav', (_e, key) => { try { if (IS_TOP && wlHost && wlChildWin) wlNav(key); } catch {} });
/* ── Ram-till-ram (bara väljarens läge: öppna/stäng) ── */
function wlUp(msg) { try { if (!IS_TOP) parent.postMessage({ ...msg, tok: wlTok() }, '*'); } catch {} }
function frameElementFor(win) {
  try {
    for (const fr of document.querySelectorAll('iframe,frame')) if (fr.contentWindow === win) return fr;
  } catch {}
  return null;
}
function wlHandleMessage(e) {
  const d = e.data;
  if (!d || d[WL_MSG] !== 1 || e.source === window || !wlTok() || d.tok !== wlTok()) return;
  // Bara uppåt (från en barnram) och bara öppna/stäng väljaren. Ifyllning och tangenter går ALDRIG
  // den här vägen längre: postMessage syns för sidornas egna skript, så nyckeln är inte hemlig.
  // Bara direkta, synliga iframes får be om väljaren.
  const fr = frameElementFor(e.source); if (!fr) return;
  if (d.t === 'open') {
    const fb = fr.getBoundingClientRect();
    if (!fb.width || !fb.height) return;
    const r = d.rect || {};
    const rect = {
      left: r.left + fb.left + (fr.clientLeft || 0), top: r.top + fb.top + (fr.clientTop || 0),
      width: r.width, height: r.height,
    };
    rect.bottom = rect.top + rect.height;
    if (IS_TOP) wlOpenForChild(rect, e.source);
    else { wlChildWin = e.source; wlUp({ [WL_MSG]: 1, t: 'open', rect }); }
    return;
  }
  if (d.t === 'close') {
    if (IS_TOP) { if (wlChildWin === e.source) wlClose(); } else wlUp(d);
  }
}
/* Felsökning: starta med ADRAZE_WALLET_DEBUG=1 → varje beslut hamnar i
 * <userData>/wallet-debug.log. Av som standard, inget loggas annars. */
const WL_DEBUG = (() => { try { return !!process.env.ADRAZE_WALLET_DEBUG; } catch { return false; } })();
function wlLog(what, extra) {
  if (!WL_DEBUG) return;
  try { ipcRenderer.send('wallet:debug', { what, top: IS_TOP, url: location.href.slice(0, 120), ...(extra || {}) }); } catch {}
}
function wlMaybeOpen(target, e) {
  try {
    if (!target || !target.tagName || target === wlHost) return;
    const f = findCardFieldsLoose();
    const role = cardRoleOf(target, f);
    wlLog('fokus', { tag: target.tagName, name: target.name || target.id || '', role: role || 'ingen', harNummerfalt: !!f.number });
    // Öppna på kortnummerfältet, eller på övriga kortfält när ramen faktiskt
    // har ett kortnummer (annars kan ett "month"-fält på en vanlig sida trigga).
    if (!role || (role !== 'number' && !f.number)) {
      if (wlHost && wlField) wlClose();
      if (wlUpOpen) { wlUpOpen = false; wlUp({ [WL_MSG]: 1, t: 'close' }); }
      return;
    }
    if (IS_TOP) { wlOpenLocal(target, f); return; }
    // Underram: du klickade/skrev HÄR på riktigt (inte sidans skript) → huvudprocessen får fylla i den här
    // ramens ursprung när du väljer ett kort. Ren programmatisk fokus räknas inte.
    if (e && e.isTrusted && Date.now() - wlSenastAkta < 1500) { try { ipcRenderer.send('wallet:want'); } catch {} }
    // Be den översta ramen rita väljaren ovanpå oss.
    const r = target.getBoundingClientRect();
    wlUpOpen = true; wlField = target;
    wlUp({ [WL_MSG]: 1, t: 'open', rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
  } catch {}
}
function walletRun() {
  try {
    window.addEventListener('message', wlHandleMessage);
    // Öppna när man klickar/tabbar in i ett kortfält – delegerat på document så
    // att kassor som ritas ut i efterhand (SPA) också funkar.
    document.addEventListener('focusin', (e) => wlMaybeOpen(e.target, e), true);
    document.addEventListener('click', (e) => { if (e.isTrusted) wlMaybeOpen(e.target, e); }, true);
    document.addEventListener('pointerdown', (e) => {
      if (e.isTrusted) wlSenastAkta = Date.now();
      if (wlHost && e.target !== wlHost && e.target !== wlField) wlClose();
    }, true);
    document.addEventListener('focusout', (e) => {
      if (e.target !== wlField) return;
      setTimeout(() => {
        // Hela fönstret tappade fokus (skärmdump, Alt-Tab, notis) – behåll väljaren,
        // annars försvinner den så fort man gör något utanför webbläsaren.
        if (!document.hasFocus()) return;
        if (document.activeElement === wlField) return;
        if (wlHost) wlClose();
        if (wlUpOpen) { wlUpOpen = false; wlUp({ [WL_MSG]: 1, t: 'close' }); }
      }, 120);
    }, true);
    document.addEventListener('keydown', (e) => {
      // Bara riktiga tangenttryck: sidans skript kunde förr skicka påhittade ↓+Enter och välja ett kort åt dig.
      if (!e.isTrusted) return;
      wlSenastAkta = Date.now();
      if (!WL_KEYS.includes(e.key)) { if (e.key === 'Tab' && wlHost) wlClose(); return; }
      if (wlHost) {                                   // väljaren ritas i den här ramen
        if (e.key === 'Escape') { wlClose(); e.stopPropagation(); return; }
        if (wlNav(e.key)) { e.preventDefault(); e.stopPropagation(); }
        return;
      }
      if (wlUpOpen) {                                 // väljaren ritas i huvudramen – tangenten går via huvudprocessen
        if (e.key === 'Escape') wlUpOpen = false;
        e.preventDefault(); e.stopPropagation();
        try { ipcRenderer.send('wallet:nav', e.key); } catch {}
        return;
      }
      if (e.key === 'ArrowDown' && !IS_TOP && e.target && e.target.tagName === 'INPUT') wlMaybeOpen(e.target, e);   // ↓ i ett kortfält (iframe) öppnar väljaren igen
    }, true);
    const onScroll = () => {
      if (wlHost && wlStatic) wlClose();               // fryst ankare (iframe-fält) → drar iväg
      else if (wlHost) wlPosition();
      if (wlUpOpen) { wlUpOpen = false; wlUp({ [WL_MSG]: 1, t: 'close' }); }
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    window.addEventListener('pagehide', wlClose);

    // Fånga kort vid köp (submit eller klick på köp-knapp) → erbjud att spara.
    const capture = () => {
      try {
        const f = findCardFields(); if (!f) return;
        const c = readCard(f);
        if (c.number.replace(/\D/g, '').length >= 12) ipcRenderer.send('wallet:capture', c);
      } catch {}
    };
    document.addEventListener('submit', capture, true);
    document.addEventListener('click', (e) => { const t = e.target && e.target.closest && e.target.closest('button,[type=submit],a'); if (t && /betala|köp|pay|order|slutför|checkout|purchase/i.test(t.textContent || '')) setTimeout(capture, 0); }, true);
  } catch {}
}
/* Bakåtkompatibelt: skalet kan fortfarande be oss fylla i ett kort. */
ipcRenderer.on('wallet-do-fill', (_e, card) => {
  try { const f = findCardFieldsLoose(); if (f) fillCard(f, card); } catch {}
});

/* Lösenordsautofyll bara i huvudramen och i ramar med SAMMA ursprung som sidan.
 * Preloaden körs numera i alla ramar (för kortfälten i kassornas iframes), och
 * då ska en främmande inbäddad ram inte kunna få dina sparade inloggningar
 * ifyllda utan att du gjort något – kortifyllning kräver ju att DU väljer kort. */
const PW_FRAME_OK = IS_TOP || (() => { try { return window.top.location.origin === location.origin; } catch { return false; } })();
function run() {
  walletRun();
  if (!PW_FRAME_OK) return;
  pwRun(); hookCapture();
  const reset = () => { _logins = undefined; pwClose(); };
  window.addEventListener('popstate', reset);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();

/* Helskärmsminne för main.js: när skrivbordet (GNOME Wayland) släpper
 * helskärmen vid fokusförlust ber huvudprocessen sidan gå tillbaka i sin
 * helskärm. Elementet minns vi här, för efter ett ofrivilligt utträde är
 * document.fullscreenElement redan null. Ligger i den isolerade världen,
 * nås via executeJavaScriptInIsolatedWorld(999). */
try {
  let lastFs = null;
  document.addEventListener('fullscreenchange', () => { if (document.fullscreenElement) lastFs = document.fullscreenElement; });
  window.__adrazeRefull = () => {
    try { if (lastFs && lastFs.isConnected && !document.fullscreenElement) lastFs.requestFullscreen().catch(() => {}); } catch {}
  };
} catch {}

/* Bild-i-bild: säg till när sidan (den här ramen) har en video och när en video går in i
 * eller ut ur bild-i-bild, så att skalet kan visa knappen i adressfältet. */
if (/^https?:$/.test(location.protocol)) {
  let sist = '';
  const meddela = () => {
    try {
      const has = Array.from(document.querySelectorAll('video')).some((v) => v.readyState > 0 && v.offsetWidth >= 160);
      const on = !!document.pictureInPictureElement;
      if (has + '|' + on === sist) return; sist = has + '|' + on;
      ipcRenderer.send('pip:state', { has, on });
    } catch {}
  };
  for (const ev of ['loadedmetadata', 'play', 'emptied', 'enterpictureinpicture', 'leavepictureinpicture']) document.addEventListener(ev, () => setTimeout(meddela, 60), true);
}

/* ── Översätt sidan på plats ──
 * Huvudprocessen ber oss (oversatt:kor) översätta sidans text till ett språk. Vi samlar textnoderna, skickar texten i
 * omgångar till huvudprocessen (som frågar Säkerkolls server, aldrig Google direkt) och byter texten på plats. Originalet
 * sparas per nod, så att "Visa originalet" lägger tillbaka allt. Det som sidan lägger till efteråt översätts också.
 * Bara huvudramen. Formulärfält, kod och det sidan själv märkt translate="no" rörs inte. */
(() => {
  let ar_topp = false; try { ar_topp = window.top === window; } catch {}
  if (!ar_topp || location.protocol === 'adraze:') return;
  const HOPPA = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO']);
  const orig = new Map();        // textnod → { text: originalet, satt: vår översättning }
  let till = null, lopnr = 0, vakt = null, vantar = null, franSprak = '';
  const status = (lage, extra) => { try { ipcRenderer.send('oversatt:status', { lage, till, fran: franSprak, antal: orig.size, ...(extra || {}) }); } catch {} };
  const hoppaOver = (el) => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) { if (HOPPA.has(e.nodeName.toUpperCase()) || e.isContentEditable || e.getAttribute('translate') === 'no' || (e.classList && e.classList.contains('notranslate'))) return true; } return false; };
  const duger = (n) => { const t = n.nodeValue; return !!t && t.length < 2000 && /\p{L}{2}/u.test(t) && n.parentElement && !hoppaOver(n.parentElement); };
  function samla(rot) {
    const ut = [];
    try {
      if (rot.nodeType === 3) { if (duger(rot)) ut.push(rot); return ut; }
      if (rot.nodeType !== 1 && rot.nodeType !== 9) return ut;
      const w = document.createTreeWalker(rot, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (duger(n)) ut.push(n);
    } catch {}
    return ut;
  }
  async function oversatt(noder, nr) {
    // Samma text översätts en gång. Omgångar om högst 30 texter / 3000 tecken, tre i taget.
    const grupper = new Map();
    for (const n of noder) { const o = orig.get(n); if (o && n.nodeValue === o.satt) continue; const k = n.nodeValue.trim(); if (!k) continue; if (!grupper.has(k)) grupper.set(k, []); grupper.get(k).push(n); }
    const texter = [...grupper.keys()], omg = [];
    for (let i = 0; i < texter.length;) { const b = []; let l = 0; while (i < texter.length && b.length < 30 && (!b.length || l + texter[i].length <= 3000)) { l += texter[i].length; b.push(texter[i++]); } omg.push(b); }
    let fel = 0, nasta = 0;
    const arbetare = async () => {
      while (nasta < omg.length && nr === lopnr) {
        const b = omg[nasta++];
        let r = null; try { r = await ipcRenderer.invoke('oversatt:batch', { till, texter: b }); } catch {}
        if (nr !== lopnr) return;
        if (!r || !r.ok || !Array.isArray(r.texter) || r.texter.length !== b.length) { fel++; if (r && r.stopp) { nasta = omg.length; } continue; }
        if (!franSprak && Array.isArray(r.fran)) franSprak = r.fran.find((x) => x && x !== till) || r.fran.find(Boolean) || '';
        b.forEach((k, i) => {
          const ny = r.texter[i]; if (typeof ny !== 'string' || !ny) return;
          for (const n of grupper.get(k)) {
            if (!n.isConnected) continue;
            const nu = n.nodeValue, kant = /^(\s*)[\s\S]*?(\s*)$/.exec(nu);
            if (nu.trim() !== k) continue;                    // sidan hann ändra texten
            const satt = kant[1] + ny + kant[2];
            if (!orig.has(n)) orig.set(n, { text: nu, satt }); else orig.get(n).satt = satt;
            n.nodeValue = satt;
          }
        });
      }
    };
    await Promise.all([arbetare(), arbetare(), arbetare()]);
    return { fel, omgangar: omg.length };
  }
  function bevaka() {
    if (vakt) return;
    vakt = new MutationObserver((ms) => {
      if (!till) return;
      for (const m of ms) {
        if (m.type === 'characterData') { const o = orig.get(m.target); if (o && m.target.nodeValue === o.satt) continue; (vantar || (vantar = new Set())).add(m.target); }
        else for (const n of m.addedNodes) (vantar || (vantar = new Set())).add(n);
      }
      if (vantar && !bevaka.t) bevaka.t = setTimeout(async () => {
        bevaka.t = null; const rotter = vantar; vantar = null; if (!till || !rotter) return;
        const noder = []; for (const r of rotter) if (r.isConnected) noder.push(...samla(r));
        if (noder.length) await oversatt(noder, lopnr);
      }, 700);
    });
    try { vakt.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); } catch {}
  }
  function aterstall() {
    lopnr++; till = null;
    if (vakt) { try { vakt.disconnect(); } catch {} vakt = null; } vantar = null;
    for (const [n, o] of orig) { try { if (n.isConnected && n.nodeValue === o.satt) n.nodeValue = o.text; } catch {} }
    orig.clear();
    try { if (document.documentElement.dataset.adrazeLang !== undefined) { const l = document.documentElement.dataset.adrazeLang; if (l) document.documentElement.lang = l; else document.documentElement.removeAttribute('lang'); delete document.documentElement.dataset.adrazeLang; } } catch {}
  }
  ipcRenderer.on('oversatt:kor', async (_e, d) => {
    const mal = d && typeof d.till === 'string' ? d.till : '';
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(mal)) return;
    if (till) aterstall();
    till = mal; franSprak = ''; const nr = ++lopnr;
    status('kor');
    const r = await oversatt(samla(document.body || document.documentElement), nr);
    if (nr !== lopnr) return;
    if (r.omgangar && r.fel >= r.omgangar) { aterstall(); status('fel'); return; }
    try { const h = document.documentElement; if (h.dataset.adrazeLang === undefined) h.dataset.adrazeLang = h.getAttribute('lang') || ''; h.lang = mal; } catch {}
    bevaka();
    status('klar', { delvis: r.fel > 0 });
  });
  ipcRenderer.on('oversatt:aterstall', () => { aterstall(); status('original'); });
})();
