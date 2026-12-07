'use strict';
/*
 * Säkerkoll – demo (Electron/Chromium)
 * Arkitektur: varje FÖNSTER är en BrowserWindow som renderar "chrome"
 * (flikar/verktygsrad/startsida/varning) som HTML. Varje fliks webbsida är en
 * WebContentsView som huvudprocessen placerar i fönstrets innehållsyta.
 * Allt fönster-tillstånd (flikar, synlig flik, mått, Krypto-panel) ligger i ett
 * per-fönster "ctx"-objekt i `wins`, nycklat på skalets webContents-id. IPC
 * routas till rätt fönster via `event.sender`.
 */
const { app, BrowserWindow, WebContentsView, ipcMain, session, Menu, clipboard, dialog, shell, safeStorage, components, screen, net, webContents, nativeTheme } = require('electron');
app.setName('AdRaze');  // egen datamapp (~/.config/AdRaze)
app.enableSandbox();     // alla sidprocesser i Chromiums sandlåda, som i Chrome/Brave (se sandladeFlagga)
// Oväntade fel i huvudprocessen loggas i ~/.config/AdRaze/fel.log i stället för Electrons
// "A JavaScript error occurred"-ruta (som annars poppar upp t.ex. vid omstart efter uppdatering).
function loggaFel(typ, e) {
  try {
    const rad = new Date().toISOString() + ' ' + typ + ' ' + app.getVersion() + ': ' + ((e && e.stack) || String(e)) + '\n';
    console.error(rad);
    require('fs').appendFileSync(require('path').join(app.getPath('userData'), 'fel.log'), rad);
  } catch {}
}
process.on('uncaughtException', (e) => loggaFel('uncaughtException', e));
process.on('unhandledRejection', (e) => loggaFel('unhandledRejection', e));
const path = require('path');

/* IPC-vakt (Electrons säkerhetschecklista #17, som Chromes "browser process trusts no renderer"):
 * varje kanal tar bara emot från våra egna sidor i ui/. Webbsidor (flikar, ramar, popups) når bara
 * de få kanaler som deras preload behöver; adraze://-sidor dessutom blockinst:*. Så kan en sajt –
 * eller en kapad flikprocess – aldrig läsa lösenord, kort, inställningar eller styra skalet. */
const UI_URL = require('url').pathToFileURL(path.join(__dirname, 'ui')).href + '/';
const WEBB_KANALER = new Set([
  'adraze:start', 'adraze:css', 'adraze:kakor', 'adraze:rakna', 'adraze:dolj-regler',   // adraze-preload.js
  'page:click', 'i18n:t', 'pw:capture', 'pw:for-origin', 'pw:open-manager', 'pip:state',            // content-preload.js
  'wallet:capture', 'wallet:debug', 'wallet:menu', 'wallet:open-manager', 'wallet:token', 'wallet:valj', 'wallet:want', 'wallet:nav',
  'oversatt:batch', 'oversatt:status',   // content-preload.js: översätt sidan på plats
  'avancerat:skript',   // anpassa-avancerat-preload.js (användarskript; huvudprocessen väljer utifrån ramens egen adress)
]);
function ramUrl(e) { try { return (e.senderFrame && e.senderFrame.url) || ''; } catch { return ''; } }
function kanalTillaten(kanal, e) {
  const u = ramUrl(e);
  if (u.startsWith(UI_URL)) return true;
  if (/^blockinst:/.test(kanal)) return /^adraze:/i.test(u);
  return WEBB_KANALER.has(kanal);
}
// Interna adresser (adraze://, lokala filer, devtools) som webbsidor inte får navigera till
const internAdress = (u) => /^(adraze|adraze-res|file|devtools|chrome|chrome-extension):/i.test(String(u || ''));
const webbAdress = (u) => /^(https?|wss?|ftp|data|blob):/i.test(String(u || ''));
// De små popupfönstren i ui/: sandlåda + isolering, IPC via popup-preload.js (aldrig Node i sidan)
const POPUP_PREFS = (extra) => ({ preload: path.join(__dirname, 'popup-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, ...extra });
const nekadeKanaler = new Set();
for (const m of ['on', 'once', 'addListener', 'prependListener', 'handle', 'handleOnce']) {
  const orig = ipcMain[m].bind(ipcMain);
  ipcMain[m] = (kanal, fn) => orig(kanal, function (e, ...args) {
    if (kanalTillaten(kanal, e)) return fn.call(this, e, ...args);
    if (!nekadeKanaler.has(kanal)) { nekadeKanaler.add(kanal); console.warn('[ipc] nekad', kanal, 'från', ramUrl(e).slice(0, 80) || '(okänd ram)'); }
    try { e.returnValue = null; } catch {}   // sendSync får inte hänga
    return null;
  });
}
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const QRCode = require('qrcode');

const { SKOLL, EXTRACT_JS, analyzeContent, verdictFromReport, checkUrl } = require('./scanner');
const auth = require('./auth');
const { fyll } = require('./i18n-fyll');   // svenska mallar som översätts först när de visas

// Auto-uppdatering
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch {}

// Riktig filtermotor (EasyList + EasyPrivacy) för nätverks-/kosmetisk blockering.
const { AdrazeAdblock, registerScheme: registerAdblockScheme } = require('./adblock-adraze');
const webb = require('./webbinst');
const lasvy = require('./lasvy');   // läsläge (Readability)
const importera = require('./importera');   // importera bokmärken/historik/lösenord från andra webbläsare
const anpassa = require('./anpassa');      // gemensam butik för all anpassning (tema, flikar, verktygsfält …)
const anpFlikar = require('./anpassa-flikar');   // Anpassa → flikar: sovande flikar, flikgrupper i menyn, Ctrl+Shift+A
const sidopanel = require('./anpassa-sidopanel');   // Anpassa: sidopanel med webbappar (egna vyer bredvid sidan)
const avancerat = require('./anpassa-avancerat');   // Anpassa → Avancerat: egen CSS (sajter + Säkerkoll) och användarskript
const tillagg = require('./tillagg');        // Chrome-tillägg (Chrome Web Store)
const blockinst = require('./blockinst');     // blockerarens inställningar (adraze://adblock)
const blocksida = require('./blocksida');     // adraze://adblock, Blockera element, Glöm mig
const sok = require('./sok');                 // sök på sidan (markerar i sidan, oberoende av findInPage)   // säker DNS, endast HTTPS, behörigheter, nedladdningsmapp, teckenstorlek   // Säkerkoll-blockeraren (samma regler som tillägget)
registerAdblockScheme();   // före app.ready

const falkInst = require('./falk-inst');   // Inställningar › Krypto: av/på, panelens bredd, färg, svarslängd …
const jul = require('./jul');             // jultemat: säsong, frågan, julfärger, räknare per dag, julkalenderns luckor
const CHATT_W = 420;        // chattens sidopanel (helskärm = hela webbytan)
const wins = new Map();                 // skalets webContents-id -> ctx
/* Konto per fönster (standard): varje fönster har sitt eget Säkerkoll-konto, och varje konto sina egna kakor i en
 * egen lagring (partition) – Google m.fl. är alltid inloggat på rätt konto, och ett byte i ett fönster rör inte
 * de andra. Av: alla fönster delar ett konto och kakorna byts vid inloggning, som förr. Gäller efter omstart. */
const KONTO_LAGE_FIL = path.join(app.getPath('userData'), 'adraze-konton-lage.json');
function lasKontoLage() { try { const j = JSON.parse(fs.readFileSync(KONTO_LAGE_FIL, 'utf8')); return j && j.perFonster === false ? false : true; } catch { return true; } }
const KONTO_PER_FONSTER = lasKontoLage();

/* ────────── Minnesbesparing (Memory Saver) ──────────
 * Chromium drar mycket RAM eftersom varje flik får en egen renderer-process.
 * 1) Vi stänger av oanvända delsystem (översättning, mediarouter, hints).
 * 2) Inaktiva bakgrundsflikar "kastas" efter en stund: renderer-processen rivs
 *    och endast URL:en sparas; fliken återuppstår vid klick (discardTab/sweep). */
app.commandLine.appendSwitch('disable-features', 'Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints');
// Linux: kör mot Wayland när sessionen är Wayland. Utan hinten väljer Electron
// X11 (XWayland), och där krympte/flyttade ett maximerat fönster när fokus
// gick till en annan skärm (Cetto 2026-09-04). Startad med hinten stod det kvar.
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
// Hur länge en flik får vara ledig styrs av Anpassa → flikar (flikar.sova: av/15/30/60/120 min, anpFlikar.sovMs();
// miljövariabeln TAB_DISCARD_MS går före, som förut)
const DISCARD_SWEEP_MS = 60 * 1000;                                       // svep varje minut

function makeCtx(win, incognito) {
  return {
    win, incognito: !!incognito,
    views: new Map(),                   // tabId -> WebContentsView
    incognitoTabs: new Set(),           // tabId:er som kör efemär (inkognito) session
    discarded: new Map(),               // tabId -> url för kastade (RAM-frigjorda) flikar
    lastActive: new Map(),              // tabId -> tidsstämpel senast synlig (för discard-svep)
    visibleTab: null,
    bounds: { x: 0, y: 96, width: 1280, height: 700 },
    topInset: 0, leftInset: 0, defaultZoom: 1,
    kryptoView: null, kryptoOpen: false, kryptoFull: false, authToken: null,
    chattView: null, chattOpen: false, chattFull: false, chattToken: null, chattChild: false, chattBoot: null,
    htmlFull: false, htmlFullTab: null, _wasFull: false,   // HTML5-video/element i helskärm
  };
}
function ctxFor(event) { return wins.get(event.sender.id); }

/* Helskärm lämnas BARA på begäran: F11, menyn eller sidans egen knapp.
 * GNOME på Wayland släpper helskärmsflaggan när fönstret tappar fokus till en
 * annan skärm, och Chromium lyder. fullWanted är vad användaren vill; allt som
 * avviker från det utan att vara begärt sätts tillbaka (se leave-full-screen). */
function setFull(ctx, want) {
  ctx.fullWanted = !!want;
  // macOS: fönstret är normalt inte "fullscreenable" (gröna knappen maximerar då). Helskärm på
  // begäran (F11/meny/sidans video) slår på det tillfälligt; leave-full-screen stänger av igen.
  if (want && process.platform === 'darwin') { try { ctx.win.setFullScreenable(true); } catch {} }
  try { ctx.win.setFullScreen(!!want); } catch {}
}
// F11 tar alltid ut: står en video i helskärm lämnar den den också, och räknas fönstret som helskärm
// (av Electron eller av oss) går det ur, även om skrivbordet och Electron är oense om läget.
function toggleFull(ctx) {
  if (ctx.htmlFull) { avslutaHtmlFull(ctx); setFull(ctx, false); applyBounds(ctx); return; }
  setFull(ctx, !(ctx.win.isFullScreen() || ctx.fullWanted));
}
function avslutaHtmlFull(ctx) {
  const v = ctx.htmlFullTab != null && ctx.views.get(ctx.htmlFullTab);
  ctx.htmlFull = false; ctx.htmlFullTab = null;
  if (v) { try { v.webContents.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => {}); } catch {} }
}
function sendTo(ctx, ...a) { if (ctx && ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send(...a); }
function broadcast(...a) { wins.forEach((ctx) => sendTo(ctx, ...a)); if (a[0] === 'download-update') pushDownloadPopups(); }
// Något stoppades (annons, spårare, kakruta, popup-fönster): säg till fönstren, och räkna det i julens räknare per dag
// (jul.js) – en gång oavsett antal fönster, och aldrig från inkognitosessionen (den lämnar inga spår på disk, inte
// ens ett antal på ett datum). sess = sessionen stoppet kom från.
function traff(typ, sess) {
  broadcast('adblock:hit', typ);
  let inkognito = false;
  try { inkognito = incognitoAdblockDone && !!sess && sess === session.fromPartition('skoll-incognito'); } catch {}
  if (!inkognito) jul.raknaTraff(typ);
}
/* Nedladdnings-popup = WebContentsView OVANPÅ fliken (ej separat fönster: Wayland kan ej
 * positionera fönster; ej DOM-overlay: flikens native-vy ritas ovanpå skalets HTML och skulle
 * dölja den). En child-vy positioneras med setBounds relativt fönstret → funkar på Wayland. */
const DL_W = 392;
function pushDownloadPopups() {
  wins.forEach((ctx) => { if (ctx.dlView && !ctx.dlView.webContents.isDestroyed()) ctx.dlView.webContents.send('dl-data', downloads); });
}
function positionDlPopup(ctx, h) {
  if (!ctx || !ctx.dlView || !ctx.win || ctx.win.isDestroyed()) return;
  const cb = ctx.win.getContentBounds();
  if (typeof h === 'number') ctx._dlH = h;
  // Anpassa (flikar): flikraden på sidan/dold → sidan börjar högre upp; upptill blir det som förut (92)
  const top = Math.max(0, Math.round((ctx.topInset || Math.min(92, ctx.bounds ? ctx.bounds.y : 92)) + 6));
  const height = Math.max(70, Math.min(ctx._dlH || 200, cb.height - top - 12));
  try { ctx.dlView.setBounds({ x: Math.round(cb.width - DL_W - 8), y: anpVerktyg.popupY(ctx, top, height), width: DL_W, height }); } catch {}   // popupY: verktygsraden längst ner → rutan ovanför raden
}
function closeDlPopup(ctx) {
  if (!ctx || !ctx.dlView) return;
  try { ctx.win.contentView.removeChildView(ctx.dlView); } catch {}
  try { ctx.dlView.webContents.close(); } catch {}
  if (ctx._dlRepos) { try { ctx.win.removeListener('resize', ctx._dlRepos); ctx.win.removeListener('move', ctx._dlRepos); } catch {} ctx._dlRepos = null; }
  ctx.dlView = null;
}
// De små rutorna över sidan (nedladdningar, sök på sidan) är egna sidor: de får veta om temat Jul gäller (tema.palett),
// så att de inte ligger grafitgrå under en grön verktygsrad. De läser själva om läget är mörkt.
const palettFraga = () => (anpassa.hamta('tema.palett') === 'jul' ? { palett: 'jul' } : {});
function openDlPopup(ctx) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  if (ctx.dlView) { try { ctx.win.contentView.addChildView(ctx.dlView); } catch {} positionDlPopup(ctx); ctx.dlView.webContents.send('dl-data', downloads); return; }  // redan öppen → höj + uppdatera
  const view = new WebContentsView({ webPreferences: POPUP_PREFS({ transparent: true }) });   // transparent: bara kortet syns, inte vyns rektangel
  try { view.setBackgroundColor('#00000000'); } catch {}
  ctx.dlView = view;
  ctx._dlH = 200;
  ctx.win.contentView.addChildView(view);
  positionDlPopup(ctx);
  const repos = () => positionDlPopup(ctx);
  ctx._dlRepos = repos;
  ctx.win.on('resize', repos); ctx.win.on('move', repos);
  view.webContents.loadFile(path.join(__dirname, 'ui', 'downloads.html'), { query: palettFraga() });
  view.webContents.on('did-finish-load', () => { view.webContents.send('dl-data', downloads); });
}

/* Notiserna (uppdatering, huvudwebbläsare, flytta hit, julfrågan) i en egen flytande ruta OVANPÅ sidan. Skalet lägger
 * korten i sitt eget DOM som förut (dolda), speglar dem hit via `notis:lista`, och klick här klickar rätt knapp i skalet.
 * Förr låg korten bara i skalet och den öppna webbsidan målades ovanpå → syntes bara på startsidan. */
const NOTIS_W = 360;
const notisPrefs = () => ({ preload: path.join(__dirname, 'notis-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, transparent: true });
function positionNotis(ctx) {
  if (!ctx || !ctx.notisView || !ctx.win || ctx.win.isDestroyed()) return;
  const cb = ctx.win.getContentBounds();
  const top = Math.max(0, Math.round((ctx.topInset || Math.min(92, ctx.bounds ? ctx.bounds.y : 92)) + 6));
  const h = Math.max(1, Math.min(ctx._notisH || 120, cb.height - top - 8));
  try { ctx.notisView.setBounds({ x: Math.round(cb.width - NOTIS_W - 4), y: top, width: NOTIS_W, height: h }); } catch {}
}
function sendNotis(ctx) { try { if (ctx.notisView && !ctx.notisView.webContents.isDestroyed()) ctx.notisView.webContents.send('notis-data', ctx._notisData || { lista: [], mork: false }); } catch {} }
function closeNotis(ctx) {
  if (!ctx || !ctx.notisView) return;
  try { ctx.win.contentView.removeChildView(ctx.notisView); } catch {}
  try { ctx.notisView.webContents.close(); } catch {}
  if (ctx._notisRepos) { try { ctx.win.removeListener('resize', ctx._notisRepos); ctx.win.removeListener('move', ctx._notisRepos); } catch {} ctx._notisRepos = null; }
  ctx.notisView = null;
}
function showNotis(ctx, lista, mork) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx._notisData = { lista: Array.isArray(lista) ? lista : [], mork: !!mork };
  if (!ctx._notisData.lista.length) { closeNotis(ctx); return; }
  if (!ctx.notisView) {
    const view = new WebContentsView({ webPreferences: notisPrefs() });
    try { view.setBackgroundColor('#00000000'); } catch {}
    view.webContents.__ctx = ctx;
    ctx.notisView = view; ctx._notisH = 120;
    ctx.win.contentView.addChildView(view);
    const repos = () => positionNotis(ctx);
    ctx._notisRepos = repos; ctx.win.on('resize', repos); ctx.win.on('move', repos);
    view.webContents.loadFile(path.join(__dirname, 'ui', 'notis.html'));
    view.webContents.on('did-finish-load', () => sendNotis(ctx));
  } else { try { ctx.win.contentView.addChildView(ctx.notisView); } catch {} }
  positionNotis(ctx); sendNotis(ctx);
}
const notisCtxForWc = (id) => [...wins.values()].find((c) => c.notisView && !c.notisView.webContents.isDestroyed() && c.notisView.webContents.id === id);
ipcMain.on('notis:lista', (e, lista, mork) => { const ctx = wins.get(e.sender.id); if (ctx) showNotis(ctx, lista, mork); });
ipcMain.on('notis:redo', (e) => { const ctx = notisCtxForWc(e.sender.id); if (ctx) sendNotis(ctx); });
ipcMain.on('notis:hojd', (e, h) => { const ctx = notisCtxForWc(e.sender.id); if (ctx && typeof h === 'number') { ctx._notisH = h; positionNotis(ctx); } });
ipcMain.on('notis:klick', (e, id, knapp) => { const ctx = notisCtxForWc(e.sender.id); if (ctx) sendTo(ctx, 'notis-klick', { id: String(id || ''), knapp: knapp === 'sek' ? 'sek' : 'knapp' }); });

/* Sök på sidan (Ctrl+F): en liten vy uppe till höger över fliken, som nedladdningsrutan. */
const FIND_W = 380, FIND_H = 62;
function positionFind(ctx) {
  if (!ctx || !ctx.findView || ctx.win.isDestroyed()) return;
  const b = ctx.bounds || { x: 0, y: 92, width: ctx.win.getContentBounds().width };
  const kw = (ctx.kryptoOpen && !ctx.kryptoFull) ? falkInst.bredd() : 0;
  try { ctx.findView.setBounds({ x: Math.round(b.x + b.width - kw - FIND_W - 10), y: Math.round(b.y + (ctx.topInset || 0)), width: FIND_W, height: FIND_H }); } catch {}
}
async function openFind(ctx, text) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const v = ctx.visibleTab && ctx.views.get(ctx.visibleTab); if (!v) return;
  ctx.findTab = ctx.visibleTab;
  if (!ctx.findView) {
    let theme = 'light'; try { theme = await ctx.win.webContents.executeJavaScript('document.documentElement.dataset.theme || "light"'); } catch {}
    const view = new WebContentsView({ webPreferences: POPUP_PREFS({ transparent: true }) });
    try { view.setBackgroundColor('#00000000'); } catch {}
    view.webContents.__ctx = ctx;
    ctx.findView = view;
    ctx.win.contentView.addChildView(view);
    positionFind(ctx);
    // Texterna översätts i sidan (ui/i18n.js, samma språk som skalet)
    await view.webContents.loadFile(path.join(__dirname, 'ui', 'find.html'), { query: { theme, ...palettFraga() } }).catch(() => {});
  } else { try { ctx.win.contentView.addChildView(ctx.findView); } catch {} positionFind(ctx); }
  try { ctx.findView.webContents.focus(); ctx.findView.webContents.send('find-focus', text || ''); } catch {}
}
function closeFind(ctx, keepFocus) {
  if (!ctx || !ctx.findView) return;
  const v = ctx.findTab && ctx.views.get(ctx.findTab);
  if (v) { try { sok.rensa(v.webContents); } catch {} }
  try { ctx.win.contentView.removeChildView(ctx.findView); } catch {}
  try { ctx.findView.webContents.close(); } catch {}
  ctx.findView = null; ctx.findTab = null;
  if (!keepFocus && v) { try { v.webContents.focus(); } catch {} }
}
// Markerar och räknar träffar direkt i sidan (sok.js), oberoende av findInPage.
ipcMain.on('find:query', async (e, text, forward, findNext) => {
  const ctx = e.sender.__ctx; const v = ctx && ctx.findTab && ctx.views.get(ctx.findTab); if (!v) return;
  if (!text) { try { sok.rensa(v.webContents); } catch {} return; }
  const dir = findNext ? (forward !== false ? 1 : -1) : 0;   // ny sökning = 0, Enter/pil = ±1
  const r = await sok.sok(v.webContents, String(text), dir);
  try { if (ctx.findView) ctx.findView.webContents.send('find-result', { active: r.active, total: r.total }); } catch {}
});
ipcMain.on('find:close', (e) => closeFind(e.sender.__ctx));

/* ────────── Adblocker (kurerad värdlista – demo) ────────── */
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'google-analytics.com',
  'googletagmanager.com', 'googletagservices.com', 'adservice.google.com', 'pagead2.googlesyndication.com',
  'connect.facebook.net', 'ads-twitter.com', 'scorecardresearch.com', 'quantserve.com', 'adnxs.com',
  'rubiconproject.com', 'pubmatic.com', 'criteo.com', 'criteo.net', 'taboola.com', 'outbrain.com',
  'amazon-adsystem.com', 'adsafeprotected.com', 'moatads.com', 'bidswitch.net', 'casalemedia.com',
  'openx.net', 'yieldmo.com', 'hotjar.com', 'mixpanel.com', 'segment.com', 'segment.io', 'fullstory.com',
  'clarity.ms', 'bat.bing.com', 'branch.io', 'appsflyer.com', 'adcolony.com', 'inmobi.com',
];
// Spårare (analys/spårning) skiljs från rena annonser så startsidan kan visa dem separat.
const TRACKER_HOSTS = new Set([
  'google-analytics.com', 'googletagmanager.com', 'googletagservices.com', 'connect.facebook.net',
  'ads-twitter.com', 'scorecardresearch.com', 'quantserve.com', 'hotjar.com', 'mixpanel.com',
  'segment.com', 'segment.io', 'fullstory.com', 'clarity.ms', 'bat.bing.com', 'branch.io', 'appsflyer.com',
]);
let adblockOn = true;
let adblockCount = 0;
// Räknaren i adressfältet gäller fliken du tittar på (som Brave): antal stoppade på sidan, nollas vid ny sida
function flikBlockerad(wcOrId) {
  try {
    const wc = typeof wcOrId === 'number' ? require('electron').webContents.fromId(wcOrId) : wcOrId;
    if (!wc || wc.isDestroyed() || wc.__tabId == null || !wc.__ctx) return;
    wc.__blocked = (wc.__blocked || 0) + 1;
    sendTo(wc.__ctx, 'adblock:tab', wc.__tabId, wc.__blocked);
  } catch {}
}
function hostCategory(url) {
  try {
    const h = new URL(url).hostname;
    const hit = AD_HOSTS.find((a) => h === a || h.endsWith('.' + a));
    if (!hit) return null;
    return TRACKER_HOSTS.has(hit) ? 'tracker' : 'ad';
  } catch { return null; }
}
// ── Filtermotor: Säkerkoll (adblock-adraze.js) – laddas en gång, aktiveras per session ──
let engine = null;                       // sätts till motorn när den är laddad (används som "är igång"-flagga)
const blockedSessions = new Set();
// Allowlist: blockera ALDRIG anrop till inloggnings-/konto-domäner (annars kan 2FA-verifiering m.m. hänga)
const ADBLOCK_ALLOW = /(^|\.)(github\.com|githubusercontent\.com|githubassets\.com|github\.io|gitlab\.com|bitbucket\.org|accounts\.google\.com|accounts\.youtube\.com|myaccount\.google\.com|apis\.google\.com|ssl\.gstatic\.com|recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|login\.microsoftonline\.com|login\.microsoft\.com|login\.live\.com|account\.live\.com|aadcdn\.msauth\.net|aadcdn\.msftauth\.net|logincdn\.msauth\.net|appleid\.apple\.com|idmsa\.apple\.com|appleid\.cdn-apple\.com|okta\.com|oktacdn\.com|auth0\.com|duosecurity\.com|onelogin\.com|pingidentity\.com|id\.atlassian\.com|discord\.com|steamcommunity\.com|login\.yahoo\.com|bankid\.com|frejaeid\.com|signicat\.com|criipto\.com|stripe\.com|js\.stripe\.com|paypal\.com|klarna\.com|adyen\.com|vercel\.com|cloudflare\.com|dash\.cloudflare\.com)$/i;
// Inloggning med Google m.fl. hämtar t.ex. reCAPTCHA från www.google.com/recaptcha – släpp alltid igenom
const ADBLOCK_ALLOW_PATH = /^https:\/\/(www\.)?(google\.com|gstatic\.com)\/(recaptcha|accounts|signin)\//i;
function adblockAllowHost(url) { try { return ADBLOCK_ALLOW_PATH.test(url) || ADBLOCK_ALLOW.test(new URL(url).hostname); } catch { return false; } }
const adblock = new AdrazeAdblock({
  dir: path.join(__dirname, 'adraze'),
  preloadPath: path.join(__dirname, 'adraze-preload.js'),
  allowHost: (u) => adblockAllowHost(u),
  isOn: () => adblockOn,
  inst: blockinst,
  // kat: 'ad' | 'tracker' | 'danger' – samma indelning som tilläggets ads/privacy/security
  onBlocked: (url, kat, typ, wcId, sess) => {
    adblockCount++; broadcast('adblock:count', adblockCount);
    flikBlockerad(wcId);
    if (process.env.ADRAZE_DEBUG) console.log('[adraze] stoppad', kat, typ, url.slice(0, 140));
    if (kat === 'danger' && typ === 'main_frame') return;   // räknas av skalets varning (en gång per sida)
    traff(kat === 'ad' && hostCategory(url) === 'tracker' ? 'tracker' : kat, sess);
  },
  onCount: (typ, sess) => traff(typ, sess),
});
adblock.forhand = (d) => webb.upgradeUrl(d);   // endast HTTPS (webbinst.js)
/* ── Familjespärren i huvudprocessen ──
 * Skalet skickar hit barnets regler (spärrlista, tillfälliga tillåtelser) eller "låst barnläge" (barnet
 * utloggat, ingen vuxen inloggad). Här gäller de för ALLA ramar och fönster i alla sessioner: iframes och
 * popupar spärras också, och förfrågan når aldrig den spärrade sajten (förr kollade bara skalet flikens
 * huvudram, i efterhand). Kanalen 'barn:regler' når bara vårt eget skal (IPC-vakten ovan). */
let barnRegler = null;                                         // null = inget barnläge på den här enheten
const barnNorm = (x) => String(x || '').trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
// Proxy-/arkivvärdar som öppnar vilken sajt som helst – alltid spärrade i barnläge, annars kringgås spärrlistan
// (t.ex. www-youtube-com.translate.goog eller web.archive.org). translate.google.<tld> hanteras i barnSparrad.
const BARN_ALLTID = ['proxy.adraze.app', 'translate.goog', 'translate.googleusercontent.com', 'webcache.googleusercontent.com', 'web.archive.org', 'archive.org', 'archive.ph', 'archive.today'];
const barnLasOk = (h) => h === 'accounts.adraze.app' || h === 'accounts.youtube.com' || /^accounts\.google\.[a-z.]+$/.test(h);
// "Fortsätt med Google" i inloggningen öppnar exakt adraze.app/app-google (ADRAZE_SITE) – den får laddas när låst
const barnGoogleSida = (url) => { try { const u = new URL(String(url || '')); return u.protocol === 'https:' && u.origin === new URL(process.env.ADRAZE_SITE || 'https://adraze.app').origin && u.pathname === '/app-google'; } catch { return false; } };
/* Konto per fönster: varje fönster har sitt eget konto och därmed sina egna barnregler (ctx.barnRegler).
 * Delade konton (inställningen av): en uppsättning regler för hela webbläsaren, som förr. */
function reglerFor(ctx) { return KONTO_PER_FONSTER ? (ctx ? ctx.barnRegler || null : barnNagonRegel()) : barnRegler; }
function barnNagonRegel() { if (!KONTO_PER_FONSTER) return barnRegler; for (const c of wins.values()) if (c && c.barnRegler) return c.barnRegler; return null; }
// Utvecklarverktyg och inkognito: avstängda så fort något fönster är i barnläge (barnet kan annars öppna dem i ett annat)
function barnNagonstans() { return !!barnNagonRegel(); }
anpassa.init({ barnKoll: () => barnNagonstans() });
require('./anpassa-tema');   // Anpassa-krok (tema): tema.*-nycklarna, Macens trafikljus följer flikradens höjd
jul.init({ skicka: (...a) => broadcast(...a), nedladdningsmapp: () => webb.downloadDir(), T: (s, v) => T(s, v) });   // jultemat (efter tema.*: julfärgerna är temat Jul)
anpFlikar.init({ ctxFor, antalFonster: () => wins.size, T: (s, v) => T(s, v), svep: () => sweepIdleTabs() });   // Anpassa → flikar
// Anpassa › verktyg: verktyg.*-nycklarna, högerklicksmenyn på verktygsraden och raden längst ner (anpassa-verktyg.js)
const anpVerktyg = require('./anpassa-verktyg');
anpVerktyg.init({ anpassa, wins, applyBounds, T: (s, v) => T(s, v) });
// Anpassa: sidopanel – webbapparnas vyer får fönstrets kontosession och samma skydd som flikarna
sidopanel.init({
  wins, ctxFor, sendTo, broadcast, T, barnNagonstans, visaFelsida, isBlockedTarget, sameSite, popupTrustedHost,
  sessionFor: (ctx) => kontoSession(ctx.acctKey === undefined ? senasteKonto : ctx.acctKey),
  barnSparrad: (url, ctx) => barnSparrad(url, reglerFor(ctx)),
  adblockPa: () => adblockOn, instantDanger: instantDangerMain,
  kontextmeny: (ctx, wc, params) => buildContextMenu(ctx, wc, params),
  fontSize: () => webb.fontSize(), contentPreload: path.join(__dirname, 'content-preload.js'),
});
// Anpassa: inställningar per sajt och sajt-panelen (anpassa-sajt.js), egna sökmotorer (anpassa-sokmotorer.js)
const anpassaSajt = require('./anpassa-sajt');
anpassaSajt.init({ anpassa, adblock, wins, sendTo, barn: () => barnNagonstans(), barnFonster: (c) => !!reglerFor(c), adblockPa: () => adblockOn,
  blockerad: (u, f) => isBlockedTarget(u, f), sammaSajt: (a, b) => sameSite(a, b) });
require('./anpassa-sokmotorer').init({ anpassa });
avancerat.init({ anpassa, barn: () => barnNagonstans(), T: (s, v) => T(s, v) });   // av i barnläge (alla fönster) och inkognito
function barnSparrad(url, regler) {
  const r = regler === undefined ? barnRegler : regler; if (!r) return false;
  let h = '';
  try { const u = new URL(String(url || '')); if (!/^(https?|wss?):$/.test(u.protocol)) return false; h = barnNorm(u.hostname); } catch { return false; }
  if (!h) return false;
  if (r.last) return !barnLasOk(h) && !barnGoogleSida(url);    // låst: bara inloggningen
  const traff = (b) => { b = barnNorm(b); return !!b && (h === b || h.endsWith('.' + b)); };
  if (BARN_ALLTID.some(traff)) return true;
  if (/^translate\.google\.[a-z.]+$/.test(h)) return true;    // translate.google.<tld>/translate öppnar vilken sajt som helst
  if (!r.blocklist.some(traff)) return false;
  const nu = Date.now();
  return !r.allows.some((a) => a.until > nu && traff(a.host));
}
adblock.barnStopp = (d) => {
  if (d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame') return false;
  let ctx = null; try { ctx = d.webContents ? d.webContents.__ctx || null : null; } catch {}
  const r = reglerFor(ctx);
  if (!r || !barnSparrad(d.url, r)) return false;
  if (d.resourceType === 'mainFrame') { try { const wc = d.webContents; if (wc && wc.__ctx && wc.__tabId != null) sendTo(wc.__ctx, 'barn-sparrad', wc.__tabId, d.url); } catch {} }
  return true;
};
// Behörighetsfrågor visas som en rad överst i skalet; svaret kommer tillbaka via perm:answer
let permSeq = 0; const permWait = new Map();
webb.setAsker((wc, origin, kinds) => new Promise((resolve) => {
  if (wc.__sidopanel) { resolve(sidopanel.fraga(wc, origin, kinds)); return; }   // Anpassa: sidopanel – frågan visas i panelen
  const ctx = wc.__ctx; const id = ++permSeq;
  const done = (a) => { if (!permWait.has(id)) return; permWait.delete(id); resolve(a); };
  permWait.set(id, done);
  sendTo(ctx, 'perm-ask', { id, tabId: wc.__tabId, origin, kinds });
  setTimeout(() => { done({ allow: false, remember: false }); sendTo(ctx, 'perm-cancel', id); }, 90000);
}));
ipcMain.on('perm:answer', (_e, id, allow, remember) => { const f = permWait.get(id); if (f) f({ allow: !!allow, remember: !!remember }); });
ipcMain.on('webb:allow-http', (_e, host) => { if (typeof host === 'string') webb.allowHttp(host); });
function loadEngine() { return adblock.load().then((ok) => { if (ok) engine = adblock; return ok; }); }
function enableEngineOn(sess) { adblock.enableOn(sess); }
function disableEngineOn(sess) { adblock.disableOn(sess); }
// Kosmetik, kakrutor och räknare för adraze-preload.js
adblock.registerIpc(ipcMain);

function installAdblockOn(sess) {
  blockedSessions.add(sess);
  blocksida.serveraPa(sess);   // adraze://adblock
  adblock.install(sess);
  if (!engine) loadEngine();
}

// Popup-fönster som får öppnas på riktigt trots att de är korsdomän: inloggning/betalning.
const POPUP_TRUSTED = /(^|\.)(accounts\.google\.com|google\.com|appleid\.apple\.com|apple\.com|login\.microsoftonline\.com|login\.live\.com|microsoft\.com|facebook\.com|github\.com|bankid\.com|stripe\.com|paypal\.com|klarna\.com|yahoo\.com|twitch\.tv|discord\.com|auth0\.com|okta\.com|linkedin\.com|x\.com|twitter\.com|slack\.com|zoom\.us|adyen\.com|swish\.nu|trustly\.com|vipps\.no|mobilepay\.dk|spotify\.com|amazon\.com|amazon\.se|steamcommunity\.com|steampowered\.com|epicgames\.com|battle\.net|dropbox\.com|atlassian\.com|gitlab\.com|bitbucket\.org|shopify\.com|frejaeid\.com|signicat\.com|criipto\.com|nets\.eu|paypalobjects\.com|duosecurity\.com)$/i;
// Samma lista som skalets instantDanger (ui/shell.js) – håll dem i synk.
function instantDangerMain(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    const list = ['farlig.exempel.se', 'bank-verifiering.se', 'testsafebrowsing.appspot.com'];
    return list.some((x) => h === x || h.endsWith('.' + x)) || /phish|malware|bluff|scam/i.test(h);
  } catch { return false; }
}
function popupTrustedHost(url) { try { return POPUP_TRUSTED.test(new URL(url).hostname); } catch { return false; } }
function siteOf(url) {
  try { const p = new URL(url).hostname.toLowerCase().split('.'); return (p.length > 2 && /^(co|com|org|net|gov|edu|ac)$/.test(p[p.length - 2])) ? p.slice(-3).join('.') : p.slice(-2).join('.'); } catch { return ''; }
}
function sameSite(a, b) { const x = siteOf(a); return !!x && x === siteOf(b); }
// Ska den här navigeringen/popupen dödas direkt? (annons/tracker/skräp-schema)
function isBlockedTarget(url, sourceUrl) {
  if (!/^https?:/i.test(url)) return true;            // javascript:, data:, blob:, about:blank-kedjor
  try {
    if (adblock.checkTarget(url, sourceUrl)) return true;   // main_frame-regler + Säkerkolls popup-värdar
  } catch {}
  return !!hostCategory(url);
}
// När vi ersätter user-agent-strängen slutar Chromium skicka Sec-CH-UA-client hints.
// En "Chrome" utan client hints ser bot-aktig ut för Google → vi återinför dem så de
// matchar vår UA (Chrome-version ur UA, plattform ur process.platform).
function chMajor() { return (app.userAgentFallback.match(/Chrome\/(\d+)/) || [])[1] || '130'; }
function chPlatform() {
  return process.platform === 'win32' ? 'Windows'
       : process.platform === 'darwin' ? 'macOS' : 'Linux';
}
function applyClientHints(sess) {
  try {
    const v = chMajor();
    const brand = `"Not;A=Brand";v="8", "Chromium";v="${v}", "Google Chrome";v="${v}"`;
    const plat = `"${chPlatform()}"`;
    sess.webRequest.onBeforeSendHeaders((details, cb) => {
      const h = details.requestHeaders;
      h['sec-ch-ua'] = brand;
      // Anpassa: sidopanel – en app i mobilvy säger "mobil Android" även i ledtrådarna (annars motsäger de UA:n)
      let mob = false; try { mob = !!(details.webContents && details.webContents.__adrazeMobil); } catch {}
      h['sec-ch-ua-mobile'] = mob ? '?1' : '?0';
      h['sec-ch-ua-platform'] = mob ? '"Android"' : plat;
      // Sajternas eget mörka läge (anpassa-tema.js): Google m.fl. väljer mörk eller ljus sida på servern efter den här
      // ledtråden, inte efter CSS. Chrome skickar den när sajten bett om den (Accept-CH); Electron sparar inte sådana
      // önskemål, så den skickas med varje sidhämtning. Den säger samma sak som prefers-color-scheme redan gör.
      if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
        try { h['sec-ch-prefers-color-scheme'] = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'; } catch {}
      }
      try { adblock.utgaende(details); } catch {}   // Blockera cookies (tredjepart/alla)
      cb({ requestHeaders: h });
    });
  } catch {}
}

let incognitoAdblockDone = false;
function ensureIncognitoAdblock() {
  if (incognitoAdblockDone) return;
  incognitoAdblockDone = true;
  try { const s = session.fromPartition('skoll-incognito'); applyClientHints(s); webb.installPermissions(s, true); installAdblockOn(s); trackDownloads(s); } catch {}
}

/* Metadata-bedömning + checkUrl finns i scanner.js (delas med testriggen). */
// Bings marknad för dagens bild (bildtexten kommer på marknadens språk): svenska som förut, annars användarens språk där Bing har en marknad
const BING_MKT = { sv: 'sv-SE', en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', nl: 'nl-NL', pt: 'pt-BR', 'pt-PT': 'pt-PT', da: 'da-DK', fi: 'fi-FI', no: 'nb-NO', nb: 'nb-NO',
  pl: 'pl-PL', ru: 'ru-RU', tr: 'tr-TR', ja: 'ja-JP', ko: 'ko-KR', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW', ar: 'ar-SA', he: 'he-IL', hi: 'hi-IN', id: 'id-ID', th: 'th-TH', vi: 'vi-VN', uk: 'uk-UA', cs: 'cs-CZ', el: 'el-GR', hu: 'hu-HU', ro: 'ro-RO' };
async function dailyImage() {
  try {
    const res = await fetch('https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=' + (BING_MKT[uiLang || 'sv'] || 'en-US'),
      { signal: AbortSignal.timeout(6000) });
    const j = await res.json(); const img = j?.images?.[0];
    if (img?.url) return { url: 'https://www.bing.com' + img.url, credit: img.copyright || '' };
  } catch {}
  return { url: null, credit: '' };
}

/* ────────── Felsida (sidan kunde inte laddas) ────────── */
// Ritas in i Chromiums tomma chrome-error-dokument. Adressfältet behåller den riktiga adressen,
// och "Försök igen" laddar om den. Ingen sida, inga nätanrop – bara text och en knapp.
function felText(code, host) {
  const stavning = T('Kolla att adressen är rätt stavad'), dns = T('Kolla dina DNS-inställningar'), fel = T('Eller så är sidan bara fel eller nere just nu');
  if ([-21, -106, -109].includes(code)) return [T('Du är inte ansluten till internet'), T('Säkerkoll kommer inte ut på nätet just nu.'), [T('Kolla wifi eller nätverkskabeln'), T('Starta om routern'), dns]];
  if ([-105, -137].includes(code)) return [T('Sidan kan inte nås'), T('Det gick inte att hitta servern för {host}.', { host }), [stavning, dns, fel]];
  if ([-7, -118].includes(code)) return [T('Sidan kan inte nås'), T('{host} tog för lång tid att svara.', { host }), [T('Försök igen om en stund'), dns, fel]];
  if (code === -102) return [T('Sidan kan inte nås'), T('{host} vägrade att ansluta.', { host }), [stavning, fel]];
  if (code <= -200 && code > -300) return [T('Anslutningen är inte säker'), T('Certifikatet för {host} är ogiltigt. Säkerkoll stoppade sidan för att skydda dig.', { host }), [T('Kolla att datorns datum och tid stämmer'), fel]];
  return [T('Sidan kan inte nås'), T('Det gick inte att ladda {host}.', { host }), [stavning, dns, fel]];
}
function visaFelsida(wc, code, desc, url) {
  let host = url; try { host = new URL(url).hostname; } catch {}
  const [rubrik, text, tips] = felText(code, host);
  const d = { rubrik, text, tips, kod: String(desc || 'ERR_FAILED'), knapp: T('Försök igen'), url, lang: uiLang || 'sv', rtl: RTL_SPRAK.has(uiLang) };
  const kod = `(() => { const d = ${JSON.stringify(d)};
    document.title = d.rubrik;
    try { document.documentElement.lang = d.lang; document.documentElement.dir = d.rtl ? 'rtl' : 'ltr'; } catch {}
    const s = document.createElement('style');
    s.textContent = \`html{background:#141414}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:#ececec;background:radial-gradient(ellipse at 50% 30%,#1f1f1f 0,#141414 60%)}
      .b{max-width:480px;padding:32px 24px;text-align:center}
      .papper{width:112px;height:140px;margin:0 auto 30px;filter:drop-shadow(0 18px 30px rgba(0,0,0,.55))}
      h1{font-size:24px;font-weight:600;margin:0 0 8px;letter-spacing:-.01em}
      .t{margin:0;color:#9b9b9b;word-break:break-word}
      ul{list-style:none;margin:22px auto 0;padding:14px 18px;text-align:left;background:#1c1c1c;border:1px solid #2b2b2b;border-radius:12px;color:#bdbdbd;display:inline-block}
      li{position:relative;padding-left:18px;margin:5px 0}li::before{content:"";position:absolute;left:2px;top:.68em;width:5px;height:5px;border-radius:50%;background:#5a5a5a}
      code{display:block;margin-top:18px;font:12px ui-monospace,monospace;color:#5f5f5f}
      button{margin-top:24px;padding:10px 24px;border:1px solid #3a3a3a;border-radius:999px;background:#262626;color:#f2f2f2;font:600 14px system-ui,sans-serif;cursor:pointer;transition:background .15s,border-color .15s}
      button:hover{background:#303030;border-color:#4a4a4a}button:focus-visible{outline:2px solid #8a8a8a;outline-offset:3px}\`;
    document.head.replaceChildren(s);
    document.body.innerHTML = '<div class="b"><svg class="papper" viewBox="0 0 112 140" fill="none">'
      + '<path d="M8 4h70l30 30v98a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z" fill="#2a2a2a" stroke="#3a3a3a" stroke-width="1.5"/>'
      + '<path d="M78 4v24a6 6 0 0 0 6 6h24z" fill="#3d3d3d" stroke="#4a4a4a" stroke-width="1.5" stroke-linejoin="round"/>'
      + '<path d="M78 34h30" stroke="#000" stroke-opacity=".25" stroke-width="3"/>'
      + '<g stroke="#454545" stroke-width="5" stroke-linecap="round"><path d="M22 56h50"/><path d="M22 72h66"/><path d="M22 88h40"/></g>'
      + '<g stroke="#6a6a6a" stroke-width="3.5" stroke-linecap="round"><path d="M44 106l12 12M56 106l-12 12"/></g></svg>'
      + '<h1></h1><p class="t"></p><ul></ul><code></code><div><button type="button"></button></div></div>';
    document.querySelector('h1').textContent = d.rubrik;
    document.querySelector('.t').textContent = d.text;
    const ul = document.querySelector('ul');
    for (const t of d.tips) { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); }
    document.querySelector('code').textContent = d.kod;
    const k = document.querySelector('button'); k.textContent = d.knapp;
    k.onclick = () => { location.href = d.url; }; })()`;
  // Chromium hinner byta till felsidans dokument strax efter did-fail-load
  setTimeout(() => { try { if (!wc.isDestroyed()) wc.executeJavaScript(kod, true).catch(() => {}); } catch {} }, 60);
}

/* ────────── Vy-hantering (per fönster) ────────── */
function canGo(wc, dir) {
  try { return dir < 0 ? wc.navigationHistory.canGoBack() : wc.navigationHistory.canGoForward(); }
  catch { return dir < 0 ? wc.canGoBack() : wc.canGoForward(); }
}
function applyBounds(ctx) {
  if (!ctx) return;
  try { sidopanel.placera(ctx); } catch {}   // Anpassa: sidopanel – appens vy följer med (dold när fliken visar video i helskärm)
  if (ctx.findView) positionFind(ctx);
  if (ctx.notisView) positionNotis(ctx);
  const b = ctx.bounds;
  if (ctx.htmlFull && ctx.visibleTab && ctx.views.has(ctx.visibleTab)) {   // video/element i helskärm → täck HELA fönstret (över verktygsrad + flikar)
    const cb = ctx.win.getContentBounds();
    ctx.views.get(ctx.visibleTab).setBounds({ x: 0, y: 0, width: Math.round(cb.width), height: Math.round(cb.height) });
    if (ctx.kryptoView) ctx.kryptoView.setVisible(false);
    if (ctx.chattView) ctx.chattView.setVisible(false);
    return;
  }
  const full = ctx.kryptoOpen && ctx.kryptoFull;              // Krypto i helskärm (täcker webbytan)
  // Sidopanelerna glider in/ut (panelSlide driver pK/pC 0→1). Webbsidan byter bredd EN gång: när panelen
  // har glidit klart in, eller direkt när den börjar glida ut – då slipper sidan räknas om varje bildruta.
  const tK = (ctx.kryptoOpen && !full) ? 1 : 0, tC = (ctx.chattOpen && !ctx.chattFull) ? 1 : 0;
  if (ctx.pK === undefined) { ctx.pK = tK; ctx.pC = tC; }
  if (full || !ctx.kryptoOpen && ctx.kryptoFull) ctx.pK = tK;
  if (ctx.chattFull) ctx.pC = tC;
  if (ctx.pK !== tK || ctx.pC !== tC) panelSlide(ctx);
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const eK = ease(ctx.pK), eC = ease(ctx.pC);
  const kw = (tK && ctx.pK === 1) ? falkInst.bredd() : 0;             // sidopanelens bredd för webbsidan (0 i helskärm – panelen ligger ovanpå)
  const cw = (tC && ctx.pC === 1) ? CHATT_W : 0;              // chattens sidopanel (till vänster om Krypto om båda är öppna)
  const R = Math.round;
  { const inset = (ctx.kryptoOpen && full) || (ctx.chattOpen && ctx.chattFull) ? R(b.width) : kw + cw;   // skalets egna sidor får samma högerkant som webbsidan
    if (ctx.panelInset !== inset) { ctx.panelInset = inset; sendTo(ctx, 'panel-inset', inset); } }
  if (ctx.visibleTab && ctx.views.has(ctx.visibleTab)) {
    ctx.views.get(ctx.visibleTab).setBounds({ x: R(b.x + ctx.leftInset), y: R(b.y + ctx.topInset), width: Math.max(0, R(b.width - kw - cw - ctx.leftInset)), height: R(b.height - ctx.topInset) });
  }
  if (ctx.chattView) {
    const vis = ctx.chattFull ? ctx.chattOpen : ctx.pC > 0;
    const mini = !vis && !ctx.chattOpen && ctx.chattMini;
    ctx.chattView.setVisible(vis || !!mini);
    // Den lilla rutan har rundade hörn: genomskinlig vy medan den visas (annars syns vita hörn)
    if (ctx.chattView._mini !== !!mini) { ctx.chattView._mini = !!mini; try { ctx.chattView.setBackgroundColor(mini ? '#00000000' : '#ffffff'); } catch {} }
    if (mini) {
      const w = ctx.chattMini.lage === 'ring' ? 360 : 320, h = ctx.chattMini.h;
      ctx.chattView.setBounds({ x: R(b.x + b.width - kw - w - 14), y: R(b.y + ctx.topInset + 12), width: w, height: h });
    }
    if (vis) {
      if (ctx.chattFull) ctx.chattView.setBounds({ x: R(b.x + ctx.leftInset), y: R(b.y), width: Math.max(0, R(b.width - kw - ctx.leftInset)), height: R(b.height) });
      else ctx.chattView.setBounds({ x: R(b.x + b.width - (tK && tC ? falkInst.bredd() * eK : 0) - CHATT_W * eC), y: R(b.y), width: CHATT_W, height: R(b.height) });   // vid byte glider chatten rakt in under Krypto som glider ut
    }
  }
  if (ctx.kryptoView) {
    const vis = full ? true : ctx.pK > 0;
    ctx.kryptoView.setVisible(vis);
    // Krypto får veta när panelen öppnas/stängs (nytt samtal om den varit stängd i 30 min, se krypto.html)
    if (ctx.kryptoView._vis !== vis) { ctx.kryptoView._vis = vis; try { ctx.kryptoView.webContents.send('krypto-synlig', vis); } catch {} }
    if (vis) {
      if (full) ctx.kryptoView.setBounds({ x: R(b.x + ctx.leftInset), y: R(b.y), width: R(b.width - ctx.leftInset), height: R(b.height) });
      else ctx.kryptoView.setBounds({ x: R(b.x + b.width - falkInst.bredd() * eK), y: R(b.y), width: falkInst.bredd(), height: R(b.height) });
    }
  }
}
// Glid-animation för sidopanelerna: ~220 ms, ca 60 bilder/s. Respekterar "minska rörelse" i systemet.
const SLIDE_MS = 220;
function panelSlide(ctx) {
  if (ctx._slide) return;
  let last = Date.now();
  ctx._slide = setInterval(() => {
    if (!ctx.win || ctx.win.isDestroyed()) { clearInterval(ctx._slide); ctx._slide = null; return; }
    const now = Date.now(), d = (require('electron').systemPreferences.getAnimationSettings?.().prefersReducedMotion ? 1 : (now - last) / SLIDE_MS); last = now;
    const tK = (ctx.kryptoOpen && !(ctx.kryptoOpen && ctx.kryptoFull)) ? 1 : 0, tC = (ctx.chattOpen && !ctx.chattFull) ? 1 : 0;
    const step = (p, t) => t > p ? Math.min(t, p + d) : Math.max(t, p - d);
    ctx.pK = step(ctx.pK, tK); ctx.pC = step(ctx.pC, tC);
    if (ctx.pK === tK && ctx.pC === tC) { clearInterval(ctx._slide); ctx._slide = null; }
    applyBounds(ctx);
  }, 16);
}
function raiseKrypto(ctx) { if (ctx && ctx.chattView) ctx.win.contentView.addChildView(ctx.chattView); if (ctx && ctx.kryptoView) ctx.win.contentView.addChildView(ctx.kryptoView); }
function showOnly(ctx, tabId) {
  const now = Date.now();
  // Byter man flik medan en video står i helskärm lämnar den helskärmen (som i Chrome). Annars täckte den
  // nya fliken hela fönstret utan flikrad, och F11 kom inte ut eftersom htmlFull aldrig släpptes.
  if (ctx.htmlFull && ctx.htmlFullTab !== tabId) { const was = ctx._wasFull; avslutaHtmlFull(ctx); setFull(ctx, was); }
  if (ctx.visibleTab && ctx.visibleTab !== tabId) ctx.lastActive.set(ctx.visibleTab, now); // starta ledig-klockan för fliken vi lämnar
  ctx.visibleTab = tabId; ctx.senasteFlik = tabId;   // Krypto: fliken man senast tittade på, även när skalet tillfälligt gömt den
  ctx.lastActive.set(tabId, now);
  ctx.views.forEach((v, id) => v.setVisible(id === tabId));
  if (ctx.findView && ctx.findTab !== tabId) closeFind(ctx, true);
  applyBounds(ctx); raiseKrypto(ctx);
  if (ctx.findView) { try { ctx.win.contentView.addChildView(ctx.findView); } catch {} positionFind(ctx); }
}
/* Kasta en dold, oanvänd flik: riv WebContentsView (frigör renderer-processen)
 * och minns bara URL:en. Ljudande flikar och inkognito lämnas ifred. */
function discardTab(ctx, tabId) {
  const v = ctx.views.get(tabId);
  if (!v || tabId === ctx.visibleTab || ctx.incognitoTabs.has(tabId)) return;
  const wc = v.webContents;
  try { if (wc.isCurrentlyAudible()) return; } catch {}   // spelar ljud (musik/video) → lämna ifred
  if (!anpFlikar.farSova(ctx, tabId, wc)) return;          // Anpassa: fästa flikar och bild-i-bild sover aldrig
  let url = ''; try { url = wc.getURL() || ''; } catch {}
  if (!/^https?:/i.test(url)) return;                      // bara riktiga webbsidor kan återuppstå
  ctx.discarded.set(tabId, url);
  try { ctx.win.contentView.removeChildView(v); } catch {}
  try { wc.close(); } catch {}
  ctx.views.delete(tabId); ctx.lastActive.delete(tabId);
  sendTo(ctx, 'tab-discarded', tabId);                     // skalet kan grå-markera fliken (valfritt)
}
/* Återuppliva en kastad flik: skapa vyn igen och ladda om sparad URL. */
function rehydrate(ctx, tabId) {
  const url = ctx.discarded.get(tabId);
  ctx.discarded.delete(tabId);
  const view = ensureView(ctx, tabId);
  if (url && flikUrlOk(url)) { try { view.webContents.loadURL(url).catch(() => {}); } catch {} }
  return view;
}
/* Svep: kasta varje dold flik som legat oanvänd längre än inställningen (Anpassa → flikar → Sovande flikar). */
function sweepIdleTabs() {
  const DISCARD_MS = anpFlikar.sovMs(); if (!DISCARD_MS) return;   // Anpassa: sovande flikar avstängt
  const now = Date.now();
  wins.forEach((ctx) => {
    if (!ctx || !ctx.views) return;
    ctx.views.forEach((_v, id) => {
      if (id === ctx.visibleTab) return;
      const last = ctx.lastActive.get(id) || now;
      if (now - last >= DISCARD_MS) discardTab(ctx, id);
    });
  });
}
/* ── Högerklicksmeny (Chromium-lik) ── */
async function savePage(ctx, wc) {
  const r = await dialog.showSaveDialog(ctx.win, { defaultPath: 'sida.html', filters: [{ name: T('Webbsida'), extensions: ['html'] }] });
  if (!r.canceled && r.filePath) { try { await wc.savePage(r.filePath, 'HTMLComplete'); } catch {} }
}
// Gissa ett filnamn för en bild utifrån adressen (data:-URL → tillägg från typen)
function bildFilnamn(src) {
  try {
    if (/^data:/i.test(src)) {
      const typ = (src.match(/^data:image\/([a-z0-9+.-]+)/i) || [])[1] || 'png';
      return 'bild.' + typ.replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    }
    const u = new URL(src);
    let namn = decodeURIComponent(u.pathname.split('/').pop() || '');
    if (!namn || !/\.[a-z0-9]{2,5}$/i.test(namn)) namn = (namn || 'bild') + '.jpg';
    return namn;
  } catch { return 'bild.jpg'; }
}
// "Spara bild som…": visa sparadialogen SJÄLV och ladda ner till den valda sökvägen (fungerar
// oavsett inställningen "Fråga var filen ska sparas"; namnet "…som…" lovar att man får välja).
async function sparaBildSom(ctx, wc, src) {
  if (!src) return;
  const r = await dialog.showSaveDialog(ctx.win, { defaultPath: path.join(webb.downloadDir(), bildFilnamn(src)) });
  if (r.canceled || !r.filePath) return;
  nastaLaddningSokvag = r.filePath;
  try { wc.downloadURL(src); } catch { nastaLaddningSokvag = ''; }
}
/* QR-koden för sidan: en liten ruta under adressfältet, OVANPÅ sidan (förr tog den över hela fliken).
 * Egen vy som nedladdningsrutan. Stängs med krysset, Esc, eller när man klickar någon annanstans. */
const QR_W = 322;
function positionQr(ctx, h) {
  if (!ctx || !ctx.qrView || !ctx.win || ctx.win.isDestroyed()) return;
  const cb = ctx.win.getContentBounds();
  if (typeof h === 'number') ctx._qrH = h;
  const top = Math.max(0, Math.round((ctx.topInset || Math.min(92, ctx.bounds ? ctx.bounds.y : 92)) + 2));
  const height = Math.max(120, Math.min(ctx._qrH || 420, cb.height - top - 8));
  // Under adressfältets högra del: till vänster om knapparna längst ut (som i Chrome och Brave)
  const x = Math.max(8, Math.round(cb.width - QR_W - Math.min(230, cb.width * 0.2)));
  try { ctx.qrView.setBounds({ x, y: anpVerktyg.popupY(ctx, top, height), width: QR_W, height }); } catch {}
}
function closeQr(ctx) {
  if (!ctx || !ctx.qrView) return;
  const v = ctx.qrView; ctx.qrView = null;
  try { ctx.win.contentView.removeChildView(v); } catch {}
  try { v.webContents.close(); } catch {}
  if (ctx._qrRepos) { try { ctx.win.removeListener('resize', ctx._qrRepos); ctx.win.removeListener('move', ctx._qrRepos); } catch {} ctx._qrRepos = null; }
}
const qrCtx = (e) => [...wins.values()].find((c) => c.qrView && !c.qrView.webContents.isDestroyed() && c.qrView.webContents === e.sender);
async function showQR(ctx, url) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !/^https?:/i.test(String(url || ''))) return;
  let dataUrl; try { dataUrl = await QRCode.toDataURL(url, { width: 800, margin: 0, errorCorrectionLevel: 'H', color: { dark: '#141414', light: '#ffffff' } }); } catch { return; }
  ctx._qrData = { url, dataUrl };
  if (ctx.qrView) { try { ctx.win.contentView.addChildView(ctx.qrView); } catch {} positionQr(ctx); ctx.qrView.webContents.send('qr-data', ctx._qrData); try { ctx.qrView.webContents.focus(); } catch {} return; }
  const view = new WebContentsView({ webPreferences: POPUP_PREFS({ transparent: true }) });
  try { view.setBackgroundColor('#00000000'); } catch {}
  ctx.qrView = view; ctx._qrH = 420;
  ctx.win.contentView.addChildView(view);
  positionQr(ctx);
  const repos = () => positionQr(ctx);
  ctx._qrRepos = repos; ctx.win.on('resize', repos); ctx.win.on('move', repos);
  view.webContents.loadFile(path.join(__dirname, 'ui', 'qr.html'), { query: palettFraga() });
  view.webContents.on('did-finish-load', () => { try { view.webContents.send('qr-data', ctx._qrData); view.webContents.focus(); } catch {} });
  view.webContents.on('blur', () => { if (ctx.qrView === view) closeQr(ctx); });   // klick någon annanstans stänger rutan
}
ipcMain.on('qr:visa', (e, url) => { const ctx = wins.get(e.sender.id); if (ctx) showQR(ctx, String(url || '')); });   // från skalet
ipcMain.on('qr:stang', (e) => { const ctx = qrCtx(e); if (ctx) closeQr(ctx); });
ipcMain.on('qr:storlek', (e, h) => { const ctx = qrCtx(e); if (ctx && Number(h) > 0) positionQr(ctx, Math.min(700, Math.round(Number(h)))); });
ipcMain.handle('qr:kopiera', (e, text) => { if (!qrCtx(e) || typeof text !== 'string' || text.length > 8192) return false; try { clipboard.writeText(text); return true; } catch { return false; } });
// Spara bilden i mappen för hämtade filer. Bara PNG från vår egen ruta, högst 4 MB, och namnet byggs här (aldrig av sidan).
ipcMain.handle('qr:spara', (e, d) => {
  try {
    if (!qrCtx(e)) return { ok: false };
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String((d && d.png) || ''));
    if (!m || m[1].length > 5_600_000) return { ok: false };
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return { ok: false };
    let host = 'sida'; try { host = new URL(String(d.url)).hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]/gi, '').slice(0, 60) || 'sida'; } catch {}
    const mapp = webb.downloadDir(); fs.mkdirSync(mapp, { recursive: true });
    let fil = path.join(mapp, `QR ${host}.png`);
    for (let i = 2; fs.existsSync(fil) && i < 200; i++) fil = path.join(mapp, `QR ${host} (${i}).png`);
    fs.writeFileSync(fil, buf, { flag: 'wx' });
    return { ok: true, fil: path.basename(fil) };
  } catch { return { ok: false }; }
});
/* Skriv ut: finns en skrivare → systemets utskriftsdialog. Annars faller vi
 * tillbaka på PDF (som Chromes "Spara som PDF") så knappen ALLTID gör något. */
async function makePdf(ctx, wc) {
  try {
    const data = await wc.printToPDF({ printBackground: true });
    let name = 'utskrift';
    try { name = (new URL(wc.getURL()).hostname.replace(/^www\./, '') || 'utskrift'); } catch {}
    const file = path.join(app.getPath('downloads'), name + '-' + Date.now() + '.pdf');
    fs.writeFileSync(file, data);
    await shell.openPath(file);
    sendTo(ctx, 'toast', T('Ingen skrivare hittades – sparade sidan som PDF och öppnade den.'));
  } catch { sendTo(ctx, 'toast', T('Kunde inte skriva ut sidan.')); }
}
async function printPage(ctx, wc) {
  let printers = [];
  try { printers = await wc.getPrintersAsync(); } catch {}
  if (printers && printers.length) { try { wc.print({}); return; } catch {} }
  await makePdf(ctx, wc);
}
function buildContextMenu(ctx, wc, params) {
  const nav = wc.navigationHistory;
  const url = wc.getURL();
  const t = [];
  t.push({ label: T('Tillbaka'), enabled: nav.canGoBack(), click: () => { try { nav.goBack(); } catch { wc.goBack(); } } });
  t.push({ label: T('Framåt'), enabled: nav.canGoForward(), click: () => { try { nav.goForward(); } catch { wc.goForward(); } } });
  t.push({ label: T('Läs in igen'), click: () => wc.reload() });
  t.push({ type: 'separator' });
  if (params.linkURL) {
    t.push({ label: T('Öppna länk i ny flik'), click: () => sendTo(ctx, 'open-new-tab', params.linkURL) });
    t.push({ label: T('Kopiera länkadress'), click: () => clipboard.writeText(params.linkURL) });
    t.push({ type: 'separator' });
  }
  if (params.mediaType === 'image' && params.srcURL) {
    t.push({ label: T('Spara bild som…'), click: () => sparaBildSom(ctx, wc, params.srcURL) });
    t.push({ label: T('Kopiera bildadress'), click: () => clipboard.writeText(params.srcURL) });
    t.push({ type: 'separator' });
  }
  if (params.mediaType === 'video') {
    t.push({ label: T('Bild-i-bild'), accelerator: 'CmdOrCtrl+Shift+P', click: () => bildIBild(ctx, wc) });
    t.push({ type: 'separator' });
  }
  if (params.isEditable) {
    t.push({ label: T('Klipp ut'), role: 'cut', enabled: params.editFlags.canCut });
    t.push({ label: T('Kopiera'), role: 'copy', enabled: params.editFlags.canCopy });
    t.push({ label: T('Klistra in'), role: 'paste', enabled: params.editFlags.canPaste });
    t.push({ type: 'separator' });
  } else if (params.selectionText && params.selectionText.trim()) {
    const sel = params.selectionText.trim();
    const short = sel.length > 24 ? sel.slice(0, 24) + '…' : sel;
    t.push({ label: T('Kopiera'), role: 'copy' });
    t.push({ label: T('Sök med Säkerkoll Sök efter "{x}"', { x: short }), click: () => sendTo(ctx, 'open-new-tab', 'https://search.adraze.app/search?q=' + encodeURIComponent(sel)) });
    t.push({ type: 'separator' });
  }
  if (/^https?:/i.test(url) && blocksida.kanBlockeraElement(wc)) {
    t.push({ label: T('Blockera element'), click: () => blocksida.blockeraElement(wc, params.x, params.y, { rad: T('Klicka på det du vill dölja · Esc avbryter'), klar: T('Dolt. Ångra under säkerkoll://adblock') }) });
    t.push({ type: 'separator' });
  }
  { const v = avancerat.menyval(wc); if (v.length) t.push(...v, { type: 'separator' }); }   // Anpassa → Avancerat: "Redigera CSS för den här sajten"
  try { t.push(...sidopanel.menyval(ctx, wc)); } catch {}   // Anpassa: sidopanel – "Lägg till i sidopanelen" (sajten blir en app)
  t.push({ label: T('Spara som…'), click: () => savePage(ctx, wc) });
  t.push({ label: T('Skriv ut…'), click: () => printPage(ctx, wc) });
  t.push({ label: T('Skapa QR-kod för sidan'), click: () => showQR(ctx, url) });
  if (/^https?:/i.test(url)) { const o = oversattning(); const pa = wc.__ovs && wc.__ovs.lage !== 'original' && wc.__ovs.lage !== 'fel'; t.push(pa ? { label: T('Visa originalet'), click: () => oversattAterstall(ctx, wc) } : { label: o.namn, click: () => oversattSidan(ctx, wc, o.tl) }); }
  t.push({ type: 'separator' });
  t.push({ label: T('Visa sidans källa'), click: () => sendTo(ctx, 'open-tab-raw', 'view-source:' + url) });
  if (!barnNagonstans()) t.push({ label: T('Inspektera'), click: () => { try { if (!barnNagonstans()) wc.inspectElement(params.x, params.y); } catch {} } });
  Menu.buildFromTemplate(t).popup({ window: ctx.win });
}

/* Högerklicksmeny på skalet (startsida, verktygsrad, adressfält) – native-vyerna
 * har sin egen (buildContextMenu); skalets webContents hade ingen alls. */
async function buildShellMenu(ctx, wc, params) {
  const t = [];
  if (params.isEditable) {
    t.push({ label: T('Klipp ut'), role: 'cut', enabled: params.editFlags.canCut });
    t.push({ label: T('Kopiera'), role: 'copy', enabled: params.editFlags.canCopy });
    t.push({ label: T('Klistra in'), role: 'paste', enabled: params.editFlags.canPaste });
    t.push({ type: 'separator' });
    t.push({ label: T('Markera allt'), role: 'selectAll' });
  } else if (params.selectionText && params.selectionText.trim()) {
    t.push({ label: T('Kopiera'), role: 'copy' });
  } else {
    t.push({ label: T('Ny flik'), click: () => sendTo(ctx, 'open-new-tab') });
    t.push({ label: T('Nytt fönster'), click: () => createWindow(false, ctx) });
    t.push({ label: T('Ny inkognitoflik'), click: () => sendTo(ctx, 'new-incognito') });
    // Electron 45: clipboard.readText() ger ett löfte (förr en sträng). Utan await kastade .trim() här och menyn kom aldrig upp.
    let clip = '';
    try { clip = String((await clipboard.readText()) || '').trim(); } catch {}
    if (clip) {
      const short = clip.length > 32 ? clip.slice(0, 32) + '…' : clip;
      t.push({ type: 'separator' });
      t.push({ label: T('Klistra in och gå till "{x}"', { x: short }), click: () => sendTo(ctx, 'open-new-tab', clip) });
    }
    t.push({ type: 'separator' });
    t.push({ label: T('Historik'), click: () => sendTo(ctx, 'open-history') });
    t.push({ label: T('Inställningar'), click: () => sendTo(ctx, 'open-settings') });
  }
  if (t.length && ctx.win && !ctx.win.isDestroyed()) Menu.buildFromTemplate(t).popup({ window: ctx.win });
}

function ensureView(ctx, tabId) {
  if (ctx.views.has(tabId)) return ctx.views.get(tabId);
  const incognito = ctx.incognito || ctx.incognitoTabs.has(tabId);
  if (incognito) ensureIncognitoAdblock();
  // nodeIntegrationInSubFrames: kortväljaren måste nå fälten i kassornas iframes
  // (Stripe/PayPal/Klarna lägger varje fält i en egen ram). Preloaden är isolerad
  // från sidans JS (contextIsolation) och exponerar inget till sidan.
  const wp = { preload: path.join(__dirname, 'content-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: true };
  if (incognito) wp.partition = 'skoll-incognito';
  else if (KONTO_PER_FONSTER) wp.session = kontoSession(ctx.acctKey === undefined ? senasteKonto : ctx.acctKey);
  wp.defaultFontSize = webb.fontSize(); wp.defaultMonospaceFontSize = Math.round(webb.fontSize() * 13 / 16);
  const view = new WebContentsView({ webPreferences: wp });
  view.setVisible(false);
  ctx.win.contentView.addChildView(view);
  const wc = view.webContents;
  wc.__ctx = ctx;                       // för routing av innehålls-IPC (t.ex. pw:capture)
  wc.__tabId = tabId;
  // Brave-stil popup-hantering: filtermotorn (EasyLists popup-/annons-regler) avgör.
  // Nedladdningar rörs ALDRIG av det här — en download går via session.will-download,
  // aldrig genom window.open/navigering. Därför är även window.open-nedladdningar säkra.
  wc.setWindowOpenHandler((details) => {
    const url = details.url || '';
    const from = wc.getURL();
    // Webbsidor får aldrig öppna Säkerkolls egna sidor eller lokala filer (som chrome:// i Chrome)
    if (internAdress(url) && webbAdress(from)) return { action: 'deny' };
    if (/^(file|devtools|chrome|chrome-extension):/i.test(url)) return { action: 'deny' };
    // Popup-storm: Chrome/Brave tillåter EXAKT ett fönster per klick. Fler window.open inom
    // två sekunder från samma sida är en annonsflod (piratsajter) → allt utom det första dör.
    const st = wc.__popups || (wc.__popups = { t: 0, n: 0 }); const now = Date.now();
    st.n = (now - st.t < 2000) ? st.n + 1 : 1; st.t = now;
    if (st.n > 1) return { action: 'deny' };
    // Anpassa: popup-fönster tillåtna/blockerade för sajten (anpassa-sajt.js). Aldrig i barnläge (null = reglerna nedan).
    const egenPopup = anpassaSajt.popupBeslut(wc, details); if (egenPopup) return egenPopup;
    // Kassafönster (CapCut m.fl.): sidan öppnar ett tomt fönster direkt vid klicket på en riktig knapp
    // och skickar dit betalsidan först när servern svarat. Brave tillåter det; vi gör samma sak, men bara
    // för ett synligt knappklick nyss – och fönstret vaktas: går det till en annons/skräpadress stängs det.
    const lcK = wc.__lastClick, knappNyss = !!(lcK && lcK.knapp && now - lcK.t < 1500);
    // Googles inloggningsruta från Google-flödets egen flik (adraze.app/app-google) behöver window.opener –
    // den är ett riktigt fönster även i barnläge (annars kan en förälder inte låsa upp med Google)
    const googleRuta = !!(googleVantar && googleVantar.wcId === wc.id && /^https:\/\/accounts\.google\.com\//i.test(url));
    const tomt = !url || url === 'about:blank';
    const fonster = details.disposition === 'new-window' || (details.features && details.features.length);
    if (knappNyss && fonster && (tomt || (/^https?:/i.test(url) && !isBlockedTarget(url, from)))) {
      // Barnläge: aldrig ett riktigt fönster (där gällde varken spärr eller insyn) – en vanlig flik i stället
      if (reglerFor(ctx) && !googleRuta) { if (/^https?:/i.test(url)) sendTo(ctx, 'open-new-tab', url); return { action: 'deny' }; }
      wc.__kassaFonster = now;
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, resizable: true, autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'content-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, session: wc.session } } };   // samma kontos kakor som fliken
    }
    if (adblockOn && (!/^https?:/i.test(url) || isBlockedTarget(url, from))) {
      return { action: 'deny' };                                  // annons/pop-under/skräp-schema → död
    }
    // Äkta popup (t.ex. "Logga in med Google"/OAuth) öppnas med window.open + fönster-features och
    // måste vara ett RIKTIGT fönster med window.opener + delad session. Men det får BARA gälla
    // samma sajt eller kända inloggnings-/betaltjänster – allt annat är popunder-mönstret från
    // annonssajter (popunder) och dödas helt.
    if (details.disposition === 'new-window' || (details.features && details.features.length)) {
      if (sameSite(url, from) || popupTrustedHost(url)) {
        if (reglerFor(ctx) && !googleRuta) { if (/^https?:/i.test(url)) sendTo(ctx, 'open-new-tab', url); return { action: 'deny' }; }   // barnläge: flik, inte fönster
        return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, resizable: true, autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'content-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, session: wc.session } } };   // inloggningsrutan delar flikens (kontots) kakor   // samma Chrome-förklädnad som flikarna, annars stoppar Google inloggningen
      }
      // Korsdomän-fönster från en okänd sajt = popunder. Dör helt – blir inte ens en flik.
      // (Vanliga länkar med target=_blank har inga fönster-features och blir flik som vanligt.)
      return { action: 'deny' };
    }
    // Popunder-vakt: en ny flik till en ANNAN sajt får bara öppnas om användarens senaste klick
    // satt på en riktig länk dit (target=_blank, mitten-/Ctrl-klick). Piratsajternas trick –
    // klick var som helst → a.click()/window.open mot en annonsdomän – stoppas här.
    if (url && !sameSite(url, from) && !popupTrustedHost(url)) {
      const lc = wc.__lastClick, nu = Date.now();
      const viaLink = !!(lc && nu - lc.t < 3000 && (lc.href ? sameSite(lc.href, url)
        : (wc.__linkClicks || []).some((c) => nu - c.t < 60000 && sameSite(c.href, url))));   // bekräftat i en "Du lämnar …"-ruta
      if (!viaLink) return { action: 'deny' };
    }
    if (url) sendTo(ctx, 'open-new-tab', url);                     // vanlig ny flik (Ctrl/mitten-klick, target=_blank)
    return { action: 'deny' };
  });
  // Vakt för kassafönster som släppts igenom ovan: går fönstret till en annons-/skräpadress stängs det direkt.
  wc.on('did-create-window', (child) => {
    try {
      const cwc = child.webContents;
      // Stäng EFTER händelsen – att förstöra fönstret mitt i en navigeringshändelse kraschar Electron.
      const vakta = (e, url) => { if (adblockOn && /^https?:/i.test(url || '') && isBlockedTarget(url, from0())) { try { e && e.preventDefault && e.preventDefault(); } catch {} setTimeout(() => { try { if (!child.isDestroyed()) child.close(); } catch {} }, 0); } };
      const from0 = () => { try { return wc.getURL(); } catch { return ''; } };
      cwc.on('will-navigate', vakta);
      cwc.on('will-redirect', vakta);
      cwc.on('did-start-navigation', (e, url, inPage, isMain) => { if (isMain && !inPage) vakta(null, url); });
    } catch {}
  });
  blocksida.fliken(wc);   // Glöm mig när jag stänger webbplatsen
  avancerat.flik(wc);     // Anpassa → Avancerat: egen CSS vid varje sidladdning + användarskript (inte inkognito/barnläge)
  wc.on('will-navigate', (e, url) => {
    if (internAdress(url) && webbAdress(wc.getURL())) { e.preventDefault(); return; }
    if (/^(file|devtools|chrome|chrome-extension):/i.test(url)) { e.preventDefault(); return; }   // aldrig lokala filer i en flik
    // Ad/tracker-mål → blockera helt.
    if (adblockOn && isBlockedTarget(url, wc.getURL())) { e.preventDefault(); if (adblock.isDanger(url, wc.getURL())) sendTo(ctx, 'adraze-danger', tabId, url); return; }
    // Aggressiv: sidan försöker skicka hela fliken till en annan sajt utan att du klickat
    // (tab-under/omdirigering från reklamskript, som 7movies → casinosidor) → stoppa.
    if (adblockOn && blockinst.get().niva === 'aggressiv' && /^https?:/i.test(url) && !sameSite(url, wc.getURL()) && !popupTrustedHost(url)) {
      const lc = wc.__lastClick;
      if (!(lc && Date.now() - lc.t < 5000)) {
        e.preventDefault();
        adblockCount++; broadcast('adblock:count', adblockCount); traff('ad', wc.session); flikBlockerad(wc);
        sendTo(ctx, 'toast', T('Säkerkoll stoppade en omdirigering till {x}', { x: siteOf(url) || url }));
        return;
      }
    }
    // Samma origin (formulär-POST, 2FA-kod, fler-stegs-inloggning) → låt navigeringen ske NATIVT så POST-datan
    // bevaras. preventDefault + omladdning via loadURL blir en GET → koden/formuläret tappas (GitHub-2FA-buggen).
    let sameOrigin = false;
    try { sameOrigin = new URL(url).origin === new URL(wc.getURL()).origin; } catch {}
    if (sameOrigin) return;
    // Korsdomän: navigera NATIVT även här. preventDefault + loadURL i skalet gjorde om navigeringen till GET,
    // och då dog allt som svarar med POST över domängräns – Googles "form_post"-svar till Adobe/IMS
    // ("unsupported method GET please try with [POST]"), SAML-inloggningar, betalningar som postar
    // tillbaka till butiken. Skyddet ligger kvar: kända bluffadresser stoppas synkront här (samma lista
    // som skalets instantDanger), allt annat kollas i bakgrunden av skalet vid did-navigate
    // (backgroundCheck stoppar sidan och visar varningen), och familjefiltret kollas vid ankomst.
    if (instantDangerMain(url)) { e.preventDefault(); sendTo(ctx, 'link-navigate', tabId, url); return; }
  });
  wc.on('will-redirect', (e, url) => {
    if (adblockOn && isBlockedTarget(url, wc.getURL())) { try { e.preventDefault(); } catch {} }
  });
  // Säkerkoll stoppade huvudsidan (security-listan) → skalets röda varning i stället för en tom sida
  wc.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (isMain && code === -20 && adblock.isDanger(url)) sendTo(ctx, 'adraze-danger', tabId, url);
    // Endast HTTPS: sajten svarade inte säkert → skalet frågar om man vill fortsätta osäkert
    const httpUrl = isMain ? webb.httpsFailed(wc, code, url) : null;
    if (httpUrl) sendTo(ctx, 'https-failed', tabId, httpUrl);
    // Electron visar ingen egen felsida → tom vit sida och man står fast. Rita en "Sidan kan inte nås" i stället.
    else if (isMain && code !== -3 && code !== -20 && /^https?:/i.test(url || '')) visaFelsida(wc, code, _desc, url);
  });
  const wcId = wc.id;
  wc.on('did-navigate', (_e, url) => { sendTo(ctx, 'did-navigate', tabId, url, canGo(wc, -1), canGo(wc, 1)); googleNavigerade(wcId, url); });
  wc.once('destroyed', () => { if (googleVantar && googleVantar.wcId === wcId) googleAvbryt(googleVantar); });
  if (ctx.mutedTabs && ctx.mutedTabs.has(tabId)) { try { wc.setAudioMuted(true); } catch {} }
  wc.on('audio-state-changed', (ev) => sendTo(ctx, 'tab-audio', tabId, !!(ev && ev.audible)));
  wc.on('found-in-page', (_e, r) => { if (ctx.findView && ctx.findTab === tabId) { try { ctx.findView.webContents.send('find-result', { active: r.activeMatchOrdinal, total: r.matches }); } catch {} } });
  wc.on('did-start-navigation', (_e, _u, inPage, isMain) => { if (isMain && !inPage && ctx.findTab === tabId) closeFind(ctx, true); });
  wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) { sendTo(ctx, 'did-navigate', tabId, url, canGo(wc, -1), canGo(wc, 1)); googleKlar(ctx, tabId, wcId, url); } });
  wc.on('page-title-updated', (_e, title) => sendTo(ctx, 'title', tabId, title));
  // Sidans favicon-adress går till skalet: bara http(s)- eller data:image-adresser med rimlig längd
  wc.on('page-favicon-updated', (_e, favs) => {
    const f = (favs || [])[0];
    const ok = typeof f === 'string' && ((/^https?:\/\//i.test(f) && f.length <= 4096) || (/^data:image\//i.test(f) && f.length <= 200000));
    sendTo(ctx, 'favicon', tabId, ok ? f : null);
  });
  wc.on('did-start-loading', () => sendTo(ctx, 'loading', tabId, true));
  wc.on('did-stop-loading', () => {
    sendTo(ctx, 'loading', tabId, false);
    if (wc.__reader) return;
    lasvy.kanLasa(wc).then((ok) => { wc.__readerable = ok; sendTo(ctx, 'reader-available', tabId, ok, false); });
  });
  wc.on('did-start-navigation', (_e, _u, inPage, isMain) => { if (isMain && !inPage && wc.__pip) { wc.__pip = null; skickaPip(wc); } });
  wc.on('did-start-navigation', (_e, _u, inPage, isMain) => { if (isMain && !inPage) { wc.__reader = false; sendTo(ctx, 'reader-available', tabId, false, false); } });
  wc.on('did-start-navigation', (_e, _u, inPage, isMain) => { if (isMain && !inPage && wc.__blocked) { wc.__blocked = 0; sendTo(ctx, 'adblock:tab', tabId, 0); } });
  wc.on('dom-ready', () => { try { if (ctx.defaultZoom !== 1) wc.setZoomFactor(ctx.defaultZoom); } catch {} });
  // Video/element går i helskärm (sidans egen fullscreen-knapp) → täck HELA skärmen
  wc.on('enter-html-full-screen', () => { if (!ctx.htmlFull) ctx._wasFull = ctx.win.isFullScreen(); ctx.htmlFull = true; ctx.htmlFullTab = tabId; setFull(ctx, true); applyBounds(ctx); });
  wc.on('leave-html-full-screen', () => {
    // Ofrivilligt = fönstret har just tappat fokus (klick på en annan skärm).
    // Då bad ingen om att lämna: sätt tillbaka fönstrets helskärm och be sidan
    // gå in i sin igen. Esc eller sidans egen knapp sker med fokus kvar.
    const involuntary = ctx.htmlFull && (!ctx.win.isFocused() || Date.now() - (ctx._blurAt || 0) < 1500);
    if (involuntary) {
      setFull(ctx, true);
      setTimeout(() => {
        try { wc.executeJavaScriptInIsolatedWorld(999, [{ code: 'window.__adrazeRefull && window.__adrazeRefull()' }], true); } catch {}
        // Gick sidan inte tillbaka i helskärm (ingen gest godkänd) får fönstret
        // inte stå kvar utan flikrad. Då gäller vanlig exit.
        setTimeout(async () => {
          let inFs = false;
          try { inFs = await wc.executeJavaScriptInIsolatedWorld(999, [{ code: '!!document.fullscreenElement' }]); } catch {}
          if (!inFs) { ctx.htmlFull = false; ctx.htmlFullTab = null; setFull(ctx, ctx._wasFull); applyBounds(ctx); }
        }, 600);
      }, 120);
      return;
    }
    ctx.htmlFull = false; ctx.htmlFullTab = null; setFull(ctx, ctx._wasFull); applyBounds(ctx);
  });
  wc.on('context-menu', (_e, params) => { try { buildContextMenu(ctx, wc, params); } catch {} });
  wc.on('did-finish-load', async () => {
    try {
      const url = wc.getURL();
      if (!/^https?:/i.test(url)) return;
      const feats = await wc.executeJavaScript(EXTRACT_JS).catch(() => null);
      const res = analyzeContent(feats);
      if (res) sendTo(ctx, 'content-warning', tabId, url, res);
    } catch {}
  });
  anpassaSajt.flik(wc, ctx, tabId);   // Anpassa: zoom, mörkt läge, ljud och JavaScript per sajt (efter dom-ready-zoomen ovan)
  ctx.views.set(tabId, view);
  raiseKrypto(ctx);
  return view;
}

/* ────────── IPC – globala tjänster (fönsteroberoende) ────────── */
ipcMain.handle('skoll:check-url', (_e, url) => checkUrl(url));
ipcMain.handle('skoll:daily-image', () => dailyImage());
require('./anpassa-startsida').init();   // Anpassa/startsida: startsidans nycklar + väder och ortsök (Open-Meteo)
async function setAdblockOn(on) {
  adblockOn = !!on;
  await loadEngine();
  for (const s of blockedSessions) {
    try { adblockOn ? enableEngineOn(s) : disableEngineOn(s); } catch {}
  }
  broadcast('blockinst:andrat', { raknare: blockinst.get().raknare, pa: adblockOn });
  blocksida.skickaTillSidor('blockinst:andrat');
  return adblockOn;
}
ipcMain.handle('skoll:adblock-toggle', (_e, on) => setAdblockOn(on));
ipcMain.handle('adraze:open-anyway', (_e, url) => { adblock.openAnyway(String(url || '')); return true; });
ipcMain.handle('skoll:adblock-state', () => ({ on: adblockOn, count: adblockCount, raknare: blockinst.get().raknare }));
let senasteTema = 'light';   // skalets tema (för adraze://-sidorna)
blocksida.setup({
  adblock, broadcast, satPa: setAdblockOn, webb, apiBas: process.env.ADRAZE_API || 'https://api.adraze.app',
  tema: () => senasteTema, sprak: () => uiLang, localeDict: (l) => localeDict(l),
  toast: (wc, text) => { const ctx = wc.__ctx; if (ctx) sendTo(ctx, 'toast', text); },
});
/* Säkerkoll-kontot: samma konton som adraze.app (api.adraze.app). Webbläsaren skickar app:true och
 * får sessionen som en nyckel (Bearer) i stället för kakor. Svaren översätts till skalets gamla form
 * ({ ok, needCode, token, email, name, message, error }). */
const ADRAZE_API = process.env.ADRAZE_API || 'https://api.adraze.app';
async function adrazeApi(pathname, body, token, method) {
  try {
    const headers = { accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(ADRAZE_API + pathname, {
      method: method || 'POST', headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) return { ok: false, status: r.status, error: r.status === 401 ? 'no_session' : 'http_' + r.status, message: j.error || 'Något gick fel. Försök igen.' };
    return j;
  } catch { return { ok: false, error: 'unreachable', message: 'Kunde inte nå servern. Kontrollera din uppkoppling.' }; }
}
// Anpassa: temagalleriet (delade teman, topplista, Prova/Behåll/Ångra) – anropen går via adrazeApi, se anpassa-galleri.js
require('./anpassa-galleri').init({ anpassa, adrazeApi, barnNagonstans, skicka: (...a) => broadcast(...a) });
// Betrodd webbläsare (som kakan adr_e på sajten): efter en lyckad kod slipper man koden nästa gång
const ENHET_FILE = path.join(app.getPath('userData'), 'adraze-enhet.dat');
function lasEnhet() {
  try {
    const blob = fs.readFileSync(ENHET_FILE);
    return (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.decryptString(blob) : blob.toString('utf8');
  } catch { return ''; }
}
function sparaEnhet(t) {
  if (!t) return;
  try { fs.writeFileSync(ENHET_FILE, (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.encryptString(t) : Buffer.from(t, 'utf8'), { mode: 0o600 }); } catch {}
}
function inloggadSvar(j) {
  if (!j.ok) return j;
  if (j.steg === 'kod') return { ok: true, needCode: true, email: j.email };
  if (j.enhet) sparaEnhet(j.enhet);
  return { ok: true, token: j.token, email: (j.me && j.me.email) || '', name: (j.me && j.me.namn) || '', pro: !!(j.me && j.me.pro) };
}
ipcMain.handle('auth:login', async (_e, d) => inloggadSvar(await adrazeApi('/auth/login', { email: d && d.email, password: d && d.password, app: true, enhet: lasEnhet() || undefined })));
// Säkerkoll-kontonummer (16 siffror) + valfritt användarnamn. Svaret har samma form som övriga inloggningar ({ok, me, token, enhet});
// me.email är null för de här kontona. Ett nummer som är kopplat till ett mejlkonto ger 409 linked_to_email.
ipcMain.handle('auth:konto', async (_e, d) => {
  const konto = String((d && d.konto) || '').replace(/\D/g, '');
  const anvandarnamn = String((d && d.anvandarnamn) || '').trim().slice(0, 32);
  if (konto.length !== 16) return { ok: false, message: T('Kontonumret har 16 siffror.') };
  const j = await adrazeApi('/auth/sakerkoll', { konto, anvandarnamn: anvandarnamn || undefined, app: true });
  if (!j.ok) {
    if (j.status === 409 && j.message === 'linked_to_email') return { ok: false, kopplatTillMejl: true };
    if (j.status === 429) return { ok: false, message: T('För många försök. Vänta en stund och försök igen.') };
    return j;
  }
  const svar = inloggadSvar(j);
  const sk = j.me && j.me.sakerkoll;
  if (svar.ok && !svar.name && sk && sk.anvandarnamn) svar.name = String(sk.anvandarnamn);
  if (svar.ok && sk && sk.last4) svar.konto4 = String(sk.last4).replace(/\D/g, '').slice(-4);
  return svar;
});
// Google: inloggningen öppnas i en vanlig Säkerkoll-flik mot adraze.app/app-google. Flikarna ser ut som
// riktiga Chrome för Google (content-preload) – ett separat Electron-fönster stoppas av Google
// ("webbläsaren kanske inte är säker"). Sidan lägger nyckeln i #klar=…, fliken fångas här och stängs.
const ADRAZE_SITE = process.env.ADRAZE_SITE || 'https://adraze.app';
let googleVantar = null;   // { resolve, timer, nonce, wcId } – ett flöde i taget
const googleSida = (x) => { try { return !!x && x.origin === new URL(ADRAZE_SITE).origin && x.pathname === '/app-google'; } catch { return false; } };
function googleAvbryt(v) {
  if (!v || googleVantar !== v) return;
  googleVantar = null; clearTimeout(v.timer);
  try { v.resolve({ ok: false, error: 'cancelled' }); } catch {}
}
// Flödet binds till fliken som laddar /app-google#n=<engångsnonce> (bara huvudprocessen och den fliken
// känner noncen). Går den fliken vidare till ett annat dokument, eller stängs, avbryts flödet.
function googleNavigerade(wcId, url) {
  const v = googleVantar; if (!v) return;
  let x = null; try { x = new URL(url); } catch {}
  if (v.wcId == null) { if (googleSida(x) && x.hash === '#n=' + v.nonce) v.wcId = wcId; return; }
  if (wcId === v.wcId && !googleSida(x)) googleAvbryt(v);
}
function googleKlar(ctx, tabId, wcId, url) {
  const v = googleVantar;
  if (!v || !url || v.wcId == null || wcId !== v.wcId) return;   // bara flödets egen flik
  try {
    const x = new URL(url);
    if (!googleSida(x) || !x.hash.startsWith('#klar=')) return;
    const d = JSON.parse(decodeURIComponent(x.hash.slice(6)));
    if (!d || typeof d.token !== 'string' || typeof d.n !== 'string') return;
    const a = Buffer.from(d.n), b = Buffer.from(v.nonce);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return;   // fel/saknad nonce → ignoreras
    if (d.enhet) sparaEnhet(d.enhet);
    googleVantar = null; clearTimeout(v.timer);
    sendTo(ctx, 'close-tab-id', tabId);
    v.resolve({ ok: true, token: d.token, email: d.email || '', name: d.namn || '', pro: false });
  } catch {}
}
ipcMain.handle('auth:google', (e) => new Promise((resolve) => {
  const ctx = ctxFor(e);
  googleAvbryt(googleVantar);
  const v = { resolve, timer: null, nonce: crypto.randomBytes(16).toString('hex'), wcId: null };
  v.timer = setTimeout(() => googleAvbryt(v), 10 * 60_000);
  googleVantar = v;
  sendTo(ctx, 'open-new-tab', ADRAZE_SITE + '/app-google#n=' + v.nonce);
}));
// Skalet loggade in på annat sätt (mejl/kod/barn) → ett väntande Google-flöde gäller inte längre
ipcMain.on('auth:google-avbryt', () => googleAvbryt(googleVantar));
ipcMain.handle('auth:signup', async (_e, d) => inloggadSvar(await adrazeApi('/auth/signup', { email: d && d.email, password: d && d.password, namn: d && d.name, app: true })));
ipcMain.handle('auth:verify-code', async (_e, d) => inloggadSvar(await adrazeApi('/auth/verify', { email: d && d.email, code: d && d.code, app: true })));
ipcMain.handle('auth:reset-request', async (_e, d) => adrazeApi('/auth/forgot', { email: d && d.email }));
ipcMain.handle('auth:reset-confirm', async (_e, d) => inloggadSvar(await adrazeApi('/auth/reset', { email: d && d.email, code: d && d.code, password: d && d.password, app: true })));
ipcMain.handle('auth:session', async (_e, d) => {
  const j = await adrazeApi('/me', null, d && d.token, 'GET');
  return j.ok ? { ok: true, email: j.me.email, name: j.me.namn || '', avatar: j.me.avatar || null, pro: !!j.me.pro } : j;
});
// Profilbilden hör till Säkerkoll-kontot (samma som på adraze.app) och visas även i chatten.
ipcMain.handle('auth:avatar', (_e, d) => adrazeApi('/me/avatar', { bild: (d && typeof d.image === 'string') ? d.image : null }, d && d.token));
ipcMain.handle('auth:logout', async (_e, d) => { await adrazeApi('/barn/logout', {}, d && d.token); return adrazeApi('/auth/logout', {}, d && d.token); });
ipcMain.handle('auth:delete', (_e, d) => {
  const konto = String((d && d.konto) || '').replace(/\D/g, '');   // kontonummerkonton bekräftar med numret i stället för lösenord
  return adrazeApi('/me/delete', konto ? { konto } : { password: (d && d.password) || '' }, d && d.token);
});
/* Session speglas krypterat i OS-nyckelringen (safeStorage) så inloggningen överlever
 * även om skalets localStorage skulle tömmas. Bara token+profil, aldrig lösenord. */
// engångsflytt av filer från Vaka-tiden (vaka-*.dat/.key → adraze-*)
for (const n of ['session.dat', 'wallet.dat', 'wallet.key']) {
  try { const ud = app.getPath('userData'), o = path.join(ud, 'vaka-' + n), u = path.join(ud, 'adraze-' + n); if (fs.existsSync(o) && !fs.existsSync(u)) fs.renameSync(o, u); } catch {}
}
const SESSION_FILE = path.join(app.getPath('userData'), 'adraze-session.dat');
function skrivSessionFil(acc) {
  if (!acc || !acc.token) return false;
  const str = JSON.stringify(acc);
  const out = (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.encryptString(str) : Buffer.from(str, 'utf8');
  fs.writeFileSync(SESSION_FILE, out, { mode: 0o600 });
  return true;
}
ipcMain.handle('auth:remember', (_e, acc) => {
  try { return { ok: skrivSessionFil(acc) }; } catch { return { ok: false }; }
});
/* Eget konto per fönster: vilket konto Säkerkoll startar med nästa gång (sessionsfilen ovan). Förr vann det konto som
 * loggade in SENAST i något fönster – ett barnkonto som testades i ett andra fönster gjorde att huvudkontots fönster
 * kom tillbaka som barnet efter omstart. Nu: det senast använda fönstrets konto, men är ett vuxenkonto öppet i
 * något fönster vinner det (vuxenkontot är ju redan öppet på datorn – barnets dator med bara barnet inloggat
 * startar som barnet precis som förut). Inga inloggade fönster: filen lämnas (utloggningen tar själv bort den). */
function skrivStartkonto() {
  if (!KONTO_PER_FONSTER) return;
  try {
    const prof = lasProfiler();
    const oppna = [...wins.values()]
      .filter((c) => c && !c.incognito && c.acctKey && c.win && !c.win.isDestroyed())
      .map((c) => ({ c, p: prof.find((x) => x.key === c.acctKey) }))
      .filter((x) => x.p)
      .sort((a, b) => (b.c.fokusTid || 0) - (a.c.fokusTid || 0));
    if (!oppna.length) return;
    const val = oppna.find((x) => !x.p.account.isChild) || oppna[0];
    skrivSessionFil(val.p.account);
  } catch {}
}
ipcMain.handle('auth:recall', () => {
  try {
    if (!fs.existsSync(SESSION_FILE)) return { ok: false };
    const blob = fs.readFileSync(SESSION_FILE);
    let str; try { str = (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.decryptString(blob) : blob.toString('utf8'); }
    catch { str = blob.toString('utf8'); }
    const acc = JSON.parse(str);
    return (acc && acc.token) ? { ok: true, account: acc } : { ok: false };
  } catch { return { ok: false }; }
});
ipcMain.handle('auth:forget', () => { try { if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE); } catch {} return { ok: true }; });
/* ── Barnlås ──
 * Föräldern låser webbläsaren till ett barnkonto och väljer ett lösenord. Så länge låset sitter finns bara barnkontot:
 * ingen utloggning, inga andra profiler (de ligger kvar på disk men lämnas aldrig ut), och varje fönster får barnets
 * egen webbsession. Lösenordet sparas bara här, som scrypt-hash i en fil som krypteras med OS-nyckelringen.
 * Fem fel lösenord ger fem minuters paus. Glömt lösenord: en kod mejlas till föräldern (låsets märkning hos servern). */
const BARNLAS_FILE = path.join(app.getPath('userData'), 'adraze-barnlas.dat');
const LAS_MAX_FEL = 5, LAS_PAUS_MS = 5 * 60_000, LAS_MIN_TECKEN = 6;
let _barnLas;   // undefined = inte läst än, null = inget lås
function barnLas() {
  if (_barnLas !== undefined) return _barnLas;
  if (!app.isReady()) return null;   // nyckelringen finns först när appen är redo: läs inte (och kom inte ihåg) något innan dess
  _barnLas = null;
  try {
    if (fs.existsSync(BARNLAS_FILE)) {
      const blob = fs.readFileSync(BARNLAS_FILE);
      let str; try { str = (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.decryptString(blob) : blob.toString('utf8'); } catch { str = blob.toString('utf8'); }
      const l = JSON.parse(str);
      if (l && l.key && l.konto && l.konto.token && l.salt && l.hash) _barnLas = l;
    }
  } catch { _barnLas = null; }
  return _barnLas;
}
function sparaBarnLas(l) {
  _barnLas = l || null;
  try {
    if (!l) { if (fs.existsSync(BARNLAS_FILE)) fs.unlinkSync(BARNLAS_FILE); return true; }
    const str = JSON.stringify(l);
    fs.writeFileSync(BARNLAS_FILE, (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.encryptString(str) : Buffer.from(str, 'utf8'), { mode: 0o600 });
    return true;
  } catch { return false; }
}
const lasHash = (losen, salt) => new Promise((ok, fel) => require('crypto').scrypt(String(losen), Buffer.from(salt, 'hex'), 64, { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (e, dk) => (e ? fel(e) : ok(dk.toString('hex')))));
const lasLika = (a, b) => { try { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && require('crypto').timingSafeEqual(x, y); } catch { return false; } };
const barnLasNyckel = () => { const l = barnLas(); return l ? l.key : null; };
const barnLasUt = () => { const l = barnLas(); return l ? { last: true, namn: l.konto.name || '', barnId: l.konto.childId || '', key: l.key, konto: l.konto, sparrTill: l.sparrTill || 0 } : { last: false }; };
ipcMain.on('barnlas:status', (e) => { e.returnValue = barnLasUt(); });
// Låset sätts av skalet direkt efter att servern loggat in barnet (family:las). Går inte att sätta över ett befintligt lås.
const lasSagTill = (e) => { try { wins.forEach((ctx) => { if (ctx && ctx.win && !ctx.win.isDestroyed() && ctx.win.webContents !== e.sender) sendTo(ctx, 'barnlas:andrad'); }); } catch {} };   // de andra fönstren följer med
ipcMain.handle('barnlas:satt', async (e, d) => {
  if (barnLas()) return { ok: false, message: 'Webbläsaren är redan låst.' };
  const k = d && d.konto, losen = d && d.losenord;
  if (!k || typeof k.token !== 'string' || !k.childId || typeof d.key !== 'string') return { ok: false, message: 'Något gick fel. Försök igen.' };
  if (typeof losen !== 'string' || losen.length < LAS_MIN_TECKEN || losen.length > 200) return { ok: false, message: 'Lösenordet ska vara minst 6 tecken.' };
  const salt = require('crypto').randomBytes(16).toString('hex');
  const l = { key: d.key, konto: { token: k.token, email: '', pro: false, name: String(k.name || ''), isChild: true, childId: String(k.childId) }, las: typeof d.las === 'string' ? d.las : '', salt, hash: await lasHash(losen, salt), fel: 0, sparrTill: 0, sedan: Date.now() };
  if (!sparaBarnLas(l)) return { ok: false, message: 'Låset kunde inte sparas på den här datorn.' };
  senasteKonto = l.key;
  lasSagTill(e);
  return { ok: true };
});
let _lasKo = Promise.resolve();   // ett försök i taget, så att fem samtidiga gissningar inte räknas som ett
ipcMain.handle('barnlas:las-upp', (e, losen) => { const r = _lasKo.then(async () => {
  const l = barnLas();
  if (!l) return { ok: true };
  if (l.sparrTill && l.sparrTill > Date.now()) return { ok: false, sparrTill: l.sparrTill, message: 'För många fel försök. Vänta en stund.' };
  const ratt = typeof losen === 'string' && losen.length <= 200 && lasLika(await lasHash(losen, l.salt), l.hash);
  if (!ratt) {
    l.fel = (l.fel || 0) + 1;
    if (l.fel >= LAS_MAX_FEL) { l.fel = 0; l.sparrTill = Date.now() + LAS_PAUS_MS; }
    sparaBarnLas(l);
    return { ok: false, sparrTill: l.sparrTill > Date.now() ? l.sparrTill : 0, kvar: LAS_MAX_FEL - l.fel, message: 'Fel lösenord.' };
  }
  const las = l.las, barnToken = l.konto.token, key = l.key;
  sparaBarnLas(null);
  if (las) { try { adrazeApi('/barn/las-bort', { las }); } catch {} }
  lasSagTill(e);
  return { ok: true, key, barnToken };
}); _lasKo = r.catch(() => {}); return r; });
ipcMain.handle('barnlas:kod', async () => {
  const l = barnLas(); if (!l) return { ok: false, message: 'Webbläsaren är inte låst.' };
  if (!l.las) return { ok: false, message: 'Låset saknar koppling till kontot. Logga in som förälder på en annan enhet och logga ut barnet.' };
  return adrazeApi('/barn/las-kod', { las: l.las });
});
ipcMain.handle('barnlas:nytt', async (_e, d) => {
  const l = barnLas(); if (!l) return { ok: false, message: 'Webbläsaren är inte låst.' };
  const losen = d && d.losenord;
  if (typeof losen !== 'string' || losen.length < LAS_MIN_TECKEN || losen.length > 200) return { ok: false, message: 'Lösenordet ska vara minst 6 tecken.' };
  const j = await adrazeApi('/barn/las-verifiera', { las: l.las, kod: String((d && d.kod) || '') });
  if (!j.ok || !j.godkand) return { ok: false, message: j.message || 'Fel kod.' };
  const salt = require('crypto').randomBytes(16).toString('hex');
  l.salt = salt; l.hash = await lasHash(losen, salt); l.fel = 0; l.sparrTill = 0;
  return sparaBarnLas(l) ? { ok: true } : { ok: false, message: 'Lösenordet kunde inte sparas på den här datorn.' };
});
// Barnets token byts (barnet loggades ut och loggar in igen med sin barnkod): låset följer med
ipcMain.handle('barnlas:ny-token', (_e, d) => {
  const l = barnLas(); if (!l || !d || typeof d.token !== 'string' || d.childId !== l.konto.childId) return { ok: false };
  l.konto.token = d.token; return { ok: sparaBarnLas(l) };
});
/* Profiler (som Netflix): konton som loggat in på enheten sparas krypterat med sin token, så att
 * "Logga ut" visar profilväljaren och man kan fortsätta som någon av dem utan att logga in igen.
 * Skalet får bara se namn/bild – token lämnas ut först när en profil väljs. */
const PROFILER_FILE = path.join(app.getPath('userData'), 'adraze-profiler.dat');
function lasProfiler() {
  try {
    if (!fs.existsSync(PROFILER_FILE)) return [];
    const blob = fs.readFileSync(PROFILER_FILE);
    let str; try { str = (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.decryptString(blob) : blob.toString('utf8'); }
    catch { str = blob.toString('utf8'); }
    const l = JSON.parse(str);
    return Array.isArray(l) ? l.filter((p) => p && p.key && p.account && p.account.token) : [];
  } catch { return []; }
}
function sparaProfiler(l) {
  try {
    const str = JSON.stringify(l.slice(0, 12));
    fs.writeFileSync(PROFILER_FILE, (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.encryptString(str) : Buffer.from(str, 'utf8'), { mode: 0o600 });
  } catch {}
}
const profilUt = (p) => ({ key: p.key, name: p.account.name || '', email: p.account.email || '', isChild: !!p.account.isChild, pro: !!p.account.pro, avatar: p.avatar || null });
// Barnlås: de andra profilerna ligger kvar men varken visas eller lämnas ut
const profilSynlig = (p) => { const k = barnLasNyckel(); return !k || p.key === k; };
ipcMain.handle('profiler:lista', () => lasProfiler().filter(profilSynlig).sort((a, b) => (b.senast || 0) - (a.senast || 0)).map(profilUt));
ipcMain.handle('profiler:spara', (_e, d) => {
  const acc = d && d.account, key = d && d.key;
  if (!acc || typeof acc.token !== 'string' || typeof key !== 'string') return { ok: false };
  const l = lasProfiler();
  const gammal = l.find((p) => p.key === key);
  const avatar = (d.avatar === undefined) ? (gammal && gammal.avatar) || null : (typeof d.avatar === 'string' && d.avatar.length < 400000 ? d.avatar : null);
  const ny = { key, account: { token: acc.token, email: acc.email || '', pro: !!acc.pro, name: acc.name || '', isChild: !!acc.isChild, childId: acc.childId || undefined,
    skId: typeof acc.skId === 'string' ? acc.skId.slice(0, 40) : undefined, konto4: typeof acc.konto4 === 'string' ? acc.konto4.replace(/\D/g, '').slice(-4) : undefined }, avatar, senast: Date.now() };
  sparaProfiler([ny].concat(l.filter((p) => p.key !== key)));
  return { ok: true };
});
ipcMain.handle('profiler:hamta', (_e, key) => { const p = lasProfiler().filter(profilSynlig).find((x) => x.key === key); return p ? { ok: true, account: p.account } : { ok: false }; });
// Ta bort från enheten = riktig utloggning: token ogiltigförklaras på servern och kontots sparade kakor raderas
ipcMain.handle('profiler:ta-bort', async (_e, key) => {
  if (barnLasNyckel()) return { ok: false };   // barnlås: inga profiler tas bort
  const l = lasProfiler(), p = l.find((x) => x.key === key);
  sparaProfiler(l.filter((x) => x.key !== key));
  if (p && p.account && p.account.token) {
    try { await adrazeApi('/barn/logout', {}, p.account.token); } catch {}
    try { await adrazeApi('/auth/logout', {}, p.account.token); } catch {}
  }
  // Kontot som är aktivt nu har sina kakor i webbsessionen – dem rör vi inte; bara ett utloggat kontos sparade kakor
  try { if (key !== currentAcctKey) { const f = cookieFileFor(key); if (fs.existsSync(f)) fs.unlinkSync(f); } } catch {}
  if (KONTO_PER_FONSTER && ![...wins.values()].some((c) => c && c.acctKey === key)) {
    try { await session.fromPartition(kontoPartition(key)).clearStorageData(); } catch {}
    try { const reg = lasKontoReg(); delete reg[keyHash(key)]; sparaKontoReg(reg); } catch {}
    try { const f = cookieFileFor(key); if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
  }
  return { ok: true };
});
/* Säkerkoll Familj (api.adraze.app): föräldern skapar barnkonton; barnet loggar in med sin barnkod
 * och en kod som mejlas till föräldern vid varje inloggning. Svaren översätts till skalets form. */
const barnUt = (c) => ({ id: c.id, name: c.namn, age: c.alder, code: c.kod, blocklist: c.blocklista || [], allows: c.tillat || [], last_seen: c.senast || 0, sessions: c.inloggningar || 0, requests: Array.isArray(c.fragor) ? c.fragor : [], sound: c.sparrljud || null });
ipcMain.handle('family:child', async (_e, d) => {
  const j = await adrazeApi('/familj/barn', { namn: d && d.name, alder: d && d.age }, d && d.token);
  return j.ok ? { ok: true, child: { id: j.barn.id, name: j.barn.namn, age: j.barn.alder }, code: j.kod } : j;
});
ipcMain.handle('family:join', async (_e, d) => {
  const j = await adrazeApi('/barn/start', { kod: d && d.code, enhet: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux' });
  return j.ok ? { ok: true, needApproval: true, name: j.namn } : j;
});
ipcMain.handle('family:approve', async (_e, d) => {
  const j = await adrazeApi('/barn/verifiera', { kod: d && d.code, godkannande: d && d.approval });
  return j.ok ? { ok: true, token: j.token, child: { id: j.barn.id, name: j.barn.namn, age: j.barn.alder } } : j;
});
ipcMain.handle('family:las', async (_e, d) => {
  const j = await adrazeApi('/familj/las', { barn_id: d && d.child_id }, d && d.token);
  return j.ok ? { ok: true, token: j.token, las: j.las, child: { id: j.barn.id, name: j.barn.namn, age: j.barn.alder } } : j;
});
ipcMain.handle('family:children', async (_e, d) => {
  const j = await adrazeApi('/familj/lista', {}, d && d.token);
  return j.ok ? { ok: true, children: j.barn.map(barnUt) } : j;
});
ipcMain.handle('family:remove', (_e, d) => adrazeApi('/familj/ta-bort', { barn_id: d && d.child_id }, d && d.token));
ipcMain.handle('family:blocklist', (_e, d) => adrazeApi('/familj/blocklista', { barn_id: d && d.child_id, blocklista: d && d.blocklist }, d && d.token));
// Barnets dator: märkning som överlever utloggning, och anmälan när ett annat vuxenkonto loggar in där (föräldern får mejl)
ipcMain.handle('family:enhet', (_e, d) => adrazeApi('/barn/enhet', {}, d && d.token));
ipcMain.handle('family:annat-konto', (_e, d) => adrazeApi('/barn/annat-konto', { enhet: d && d.enhet }, d && d.token));
ipcMain.handle('family:me', async (_e, d) => {
  const j = await adrazeApi('/barn/jag', {}, d && d.token);
  return j.ok ? { ok: true, isChild: true, name: j.namn, age: j.alder, blocklist: j.blocklista, allows: j.tillat, sound: j.sparrljud || null, fragor: Array.isArray(j.fragor) ? j.fragor : [] } : j;
});
ipcMain.handle('family:sound', (_e, d) => adrazeApi('/familj/sparrljud', { barn_id: d && d.child_id, ljud: d && d.sound, volym: d && d.volume }, d && d.token));
ipcMain.handle('family:allow', (_e, d) => adrazeApi('/familj/tillat', { barn_id: d && d.child_id, host: d && d.host, minuter: d && d.minutes }, d && d.token));
// Notis till föräldern när ett barn frågar om lov (systemnotis från huvudprocessen; klick öppnar Familj i fönstret)
ipcMain.on('family:notis', (e, d) => {
  try {
    const { Notification } = require('electron');
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: String((d && d.title) || '').slice(0, 120), body: String((d && d.body) || '').slice(0, 300) });
    n.on('click', () => { try { const w = BrowserWindow.fromWebContents(e.sender); if (w) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); } e.sender.send('family:oppna'); } catch {} });
    n.show();
  } catch {}
});
ipcMain.handle('family:ask', (_e, d) => adrazeApi('/barn/fraga', { host: d && d.host, text: d && d.text }, d && d.token));
ipcMain.handle('family:answer', (_e, d) => adrazeApi('/familj/svara', { fraga_id: d && d.id, svar: d && d.answer, minuter: d && d.minutes }, d && d.token));
ipcMain.handle('family:history-add', (_e, d) => adrazeApi('/barn/historik', { url: d && d.url, titel: d && d.title }, d && d.token));
ipcMain.handle('family:history', async (_e, d) => {
  const j = await adrazeApi('/familj/historik', { barn_id: d && d.child_id }, d && d.token);
  return j.ok ? { ok: true, history: j.historik.map((h) => ({ url: h.url, title: h.titel || '', ts: h.ts })) } : j;
});
ipcMain.handle('family:logout-child', async (_e, d) => {
  const j = await adrazeApi('/familj/logga-ut', { barn_id: d && d.child_id }, d && d.token);
  return j.ok ? { ok: true, ended: j.avslutade } : j;
});
ipcMain.handle('family:rotate-code', async (_e, d) => {
  const j = await adrazeApi('/familj/byt-kod', { barn_id: d && d.child_id }, d && d.token);
  return j.ok ? { ok: true, code: j.kod, ended: j.avslutade } : j;
});
ipcMain.handle('family:sessions', async (_e, d) => {
  const j = await adrazeApi('/familj/inloggningar', { barn_id: d && d.child_id }, d && d.token);
  return j.ok ? { ok: true, name: j.namn, sessions: j.inloggningar.map((x) => ({ sid: x.sid, ip: x.ip, created_at: x.skapad, last_seen: x.senast, geo: null })) } : j;
});
ipcMain.handle('family:logout-session', async (_e, d) => {
  const j = await adrazeApi('/familj/logga-ut-inloggning', { barn_id: d && d.child_id, sid: d && d.sid }, d && d.token);
  return j.ok ? { ok: true, ended: j.avslutade } : j;
});
/* ── Chatt (E2E, samma som Säkerkoll-communityn) mot Säkerkoll-kontot ──
 * Sidan (ui/chatt.html) ligger i en egen WebContentsView med egen partition, så den aldrig delar
 * lagring med skalet (där kontots token ligger) eller med webbsidor. Den pratar bara med
 * huvudprocessen: chatt:api lägger på kontots token och anropar ADRAZE_API + '/chatt' + sökväg.
 * Privata nyckeln skapas och används bara i sidan (WebCrypto) och sparas i partitionens IndexedDB. */
const CHATT_PARTITION = 'persist:adraze-chatt';
let chattSessionReady = false;
function chattSession() {
  const s = session.fromPartition(CHATT_PARTITION);
  if (!chattSessionReady) {
    chattSessionReady = true;
    const ok = new Set(['notifications', 'clipboard-sanitized-write']);
    // Mikrofonen till röstsamtal: bara ljud, bara chattpanelen själv (chatt.html), aldrig kamera här
    const arChatt = (wc) => { try { return !!wc && /\/ui\/chatt\.html$/.test(new URL(wc.getURL()).pathname); } catch { return false; } };
    const barnPanel = (wc) => { const c = wc && wc.__ctx; return !!(c && c.chattChild); };
    const mik = (wc, d) => arChatt(wc) && Array.isArray(d && d.mediaTypes) && d.mediaTypes.length > 0 && d.mediaTypes.every((t) => t === 'audio');
    // display-capture: frågan före setDisplayMediaRequestHandler nedan (som bestämmer VAD som delas: bara vald flik)
    try { s.setPermissionRequestHandler((wc, perm, cb, d) => cb(ok.has(perm) || (perm === 'media' && mik(wc, d)) || (perm === 'display-capture' && arChatt(wc) && !barnPanel(wc)))); } catch {}
    try { s.setPermissionCheckHandler((wc, perm, _o, d) => ok.has(perm) || (perm === 'media' && arChatt(wc) && (!d || !d.mediaType || d.mediaType === 'audio'))); } catch {}
    // Skärmdelning: ALDRIG hela skärmen och aldrig systemets väljare. Bara fliken som användaren just valde i chattens
    // flikväljare (chatt:valj-flik, gäller 15 s och en gång), i samma fönster. Barnkonton får inte dela.
    try {
      s.setDisplayMediaRequestHandler((req, cb) => {
        try {
          const ctx = [...wins.values()].find((c) => c.chattView && !c.chattView.webContents.isDestroyed() && req.frame && c.chattView.webContents.mainFrame === req.frame.top);
          const val = ctx && ctx.chattDelaFlik; if (ctx) ctx.chattDelaFlik = null;
          if (!ctx || ctx.chattChild || !val || Date.now() - val.t > 15000) return cb({});
          const v = ctx.views.get(val.id);
          if (!v || v.webContents.isDestroyed()) return cb({});
          cb({ video: v.webContents.mainFrame });
        } catch { try { cb({}); } catch {} }
      }, { useSystemPicker: false });
    } catch {}
    try { trackDownloads(s); } catch {}   // "Ladda ner bild" hamnar i webbläsarens nedladdningar
  }
  return s;
}
function chattDestroy(ctx) {
  if (!ctx || !ctx.chattView) return;
  const v = ctx.chattView; ctx.chattView = null;
  try { ctx.win.contentView.removeChildView(v); } catch {}
  try { v.webContents.close(); } catch {}
}
function chattCreate(ctx) {
  const v = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'chatt-preload.js'), contextIsolation: true, sandbox: true, partition: CHATT_PARTITION, spellcheck: true,
    backgroundThrottling: false,   // samtal och ringsignaler ska fungera även när panelen är dold
  } });
  chattSession();
  ctx.chattView = v;
  ctx.win.contentView.addChildView(v);
  const wc = v.webContents;
  wc.__ctx = ctx;
  // Panelen får ALDRIG navigera bort från chatt.html: länkar (efter säkerhetsrutan) öppnas som ny flik.
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) sendTo(ctx, 'open-new-tab', url); return { action: 'deny' }; });
  wc.on('will-navigate', (ev, url) => { ev.preventDefault(); if (/^https?:\/\//i.test(url)) sendTo(ctx, 'open-new-tab', url); });
  wc.on('render-process-gone', () => { if (ctx.chattView === v) { chattDestroy(ctx); if (ctx.chattOpen) { chattCreate(ctx); applyBounds(ctx); raiseKrypto(ctx); } } });
  wc.loadFile(path.join(__dirname, 'ui', 'chatt.html')).catch(() => {});
}
// Skalet säger till vid öppna/stäng och vid in-/utloggning och kontobyte.
// Nytt konto (eller utloggad/barnkonto) = vyn rivs, så inget från förra kontot finns kvar i minnet.
ipcMain.on('chatt:toggle', (e, open, o) => {
  const ctx = ctxFor(e); if (!ctx) return;
  o = o || {};
  const token = typeof o.token === 'string' && o.token ? o.token : null;
  const child = !!o.child;
  const lang = String(o.lang || 'sv').replace(/[^a-zA-Z-]/g, '') || 'sv';
  const theme = o.theme === 'dark' ? 'dark' : 'light';
  if (token !== ctx.chattToken || child !== ctx.chattChild || (ctx.chattBoot && ctx.chattBoot.lang !== lang)) {
    chattDestroy(ctx);
    ctx.chattToken = token; ctx.chattChild = child; ctx.chattFull = false;
  }
  ctx.chattBoot = { lang, theme, child, accent: chattAccent(o.accent) };
  ctx.chattOpen = !!open && !!token;   // barnkonton: familjechatt (servern släpper bara igenom familjen)
  // bakgrund: panelen laddas dold direkt vid inloggning (ringsignaler, online-status, olästa) – i ett fönster åt gången
  const bakgrund = !!o.bakgrund && !!token && !ctx.incognito && ![...wins.values()].some((c) => c !== ctx && c.chattView && c.chattToken === token);
  if ((ctx.chattOpen || bakgrund) && !ctx.chattView) chattCreate(ctx);
  if (ctx.chattOpen) ctx.chattMini = null;
  applyBounds(ctx);
  if (ctx.chattOpen) { raiseKrypto(ctx); try { ctx.chattView.webContents.focus(); } catch {} }
  if (ctx.chattView) { try { ctx.chattView.webContents.send('chatt-visible', ctx.chattOpen); ctx.chattView.webContents.send('chatt-theme', theme); } catch {} }
});
function chattAccent(a) {
  const ok = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim());
  if (!a || typeof a !== 'object' || !ok(a.l) || !ok(a.d)) return null;
  const ut = {}; for (const k of ['l', 'd', 'onL', 'onD', 'inkL', 'inkD']) if (ok(a[k])) ut[k] = a[k].trim();
  return ut;
}
ipcMain.on('chatt:theme', (e, theme, accent) => {
  senasteTema = theme === 'dark' ? 'dark' : 'light';
  blocksida.skickaTillSidor('blockinst:tema', senasteTema);
  const ctx = ctxFor(e); if (!ctx) return;
  if (ctx.chattBoot) { ctx.chattBoot.theme = theme === 'dark' ? 'dark' : 'light'; if (accent !== undefined) ctx.chattBoot.accent = chattAccent(accent); }
  if (ctx.chattView) { try { ctx.chattView.webContents.send('chatt-theme', theme === 'dark' ? 'dark' : 'light'); if (accent !== undefined) ctx.chattView.webContents.send('chatt-accent', chattAccent(accent)); } catch {} }
});
// Från chattsidan
function chattCtx(e) {
  const ctx = e.sender.__ctx;
  return (ctx && ctx.chattView && ctx.chattView.webContents === e.sender) ? ctx : null;
}
ipcMain.on('chatt:boot', (e) => { const ctx = chattCtx(e); e.returnValue = ctx && ctx.chattBoot ? { ...ctx.chattBoot, open: !!ctx.chattOpen } : { lang: 'sv', theme: 'light' }; });
// Samtal medan chatten är stängd: panelen visas som en liten ruta uppe till höger över webbsidan
// ('ring' = inkommande samtal med Svara/Avböj, 'samtal' = pågående samtal). null = tillbaka till dold.
ipcMain.on('chatt:mini', (e, lage, h) => {
  const ctx = chattCtx(e); if (!ctx) return;
  ctx.chattMini = lage === 'ring' || lage === 'samtal' ? { lage, h: Math.max(56, Math.min(140, parseInt(h, 10) || 72)) } : null;
  applyBounds(ctx);
  if (ctx.chattMini) raiseKrypto(ctx);
});
ipcMain.on('chatt:oppna', (e) => { const ctx = chattCtx(e); if (ctx) { sendTo(ctx, 'chatt-oppna'); try { ctx.win.show(); ctx.win.focus(); } catch {} } });
// Flikväljaren för skärmdelning: flikarna i chattens eget fönster (inte kastade/sovande)
ipcMain.handle('chatt:flikar', (e) => {
  const ctx = chattCtx(e); if (!ctx || ctx.chattChild) return [];
  const ut = [];
  for (const [id, v] of ctx.views) {
    try {
      const wc = v.webContents; if (!wc || wc.isDestroyed()) continue;
      const url = wc.getURL(); if (!/^https?:/i.test(url)) continue;
      ut.push({ id, titel: String(wc.getTitle() || '').slice(0, 120), url: url.slice(0, 500), aktiv: id === ctx.visibleTab, ikon: null });
    } catch {}
  }
  return ut.sort((a, b) => (b.aktiv ? 1 : 0) - (a.aktiv ? 1 : 0));
});
ipcMain.handle('chatt:valj-flik', (e, id) => {
  const ctx = chattCtx(e); if (!ctx || ctx.chattChild) return false;
  const v = ctx.views.get(id); if (!v || v.webContents.isDestroyed()) return false;
  ctx.chattDelaFlik = { id, t: Date.now() };
  return true;
});
ipcMain.on('chatt:expand', (e, full) => { const ctx = chattCtx(e); if (!ctx) return; ctx.chattFull = !!full; applyBounds(ctx); raiseKrypto(ctx); });
ipcMain.on('chatt:close', (e) => { const ctx = chattCtx(e); if (!ctx) return; ctx.chattOpen = false; ctx.chattFull = false; applyBounds(ctx); sendTo(ctx, 'chatt-closed'); try { e.sender.send('chatt-visible', false); } catch {} });
ipcMain.on('chatt:unread', (e, n) => { const ctx = chattCtx(e); if (ctx) sendTo(ctx, 'chatt-unread', Math.max(0, Math.min(9999, parseInt(n, 10) || 0))); });
const CHATT_PATH_RE = /^\/[a-z0-9][a-z0-9/_-]{0,80}$/;
ipcMain.handle('chatt:api', async (e, d) => {
  const ctx = chattCtx(e);
  if (!ctx) return { status: 403, json: { ok: false, error: 'Fel avsändare.' } };
  const token = ctx.chattToken;
  if (!token) return { status: 401, json: { ok: false, error: 'Logga in för att chatta.' } };
  d = d || {};
  const method = d.method === 'POST' ? 'POST' : 'GET';
  const p = String(d.path || '');
  if (!CHATT_PATH_RE.test(p) || p.includes('//')) return { status: 400, json: { ok: false, error: 'Ogiltig sökväg.' } };
  let qs = '';
  if (d.query && typeof d.query === 'object') {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(d.query)) if (v != null && /^[a-z_]{1,30}$/.test(k)) u.set(k, String(v).slice(0, 200));
    const t = u.toString(); if (t) qs = '?' + t;
  }
  let body;
  if (method === 'POST') { try { body = JSON.stringify(d.body && typeof d.body === 'object' ? d.body : {}); } catch { body = '{}'; } }
  if (body && body.length > 3_500_000) return { status: 413, json: { ok: false, error: 'För stort.' } };
  try {
    const headers = { accept: 'application/json', authorization: 'Bearer ' + token };
    if (body) headers['content-type'] = 'application/json';
    const r = await fetch(ADRAZE_API + '/chatt' + p + qs, { method, headers, body, signal: AbortSignal.timeout(body && body.length > 100000 ? 90000 : 30000) });
    if (ctx.chattToken !== token) return { status: 401, json: { ok: false, error: 'Kontot byttes.' } };   // svar till ett konto som inte längre är inloggat
    const json = await r.json().catch(() => ({}));
    return { status: r.status, json };
  } catch { return { status: 0, json: { ok: false, error: 'Kunde inte nå servern. Kontrollera din uppkoppling.' } }; }
});

/* ── Lösenord — PER KONTO, låsta när man är utloggad ── */
const PW_FILE = path.join(app.getPath('userData'), 'skoll-passwords.json');   // legacy (migreras in i kontot vid första inlogg)
const PW_DIR = path.join(app.getPath('userData'), 'passwords');
let currentAcctKey = null;                                                    // vilket Säkerkoll-konto som är inloggat (kaka-valv + lösenord)
function keyHash(k) { return crypto.createHash('sha1').update(String(k || '')).digest('hex'); }
let _pwNyckel;   // satt under ett lösenordsanrop i per fönster-läge (fönstrets konto)
const pwKey = () => (_pwNyckel !== undefined ? _pwNyckel : currentAcctKey) || 'lokal';
function kontoNyckelFor(e) { try { const ctx = (e && e.sender && e.sender.__ctx) || ctxFor(e); return ctx ? (ctx.acctKey === undefined ? senasteKonto : ctx.acctKey) : senasteKonto; } catch { return senasteKonto; } }
// Lösenordsanropen gäller valvet för fönstret de kommer från (synkrona hanterare → säkert att sätta tillfälligt)
const medKonto = (fn) => (e, ...a) => { if (!KONTO_PER_FONSTER) return fn(e, ...a); _pwNyckel = kontoNyckelFor(e); try { return fn(e, ...a); } finally { _pwNyckel = undefined; } };
function pwFileFor(key) { return path.join(PW_DIR, 'pw-' + keyHash(key) + '.json'); }
function loadPw() {
  // Inloggad: kontots valv. Utan konto: ett lokalt valv på den här datorn (som i Brave, inget konto krävs)
  let buf; try { buf = fs.readFileSync(pwFileFor(pwKey())); } catch { return []; }
  try { return JSON.parse(walletDecrypt(buf)); } catch {}                     // E2E-krypterat valv (nytt format)
  try { const l = JSON.parse(buf.toString('utf8')); savePwList(l); return l; } catch {}  // legacy klartext → migrera till krypterat direkt
  return [];
}
function savePwList(l) {
  // E2E-krypterat på enheten (AES-256-GCM med samma nyckelrings-nyckel som plånboken)
  try { fs.mkdirSync(PW_DIR, { recursive: true }); fs.writeFileSync(pwFileFor(pwKey()), walletEncrypt(JSON.stringify(l)), { mode: 0o600 }); } catch {}
}
ipcMain.handle('pw:list', medKonto(() => loadPw().filter((p) => !p.never)));
// Inloggningar för en sajt: exakt ursprung, plus samma adress med/utan "www." (samma schema och port).
// ALDRIG "samma domän" gissat ur de två sista leden: då delade alice.vercel.app och mallory.vercel.app
// (github.io, netlify.app, pages.dev, co.uk …) lösenord med varandra.
// Sajten bestäms av huvudprocessen (ramen som frågar), aldrig av vad sidan skickar
function ramOrigin(e) { try { const o = e.senderFrame && e.senderFrame.origin; return o && /^https?:\/\//.test(o) ? o : ''; } catch { return ''; } }
function wwwTvilling(origin) {
  try {
    const u = new URL(String(origin));
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || /^[\d.]+$|:/.test(u.hostname)) return '';
    u.hostname = u.hostname.startsWith('www.') ? u.hostname.slice(4) : 'www.' + u.hostname;
    return u.hostname.includes('.') ? u.origin : '';
  } catch { return ''; }
}
ipcMain.handle('pw:for-origin', medKonto((e) => {
  // Krypto skickade nyss simulerad inmatning hit → lämna inte ut lösenord (samma skydd som kortväljaren).
  if (e.sender.__falkSenast && Date.now() - e.sender.__falkSenast < 15000) return [];
  const origin = ramOrigin(e);
  if (!origin) return [];
  const tvilling = wwwTvilling(origin);
  const l = loadPw().filter((p) => !p.never && p.password);
  const exact = l.filter((p) => p.origin === origin);
  const www = tvilling ? l.filter((p) => p.origin === tvilling) : [];
  return [...exact, ...www].map((p) => ({ id: p.id, username: p.username, password: p.password, origin: p.origin }));
}));
ipcMain.handle('pw:never', medKonto((_e, origin) => {
  const l = loadPw();
  if (!l.find((p) => p.origin === origin && p.never)) l.push({ id: 'n' + Date.now(), origin: String(origin || ''), username: '', password: '', never: true });
  savePwList(l); return { ok: true };
}));
ipcMain.on('pw:open-manager', (e) => { try { const ctx = e.sender.__ctx || ctxFor(e); if (ctx) sendTo(ctx, 'open-passwords'); } catch {} });
ipcMain.on('i18n:t', (e, sv) => { try { e.returnValue = T(String(sv || '')); } catch { e.returnValue = sv; } });
ipcMain.handle('pw:get', medKonto((_e, origin) => loadPw().find((p) => p.origin === origin) || null));
ipcMain.handle('pw:save', medKonto((_e, c) => {
  const l = loadPw();
  const i = l.findIndex((p) => p.origin === c.origin && p.username === c.username);
  const rec = { id: c.id || ('p' + Date.now() + Math.floor(Math.random() * 1000)), origin: c.origin, username: c.username || '', password: c.password || '', autofill: c.autofill !== false };
  if (i >= 0) l[i] = { ...l[i], ...rec }; else l.unshift(rec);
  savePwList(l.filter((p) => !(p.never && p.origin === c.origin))); return { ok: true };
}));
ipcMain.handle('pw:set-autofill', medKonto((_e, o) => {
  o = o || {}; const l = loadPw();
  const p = l.find((x) => x.origin === o.origin && (o.username == null || x.username === o.username));
  if (p) { p.autofill = !!o.on; savePwList(l); }
  return { ok: true };
}));
ipcMain.handle('pw:delete', medKonto((_e, id) => { savePwList(loadPw().filter((p) => p.id !== id)); return { ok: true }; }));
ipcMain.on('pw:capture', medKonto((e, c) => {
  if (!c || !c.password) return;
  const origin = ramOrigin(e); if (!origin) return;
  c = { ...c, origin };
  const l = loadPw();
  if (l.find((p) => p.origin === c.origin && p.never)) return;        // "Aldrig" för den här sajten
  if (l.find((p) => p.origin === c.origin && p.username === c.username && p.password === c.password)) return;
  const old = l.find((p) => !p.never && p.origin === c.origin && p.username === c.username);
  sendTo(e.sender.__ctx, 'pw-offer', { ...c, update: !!old });   // erbjud i fönstret där sidan ligger
}));

/* ── Kaka-valv per konto: logga ut → spara+rensa webbsession; logga in → återställ (samma tjänster tillbaka) ── */
const COOKIE_DIR = path.join(app.getPath('userData'), 'session-cookies');
function cookieFileFor(key) { return path.join(COOKIE_DIR, 'ck-' + keyHash(key) + '.json'); }
// Valvet är krypterat på disken (AES-256-GCM, samma nyckelrings-nyckel som lösenorden och korten). Förr låg
// alla kontots kakor – även HttpOnly-sessioner för Google, banken … – i klartext-JSON. En gammal klartextfil
// läses en gång och skrivs direkt om krypterad.
function lasKakvalv(fil) {
  const buf = fs.readFileSync(fil);
  try { return JSON.parse(walletDecrypt(buf)); } catch {}
  const arr = JSON.parse(buf.toString('utf8'));
  try { fs.writeFileSync(fil, walletEncrypt(JSON.stringify(arr)), { mode: 0o600 }); } catch {}
  return arr;
}
async function saveAccountCookies(key, ses) {
  if (!key) return;
  try {
    const cookies = await (ses || session.defaultSession).cookies.get({});
    if (!cookies.length) return;   // en tom session får aldrig skriva över ett konto med sparade inloggningar
    fs.mkdirSync(COOKIE_DIR, { recursive: true });
    fs.writeFileSync(cookieFileFor(key), walletEncrypt(JSON.stringify(cookies)), { mode: 0o600 });
  } catch {}
}
async function restoreAccountCookies(key, ses) {
  if (!key) return;
  let arr = [];
  try { arr = lasKakvalv(cookieFileFor(key)); } catch { return; }
  if (!Array.isArray(arr)) return;
  for (const c of arr) {
    try {
      const host = (c.domain || '').replace(/^\./, '');
      if (!host || !c.name) continue;
      const set = { url: 'https://' + host + (c.path || '/')/* alltid https: Google m.fl. sätter alla sina cookies över https; http:// skulle binda dem till fel source-scheme (schemeful same-site) och bryta inloggningen */, name: c.name, value: c.value, path: c.path || '/' };
      // __Host-/__Secure-prefix + host-only cookies (t.ex. Googles __Host-GAPS) FÖRKASTAS av Chromium om de får ett Domain-attribut → sätt domain BARA för äkta domän-cookies.
      const isHostOnly = c.hostOnly || /^__Host-/i.test(c.name);
      if (c.domain && !isHostOnly) set.domain = c.domain;
      if (c.secure) set.secure = true;
      if (c.httpOnly) set.httpOnly = true;
      if (typeof c.expirationDate === 'number') set.expirationDate = c.expirationDate;
      if (c.sameSite) set.sameSite = c.sameSite;
      await (ses || session.defaultSession).cookies.set(set);
    } catch {}
  }
}
// Rensar BARA webb-cookies (Google m.fl.) — ALDRIG localStorage, där skalets Säkerkoll-inloggning bor.
async function clearWebSession(ses) { try { await (ses || session.defaultSession).clearStorageData({ storages: ['cookies'] }); } catch {} }

// Engångsstädning (0.3.50): versioner <=0.3.48 kunde binda Googles icke-Secure auth-cookies
// (SID/HSID/APISID) till fel source-scheme (http/port 80) vid konto-aterstallning -> Google
// visade "problem med dina cookie-installningar". Rensa Google-cookies EN gang sa de satts
// rena vid nasta inloggning. Ror bara google-doman + snapshots, ALDRIG localStorage/Säkerkoll-inlogg.
async function migrateGoogleCookieFix() {
  try {
    const marker = path.join(app.getPath('userData'), 'migr-google-cookies-v1.done');
    if (fs.existsSync(marker)) return;
    const isGoogle = (d) => /(^|\.)google\.[a-z.]{2,}$/i.test(d || '');
    try {
      const all = await session.defaultSession.cookies.get({});
      for (const c of all) {
        if (!isGoogle(c.domain)) continue;
        const host = (c.domain || '').replace(/^\./, '');
        try { await session.defaultSession.cookies.remove('https://' + host + (c.path || '/'), c.name); } catch {}
      }
    } catch {}
    try {
      for (const f of fs.readdirSync(COOKIE_DIR)) {
        if (!f.startsWith('ck-')) continue;
        const p = path.join(COOKIE_DIR, f);
        try { const arr = lasKakvalv(p); fs.writeFileSync(p, walletEncrypt(JSON.stringify(arr.filter((c) => !isGoogle(c.domain)))), { mode: 0o600 }); } catch {}
      }
    } catch {}
    try { fs.writeFileSync(marker, new Date().toISOString()); } catch {}
  } catch {}
}

function reloadVisible(ctx) { try { if (ctx && ctx.visibleTab && ctx.views.has(ctx.visibleTab)) ctx.views.get(ctx.visibleTab).webContents.reload(); } catch {} }
function migratePwLegacy(key) {   // första inloggningen: flytta ev. gamla (icke-konto) lösenord in i kontot
  // Skrivs krypterat direkt och klartextfilen raderas – den får aldrig ligga kvar på disken.
  try {
    if (!fs.existsSync(PW_FILE)) return;
    if (!fs.existsSync(pwFileFor(key))) {
      const l = JSON.parse(fs.readFileSync(PW_FILE, 'utf8'));
      fs.mkdirSync(PW_DIR, { recursive: true });
      fs.writeFileSync(pwFileFor(key), walletEncrypt(JSON.stringify(Array.isArray(l) ? l : [])), { mode: 0o600 });
    }
    fs.unlinkSync(PW_FILE);
  } catch {}
}
// Sätt inloggat konto UTAN att röra webbsessionen (vid uppstart — sessionen ligger redan kvar på disk)
// Uppstart: sätt kontonyckel utan att röra webbsessionen (cookies ligger redan på disk för rätt konto).
ipcMain.handle('session:setkey', (e, d) => {
  if (barnLasNyckel()) d = { key: barnLasNyckel() };   // barnlås: bara barnets webbsession
  if (KONTO_PER_FONSTER) { const ctx = ctxFor(e); senasteKonto = (d && d.key) || null; migratePwLegacy(senasteKonto || 'lokal'); return ctx ? bytFonsterKonto(ctx, senasteKonto) : { ok: true }; }
  currentAcctKey = (d && d.key) || null; migratePwLegacy(currentAcctKey || 'lokal'); return { ok: true };
});
// Inloggning / kontobyte: spara ev. UTGÅENDE kontots cookies, rensa webbsessionen, återställ det NYA kontots cookies.
// → varje konto (förälder/barn) får sina EGNA webb-cookies, isolerade från varandra.
// Bytena körs ett i taget: en utloggning som hinner blandas med nästa inloggning kan annars rensa de återställda kakorna.
let sessionKo = Promise.resolve();
const iSessionKo = (f) => { const r = sessionKo.then(f, f); sessionKo = r.catch(() => {}); return r; };
ipcMain.handle('session:login', (e, d) => iSessionKo(async () => {
  const key = barnLasNyckel() || (d && d.key);   // barnlås: bara barnets webbsession
  if (KONTO_PER_FONSTER) { const ctx = ctxFor(e); senasteKonto = key || null; if (key) migratePwLegacy(key); return ctx ? bytFonsterKonto(ctx, key || null) : { ok: true }; }
  // Samma konto loggar in igen (t.ex. när inloggningen gått ut): sessionen är redan rätt, och att rensa den tappade allt
  if (key && key === currentAcctKey) { migratePwLegacy(key); return { ok: true }; }
  if (currentAcctKey) { try { await saveAccountCookies(currentAcctKey); } catch {} }
  currentAcctKey = key || null;
  if (key) {
    migratePwLegacy(key);
    try { await clearWebSession(); } catch {}          // börja rent
    try { await restoreAccountCookies(key); } catch {} // lägg tillbaka just det här kontots cookies
  }
  try { sidopanel.kontoByttAlla(); } catch {}   // Anpassa: sidopanel – apparna laddas om med det nya kontots kakor
  return { ok: true };
}));
// Skalet: barnets regler / låst barnläge / null (se "Familjespärren i huvudprocessen")
ipcMain.on('barn:regler', (e, d) => {
  try {
    const ctx = ctxFor(e);
    const satt = (r) => { if (KONTO_PER_FONSTER) { if (ctx) ctx.barnRegler = r; } else barnRegler = r; };
    if (!d || typeof d !== 'object') { satt(barnLasNyckel() ? { last: true, blocklist: [], allows: [] } : null); return; }   // barnlås utan barnregler = allt låst
    const lista = (x) => (Array.isArray(x) ? x : []).map((v) => String(v || '')).filter(Boolean).slice(0, 5000);
    const allows = (Array.isArray(d.allows) ? d.allows : []).filter((a) => a && a.host).slice(0, 500).map((a) => ({ host: String(a.host), until: Number(a.until) || 0 }));
    satt({ last: !!d.last, blocklist: lista(d.blocklist), allows });
    // Inget inkognito i barnläge (ingen insyn) – och ingen spärrad sida får ligga kvar och spela i någon flik/popup
    wins.forEach((ctx) => { try { if (ctx && ctx.incognito && ctx.win && !ctx.win.isDestroyed()) { ctx.forceClose = true; ctx.win.close(); } } catch {} });
    for (const wc of webContents.getAllWebContents()) {
      try { if (!wc.isDestroyed() && barnSparrad(wc.getURL(), reglerFor(wc.__ctx || null))) wc.loadURL('about:blank').catch(() => {}); } catch {}
    }
  } catch {}
});
// Utloggning: spara kontots cookies, rensa sedan webbsessionen (utloggad ur Google m.fl. — inget ligger kvar).
ipcMain.handle('session:logout', (e, d) => iSessionKo(async () => {
  if (barnLasNyckel()) return { ok: true };   // barnlås: barnets webbsession ligger kvar
  if (KONTO_PER_FONSTER) { const ctx = ctxFor(e); senasteKonto = null; return ctx ? bytFonsterKonto(ctx, null) : { ok: true }; }
  const key = (d && d.key) || currentAcctKey;
  if (key) { try { await saveAccountCookies(key); } catch {} }
  try { await clearWebSession(); } catch {}
  currentAcctKey = null;
  try { sidopanel.kontoByttAlla(); } catch {}   // Anpassa: sidopanel – utloggad: inga appar kvar med gamla kakor i minnet
  return { ok: true };
}));

/* ── Konto per fönster: en partition per konto ──
 * persist:konto-<hash> per Säkerkoll-konto; utloggade fönster använder standardsessionen.
 * Första gången en kontopartition används fylls den från kontots kakvalv (det som sparades i delat läge).
 * Byter man läge flyttas kakorna: delat → per fönster lägger standardsessionens kakor i det senaste kontots
 * valv; per fönster → delat sparar varje partitions kakor i valven och lägger tillbaka det senaste kontots. */
let senasteKonto = null;                         // nyckeln som nya fönster (utan ursprungsfönster) får
const KONTO_REG_FIL = path.join(app.getPath('userData'), 'konto-sessioner.json');
function lasKontoReg() { try { const j = JSON.parse(fs.readFileSync(KONTO_REG_FIL, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
function sparaKontoReg(r) { try { fs.writeFileSync(KONTO_REG_FIL, JSON.stringify(r), { mode: 0o600 }); } catch {} }
const kontoPartition = (key) => 'persist:konto-' + keyHash(key).slice(0, 24);
const kontoSessionerKlara = new Set();
function forberedSession(s) {
  try { s.setUserAgent(app.userAgentFallback); } catch {}
  try { applyClientHints(s); } catch {}
  try { webb.installPermissions(s, false); } catch {}
  try { installAdblockOn(s); } catch {}
  try { trackDownloads(s); } catch {}
  try { tillagg.laddaISession && tillagg.laddaISession(s); } catch {}
  // Kontopartitionens kakor skrivs till disk strax efter varje ändring – annars kunde en inloggning
  // som gjorts nyss saknas efter omstart (Chromium sparar annars bara med jämna mellanrum)
  try { let t = null; s.cookies.on('changed', () => { clearTimeout(t); t = setTimeout(() => { try { s.cookies.flushStore(); } catch {} }, 1500); }); } catch {}
}
function kontoSession(key) {
  if (!KONTO_PER_FONSTER || !key) return session.defaultSession;
  const p = kontoPartition(key), s = session.fromPartition(p);
  if (!kontoSessionerKlara.has(p)) { kontoSessionerKlara.add(p); forberedSession(s); }
  return s;
}
const allaKontoSessioner = () => [session.defaultSession, ...Object.values(lasKontoReg()).map((x) => x && x.p).filter(Boolean).map((p) => session.fromPartition(p))];
// Fyll kontots partition från valvet första gången (eller efter ett lägesbyte)
async function fyllKontoSession(key) {
  if (!KONTO_PER_FONSTER || !key) return;
  const h = keyHash(key), reg = lasKontoReg();
  if (reg[h] && reg[h].fylld) return;
  const s = kontoSession(key);
  try { await clearWebSession(s); } catch {}
  try { await restoreAccountCookies(key, s); } catch {}
  reg[h] = { p: kontoPartition(key), fylld: true }; sparaKontoReg(reg);
}
// Fönstrets konto byts: flikarna byggs om i det nya kontots lagring och laddar samma adresser igen
function byggOmVyer(ctx) {
  const synlig = ctx.visibleTab;
  for (const [id, v] of [...ctx.views]) {
    if (ctx.incognitoTabs.has(id)) continue;
    let url = ''; try { url = v.webContents.getURL() || ''; } catch {}
    try { ctx.win.contentView.removeChildView(v); } catch {}
    try { v.webContents.close(); } catch {}
    ctx.views.delete(id); ctx.lastActive.delete(id);
    if (/^(https?:|adraze:)/i.test(url)) ctx.discarded.set(id, url);
  }
  if (synlig != null && ctx.discarded.has(synlig)) { try { rehydrate(ctx, synlig); showOnly(ctx, synlig); } catch {} }
}
async function bytFonsterKonto(ctx, key) {
  key = key || null;
  if (ctx.incognito) { ctx.acctKey = key; return { ok: true }; }   // inkognito har sin egen tillfälliga lagring
  if (ctx.acctKey === key) return { ok: true };
  try { await fyllKontoSession(key); } catch {}
  try { await kontoSession(ctx.acctKey === undefined ? senasteKonto : ctx.acctKey).cookies.flushStore(); } catch {}   // det gamla kontots kakor på disk
  ctx.acctKey = key;
  skrivStartkonto();
  byggOmVyer(ctx);
  try { sidopanel.kontoBytt(ctx); } catch {}   // Anpassa: sidopanel – appen öppnas i det nya kontots lagring
  return { ok: true, byggdOm: true };
}
// Lägesbyte vid start (se ovan). Körs innan första fönstret skapas.
async function flyttaVidLagesbyte() {
  const markor = path.join(app.getPath('userData'), 'konto-lage-senast.txt');
  let forra = null; try { forra = fs.readFileSync(markor, 'utf8').trim(); } catch {}
  const nu = KONTO_PER_FONSTER ? 'fonster' : 'delat';
  let senast = null;
  try { const blob = fs.readFileSync(SESSION_FILE); let str; try { str = (safeStorage && safeStorage.isEncryptionAvailable()) ? safeStorage.decryptString(blob) : blob.toString('utf8'); } catch { str = blob.toString('utf8'); } const a = JSON.parse(str); if (a && a.token) senast = 'k:' + (a.email || a.childId || a.name || a.token || 'user'); } catch {}
  senasteKonto = senast;
  if (forra === nu) return;
  if (nu === 'fonster') {
    // Standardsessionen bär det senaste kontots kakor (delat läge) → in i valvet, och alla partitioner fylls om därifrån
    // Ingen inloggad: kakorna hör till den utloggade lagringen (standardsessionen) och stannar där
    if (senast) { try { await saveAccountCookies(senast); } catch {} try { await clearWebSession(); } catch {} }
    const reg = lasKontoReg(); for (const h of Object.keys(reg)) { if (reg[h]) reg[h].fylld = false; } sparaKontoReg(reg);
  } else if (forra === 'fonster') {
    // Tillbaka till delat: varje partitions kakor → valvet, sedan det senaste kontots kakor i standardsessionen
    const reg = lasKontoReg();
    for (const h of Object.keys(reg)) {
      try { const s = session.fromPartition(reg[h].p); const c = await s.cookies.get({}); if (c.length) { fs.mkdirSync(COOKIE_DIR, { recursive: true }); fs.writeFileSync(path.join(COOKIE_DIR, 'ck-' + h + '.json'), walletEncrypt(JSON.stringify(c)), { mode: 0o600 }); } } catch {}
    }
    try { await clearWebSession(); } catch {}
    if (senast) { try { await restoreAccountCookies(senast); } catch {} }
  }
  try { fs.writeFileSync(markor, nu); } catch {}
}
ipcMain.on('konto:lage', (e) => { e.returnValue = { perFonster: KONTO_PER_FONSTER, sparat: lasKontoLage() }; });
ipcMain.handle('konto:satt-lage', (_e, perFonster) => { try { fs.writeFileSync(KONTO_LAGE_FIL, JSON.stringify({ perFonster: !!perFonster })); } catch {} return { ok: true, perFonster: lasKontoLage(), omstart: lasKontoLage() !== KONTO_PER_FONSTER }; });
ipcMain.on('app:omstart', () => { try { app.relaunch(); app.exit(0); } catch {} });
// Fönstrets konto (per fönster-läge): skalet frågar vid start vilket konto just det här fönstret ska ha
ipcMain.on('konto:fonster', (e) => {
  try {
    const ctx = ctxFor(e);
    if (!KONTO_PER_FONSTER || !ctx) { e.returnValue = { perFonster: KONTO_PER_FONSTER }; return; }
    const l = barnLas();
    if (l) { e.returnValue = { perFonster: true, key: l.key, account: l.konto }; return; }   // barnlås: alla fönster är barnets
    const key = ctx.acctKey === undefined ? senasteKonto : ctx.acctKey;
    const p = key ? lasProfiler().find((x) => x.key === key) : null;
    e.returnValue = { perFonster: true, key: key || null, account: p ? p.account : null };
  } catch { e.returnValue = { perFonster: KONTO_PER_FONSTER }; }
});

/* ── Språk för UI som ritas utanför skalet (t.ex. kortväljaren i sidan) ──
 * Skalet laddar sin ordlista via i18n:load – vi snappar upp språket där och
 * kan sedan översätta enstaka strängar här i huvudprocessen. Svenska = nyckeln. */
let uiLang = 'sv';
const RTL_SPRAK = new Set(['ar', 'he', 'fa', 'ur']);   // samma som ui/i18n.js
const _dicts = new Map();
/* Översätter en sträng i huvudprocessen till skalets språk. Svenska = nyckeln. */
// Med värden: T('Stäng {n} flikar', { n }) – platshållarna fylls i efter översättningen (samma mönster som t() i ui/i18n.js).
function T(sv, varden) {
  const d = localeDict(uiLang); const v = d && d[sv]; const s = v == null ? sv : v;
  return varden ? s.replace(/\{([a-z]\w*)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(varden, n) && varden[n] != null ? String(varden[n]) : m)) : s;
}
function localeDict(code) {
  if (!code || code === 'sv') return {};
  if (_dicts.has(code)) return _dicts.get(code);
  let d = {};
  try { d = JSON.parse(fs.readFileSync(path.join(__dirname, 'ui', 'locales', code + '.json'), 'utf8')); } catch {}
  _dicts.set(code, d);
  return d;
}
function trUi(sv) { const v = localeDict(uiLang)[sv]; return v == null ? sv : v; }
// "Översätt till …" i högerklicksmenyn och kortkommandot: användarens språk (uiLang), inte alltid svenska.
// tl = Google Translates språkkod (nb → no; zh-CN/zh-TW och pt-PT som de är).
function oversattning() {
  const l = uiLang || 'sv';
  if (l === 'sv') return { tl: 'sv', namn: T('Översätt till svenska') };
  let sprak = l; try { sprak = new Intl.DisplayNames([l], { type: 'language' }).of(l) || l; } catch {}
  return { tl: l === 'nb' ? 'no' : l, namn: T('Översätt till {sprak}', { sprak }) };
}

/* ── Översätt sidan på plats ──
 * Förr öppnades translate.google.com i en ny flik, så att Google fick både adressen och användarens IP. Nu översätts
 * texten i sidan: content-preload.js samlar texten, vi skickar den till Säkerkolls server (/oversatt) som frågar
 * översättningstjänsten åt oss. En liten ruta under adressfältet visar läget och låter en byta språk eller gå tillbaka. */
const OVS_W = 322;
const ovsNamn = (kod, visaPa) => { try { return new Intl.DisplayNames([visaPa || uiLang || 'sv'], { type: 'language' }).of(kod === 'no' ? 'nb' : kod) || kod; } catch { return kod; } };
function positionOvs(ctx, h) {
  if (!ctx || !ctx.ovsView || !ctx.win || ctx.win.isDestroyed()) return;
  const cb = ctx.win.getContentBounds();
  if (typeof h === 'number') ctx._ovsH = h;
  const top = Math.max(0, Math.round((ctx.topInset || Math.min(92, ctx.bounds ? ctx.bounds.y : 92)) + 2));
  const height = Math.max(90, Math.min(ctx._ovsH || 190, cb.height - top - 8));
  const x = Math.max(8, Math.round(cb.width - OVS_W - Math.min(230, cb.width * 0.2)));
  try { ctx.ovsView.setBounds({ x, y: anpVerktyg.popupY(ctx, top, height), width: OVS_W, height }); } catch {}
}
function closeOvs(ctx) {
  if (!ctx || !ctx.ovsView) return;
  const v = ctx.ovsView; ctx.ovsView = null; ctx._ovsWc = null; ctx._ovsFokus = false; clearTimeout(ctx._ovsTimer);
  try { ctx.win.contentView.removeChildView(v); } catch {}
  try { v.webContents.close(); } catch {}
  if (ctx._ovsRepos) { try { ctx.win.removeListener('resize', ctx._ovsRepos); ctx.win.removeListener('move', ctx._ovsRepos); } catch {} ctx._ovsRepos = null; }
}
const ovsCtx = (e) => [...wins.values()].find((c) => c.ovsView && !c.ovsView.webContents.isDestroyed() && c.ovsView.webContents === e.sender);
function ovsData(wc) {
  const o = (wc && wc.__ovs) || { lage: 'original', till: oversattning().tl };
  return { lage: o.lage, till: o.till, tillNamn: ovsNamn(o.till), franNamn: o.fran ? ovsNamn(o.fran) : '', delvis: !!o.delvis, ui: uiLang || 'sv' };
}
function ovsSkicka(ctx) {
  try { if (ctx && ctx.ovsView && ctx._ovsWc && !ctx.ovsView.webContents.isDestroyed()) ctx.ovsView.webContents.send('ovs-data', ovsData(ctx._ovsWc)); } catch {}
  ovsSjalvstang(ctx);
}
// Klar eller tillbaka på originalet, och ingen har klickat i rutan: den går bort efter åtta sekunder
function ovsSjalvstang(ctx) {
  if (!ctx) return; clearTimeout(ctx._ovsTimer);
  const l = ctx._ovsWc && ctx._ovsWc.__ovs && ctx._ovsWc.__ovs.lage;
  if (ctx.ovsView && !ctx._ovsFokus && (l === 'klar' || l === 'original')) ctx._ovsTimer = setTimeout(() => { if (ctx.ovsView && !ctx._ovsFokus) closeOvs(ctx); }, 8000);
}
function visaOvs(ctx, wc) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx._ovsWc = wc;
  if (ctx.ovsView) { try { ctx.win.contentView.addChildView(ctx.ovsView); } catch {} positionOvs(ctx); ovsSkicka(ctx); return; }
  const view = new WebContentsView({ webPreferences: POPUP_PREFS({ transparent: true }) });
  try { view.setBackgroundColor('#00000000'); } catch {}
  ctx.ovsView = view; ctx._ovsH = 190;
  ctx.win.contentView.addChildView(view);
  positionOvs(ctx);
  const repos = () => positionOvs(ctx);
  ctx._ovsRepos = repos; ctx.win.on('resize', repos); ctx.win.on('move', repos);
  view.webContents.loadFile(path.join(__dirname, 'ui', 'oversatt.html'), { query: palettFraga() });
  // Rutan tar inte fokus från sidan. Klickar man i den och sedan någon annanstans stängs den, annars går den bort
  // av sig själv en stund efter att översättningen är klar (ovsSjalvstang).
  view.webContents.on('did-finish-load', () => ovsSkicka(ctx));
  // En ny vy kan få fokus av sig själv och tappa det igen direkt: bara om användaren faktiskt rört rutan (ovs:ror)
  // betyder tappat fokus att hen klickat någon annanstans.
  view.webContents.on('blur', () => { if (ctx.ovsView === view && ctx._ovsFokus) closeOvs(ctx); });
}
function oversattSidan(ctx, wc, till) {
  if (!wc || wc.isDestroyed() || !/^https?:/i.test(wc.getURL())) return;
  if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(String(till || ''))) return;
  if (!wc.__ovsLyssnar) {   // ny sida = inget översatt längre
    wc.__ovsLyssnar = true;
    wc.on('did-start-navigation', (_e, _u, inPage, isMain) => { if (isMain && !inPage && wc.__ovs) { wc.__ovs = null; const c = [...wins.values()].find((x) => x._ovsWc === wc); if (c) closeOvs(c); } });
  }
  wc.__ovs = { lage: 'kor', till, fran: '' };
  try { wc.send('oversatt:kor', { till }); } catch {}
  visaOvs(ctx, wc);
}
function oversattAterstall(ctx, wc) {
  if (!wc || wc.isDestroyed()) return;
  try { wc.send('oversatt:aterstall'); } catch {}
  wc.__ovs = { lage: 'original', till: (wc.__ovs && wc.__ovs.till) || oversattning().tl, fran: (wc.__ovs && wc.__ovs.fran) || '' };
  ovsSkicka(ctx);
}
// Kortkommandot: översätt, eller tillbaka till originalet om sidan redan är översatt
function oversattVaxla(ctx) {
  const v = activeView(ctx), wc = v && !v.webContents.isDestroyed() ? v.webContents : null; if (!wc) return;
  if (wc.__ovs && (wc.__ovs.lage === 'klar' || wc.__ovs.lage === 'kor')) { oversattAterstall(ctx, wc); visaOvs(ctx, wc); }
  else oversattSidan(ctx, wc, oversattning().tl);
}
// Sidans förladdningsskript: en omgång text → servern. Bara flikarnas huvudram, och bara medan vi själva bett om översättning.
const ovsFlikWc = (e) => { try { const wc = e.sender; return wc && wc.__ovs && e.senderFrame === wc.mainFrame ? wc : null; } catch { return null; } };
ipcMain.handle('oversatt:batch', async (e, d) => {
  const wc = ovsFlikWc(e); if (!wc || wc.__ovs.lage === 'original') return { ok: false, stopp: true };
  const till = wc.__ovs.till, texter = d && Array.isArray(d.texter) ? d.texter : null;
  if (!texter || !texter.length || texter.length > 40 || texter.some((t) => typeof t !== 'string' || t.length > 2000) || texter.reduce((n, t) => n + t.length, 0) > 4000) return { ok: false };
  const j = await adrazeApi('/oversatt', { till, texter });
  if (!j.ok) return { ok: false, stopp: j.status === 429 || j.status === 503 };
  return { ok: true, texter: j.texter, fran: j.fran };
});
ipcMain.on('oversatt:status', (e, d) => {
  const wc = ovsFlikWc(e); if (!wc || !d) return;
  const lage = ['kor', 'klar', 'fel', 'original'].includes(d.lage) ? d.lage : null; if (!lage) return;
  if (wc.__ovs.lage === 'original' && lage !== 'original') return;   // användaren hann gå tillbaka
  wc.__ovs.lage = lage; wc.__ovs.delvis = !!d.delvis;
  if (typeof d.fran === 'string' && /^[a-zA-Z-]{2,10}$/.test(d.fran)) wc.__ovs.fran = d.fran;
  const ctx = [...wins.values()].find((c) => c._ovsWc === wc); if (ctx) ovsSkicka(ctx);
});
ipcMain.on('ovs:ror', (e) => { const ctx = ovsCtx(e); if (ctx) { ctx._ovsFokus = true; clearTimeout(ctx._ovsTimer); } });
ipcMain.on('ovs:stang', (e) => { const ctx = ovsCtx(e); if (ctx) closeOvs(ctx); });
ipcMain.on('ovs:storlek', (e, h) => { const ctx = ovsCtx(e); if (ctx && Number(h) > 0) positionOvs(ctx, Math.min(400, Math.round(Number(h)))); });
ipcMain.on('ovs:original', (e) => { const ctx = ovsCtx(e); if (ctx && ctx._ovsWc) oversattAterstall(ctx, ctx._ovsWc); });
ipcMain.on('ovs:oversatt', (e, till) => { const ctx = ovsCtx(e); if (ctx && ctx._ovsWc) oversattSidan(ctx, ctx._ovsWc, String(till || '')); });

/* ── Säkerkoll Plånbok (kort-plånbok, E2E-krypterad på enheten) ──
 * Zero-knowledge: korten lämnar ALDRIG datorn. På disk ligger bara chiffertext
 * (AES-256-GCM). Nyckeln är slumpad per enhet och slås själv in i OS:ets
 * nyckelring via Electrons safeStorage (Keychain/libsecret/DPAPI) – finns ingen
 * nyckelring hamnar den i en chmod 600-fil. Vi (företaget) kan alltså inte läsa
 * korten, och inget kort-nummer syns i klartext på disk. */
const WALLET_FILE = path.join(app.getPath('userData'), 'adraze-wallet.dat');
const WALLET_KEY_FILE = path.join(app.getPath('userData'), 'adraze-wallet.key');
let _walletKey = null;
function walletKey() {
  if (_walletKey) return _walletKey;
  const safe = !!(safeStorage && safeStorage.isEncryptionAvailable());
  let raw = null;
  if (fs.existsSync(WALLET_KEY_FILE)) {
    const blob = fs.readFileSync(WALLET_KEY_FILE);
    // safeStorage-blobbar börjar med "v10"/"v11". Saknas det är nyckeln i klartext (äldre eller skapad utan nyckelring).
    const krypterad = blob.length >= 3 && (blob.toString('latin1', 0, 3) === 'v10' || blob.toString('latin1', 0, 3) === 'v11');
    if (krypterad && !safe) {
      // Nyckeln är krypterad men nyckelringen är låst: valvet är låst. Skapa ALDRIG en ny nyckel och skriv
      // aldrig över filen – då blir korten, lösenorden och kakvalven oläsbara för alltid.
      throw new Error('wallet-locked');
    }
    let b64 = null;
    try { b64 = krypterad ? safeStorage.decryptString(blob) : blob.toString('utf8'); } catch { b64 = null; }
    if (b64 != null) {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 32) {
        raw = buf;
        // Migrera en klartextnyckel in i nyckelringen när den nu fungerar. Skriv ALDRIG över en redan krypterad fil.
        if (!krypterad && safe) { try { fs.writeFileSync(WALLET_KEY_FILE, safeStorage.encryptString(b64), { mode: 0o600 }); } catch {} }
      }
    }
  }
  if (!raw) {
    // Finns en nyckelfil som inte gick att läsa (nyckelringen svarar men avkrypteringen misslyckas, t.ex. efter
    // byte av nyckelring eller flyttad datamapp) är valvet LÅST. Skapa aldrig en ny nyckel ovanpå den gamla:
    // då blir korten, lösenorden och kakvalven oläsbara för alltid. Bara en helt tom fil får ersättas.
    let finns = false;
    try { finns = fs.statSync(WALLET_KEY_FILE).size > 0; } catch {}
    if (finns) throw new Error('wallet-locked');
    // Skapa aldrig en klartextnyckel bredvid valven. Utan nyckelring är valvet låst tills den går att nå.
    if (!safe) throw new Error('wallet-locked');
    const ny = crypto.randomBytes(32);
    // Nyckeln används bara om den gick att spara; annars krypteras data med en nyckel som är borta efter omstart.
    try { fs.writeFileSync(WALLET_KEY_FILE, safeStorage.encryptString(ny.toString('base64')), { mode: 0o600 }); } catch { throw new Error('wallet-locked'); }
    raw = ny;
  }
  _walletKey = raw;
  return raw;
}
function walletEncrypt(str) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', walletKey(), iv);
  const enc = Buffer.concat([c.update(str, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
function walletDecrypt(buf) {
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', walletKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
function loadCards() { try { return JSON.parse(walletDecrypt(fs.readFileSync(WALLET_FILE))); } catch { return []; } }
function saveCards(l) { try { fs.writeFileSync(WALLET_FILE, walletEncrypt(JSON.stringify(l)), { mode: 0o600 }); } catch {} }
function digits(s) { return String(s || '').replace(/\D/g, ''); }
function cardBrand(num) {
  const n = digits(num);
  if (/^3[47]/.test(n)) return 'Amex';
  if (/^3(0[0-5]|[689])/.test(n)) return 'Diners';
  if (/^35(2[89]|[3-8])/.test(n)) return 'JCB';
  if (/^4/.test(n)) return 'Visa';
  if (/^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/.test(n)) return 'Mastercard';
  if (/^6(011|4[4-9]|5)/.test(n)) return 'Discover';
  if (/^62/.test(n)) return 'UnionPay';
  if (/^(5[06-9]|6)/.test(n)) return 'Maestro';
  return 'Kort';
}
/* Publik vy (för listan) – ALDRIG fullt nummer/CVC. */
function cardPublic(c) { return { id: c.id, brand: c.brand || cardBrand(c.number), holder: c.holder || '', last4: digits(c.number).slice(-4), exp: c.exp || '', nick: c.nick || '' }; }
function normCard(c, id) {
  const num = digits(c.number);
  return { id: id || c.id || ('c' + Date.now() + Math.floor(Math.random() * 1000)), holder: (c.holder || '').trim(), number: num, exp: (c.exp || '').trim(), cvc: digits(c.cvc), nick: (c.nick || '').trim(), brand: cardBrand(num) };
}
ipcMain.handle('wallet:list', () => loadCards().map(cardPublic));
// Fullt kort – bara för redigering i inställningarna (vår egen ui/). Webbsidor får kortet via 'wallet:valj'.
ipcMain.handle('wallet:get', (e, id) => {
  if (!ramUrl(e).startsWith(UI_URL)) return null;
  return loadCards().find((c) => c.id === id) || null;
});
/* Kortväljarens ifyllning. Väljaren ritas alltid i flikens HUVUDRAM; du väljer med ett äkta klick
 * eller en äkta tangent (preloaden släpper inte igenom sidans påhittade händelser). Kortet går sedan
 * bara till (1) huvudramen som bad om det och ramar med samma ursprung, och (2) ramen där DU nyss
 * klickade/skrev i ett kortfält (t.ex. Stripes iframe) och dess förälderkedja. Aldrig till en
 * främmande inbäddad ram (annons, widget) på samma kassasida – och aldrig via postMessage, som sidornas
 * egna skript också ser. Huvudprocessen fyller själv i underramarna. */
const huvudram = (e) => { try { return !!e.senderFrame && !e.senderFrame.parent; } catch { return false; } };
const ramKedja = (f) => { const ut = []; try { for (let g = f; g; g = g.parent) { let o = ''; try { o = g.origin; } catch {} ut.push(o); } } catch {} return ut; };
function walletVill(e) {
  try {
    if (huvudram(e)) { e.sender.__wlVill = null; return; }        // väljaren öppnades för huvudramens eget fält
    if (!/^https:\/\//.test(ramOrigin(e))) return;
    e.sender.__wlVill = { kedja: ramKedja(e.senderFrame).filter((o) => /^https:\/\//.test(o)), t: Date.now() };
  } catch {}
}
// Underram: du klickade/skrev på riktigt i ett kortfält här (preloaden skickar bara vid äkta händelser)
ipcMain.on('wallet:want', (e) => walletVill(e));
// Underram: ↑/↓/Enter/Esc i kortfältet → till väljaren i huvudramen (bara de fyra tangenterna)
ipcMain.on('wallet:nav', (e, key) => {
  try {
    if (huvudram(e) || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(key)) return;
    walletVill(e);
    e.sender.mainFrame.send('wallet-nav', key);
  } catch {}
});
ipcMain.handle('wallet:valj', (e, id) => {
  if (!huvudram(e)) return null;
  // Krypto (agenten) skickade nyss simulerad inmatning till den här fliken → lämna aldrig ut kortet. En ond kassasida
  // kan annars be Krypto klicka kortfältet + ner + enter och få hela kortet utan att användaren valt något.
  if (e.sender.__falkSenast && Date.now() - e.sender.__falkSenast < 15000) return null;
  const o = ramOrigin(e);
  if (!/^https:\/\//.test(o)) return null;                     // bara krypterade sidor (som Chrome)
  const card = loadCards().find((c) => c.id === id);
  if (!card) return null;
  const sida = { ...card, cvc: '' };                           // CVC fylls ALDRIG i av sidan – skrivs in för hand vid köp
  const wc = e.sender, vill = wc.__wlVill, ok = new Set([o]);
  if (vill && Date.now() - vill.t < 120000) for (const x of vill.kedja) ok.add(x);
  try {
    for (const f of wc.mainFrame.framesInSubtree) {
      if (!f.parent) continue;
      let bra = true;                                            // ramen OCH alla dess förälderramar ska vara godkända
      for (let g = f; g && g.parent; g = g.parent) { let go = ''; try { go = g.origin; } catch {} if (!ok.has(go)) { bra = false; break; } }
      if (bra) { try { f.send('wallet-fyll', sida); } catch {} }
    }
  } catch {}
  return sida;
});
ipcMain.handle('wallet:save', (_e, c) => {
  const l = loadCards();
  if (c.id) { const i = l.findIndex((x) => x.id === c.id); if (i >= 0) { l[i] = normCard(c, c.id); saveCards(l); return { ok: true, id: c.id }; } }
  const rec = normCard(c);
  const dup = l.findIndex((x) => digits(x.number).slice(-4) === digits(rec.number).slice(-4) && x.exp === rec.exp);
  if (dup >= 0) l[dup] = normCard(c, l[dup].id); else l.unshift(rec);
  saveCards(l); return { ok: true, id: rec.id };
});
ipcMain.handle('wallet:delete', (_e, id) => { saveCards(loadCards().filter((c) => c.id !== id)); return { ok: true }; });
/* Kortväljaren i sidan frågar efter listan (publik vy) + översatta etiketter.
 * Sidans preload har ingen tillgång till skalets språkval, så vi översätter här. */
ipcMain.handle('wallet:menu', (e) => {
  // Väljaren ritas bara i flikens huvudram – underramar (annonser, widgetar) får ingen kortlista
  if (!ramUrl(e).startsWith(UI_URL) && !huvudram(e)) return { cards: [], labels: {} };
  return {
    cards: loadCards().map(cardPublic),
    labels: { choose: trUi('Välj kort'), manage: trUi('Hantera kort'), exp: trUi('Giltigt till'), expMall: T('Giltigt till {x}'), kort: T('Kort') },
  };
});
// Nyckeln på kortväljarens öppna/stäng-meddelanden mellan ramar (bär inget kort; ifyllningen går via 'wallet:valj')
ipcMain.on('wallet:token', (e) => { try { e.returnValue = e.sender.__wlTok ||= crypto.randomBytes(16).toString('hex'); } catch { e.returnValue = ''; } });
/* Felsökningslogg från kortväljaren (bara när ADRAZE_WALLET_DEBUG=1 satts). */
ipcMain.on('wallet:debug', (_e, d) => {
  try {
    if (!process.env.ADRAZE_WALLET_DEBUG) return;
    fs.appendFileSync(path.join(app.getPath('userData'), 'wallet-debug.log'),
      new Date().toISOString() + ' ' + JSON.stringify(d) + '\n');
  } catch {}
});
/* "Hantera kort" i väljaren → öppna Wallet i inställningarna. */
ipcMain.on('wallet:open-manager', (e) => {
  try { const ctx = e.sender.__ctx || ctxFor(e); if (ctx) sendTo(ctx, 'open-settings', 'wallet'); } catch {}
});
/* Sida upptäckte ett kassaformulär → erbjud autofyll (om vi har kort). */
ipcMain.on('wallet:field-detected', (e) => {
  try { if (!loadCards().length) return; const ctx = e.sender.__ctx; if (!ctx) return; ctx._walletFillWc = e.sender; sendTo(ctx, 'wallet-fill-offer', loadCards().map(cardPublic)); } catch {}
});
/* Skalet bad om att fylla i ett visst kort → skicka fullt kort till just den sidan. */
ipcMain.on('wallet:fill-now', (e, id) => {
  try { const ctx = ctxFor(e); if (!ctx || !ctx._walletFillWc || ctx._walletFillWc.isDestroyed()) return; const card = loadCards().find((c) => c.id === id) || loadCards()[0]; if (card) ctx._walletFillWc.send('wallet-do-fill', card); } catch {}
});
/* Sida fångade ett nytt kort i en kassa → erbjud att spara. */
ipcMain.on('wallet:capture', (e, c) => {
  try {
    if (!c || digits(c.number).length < 12) return;
    const num = digits(c.number);
    if (loadCards().some((x) => digits(x.number) === num)) return; // har redan kortet
    sendTo(e.sender.__ctx, 'wallet-offer', { holder: c.holder || '', number: num, exp: c.exp || '', cvc: digits(c.cvc), brand: cardBrand(num), last4: num.slice(-4) });
  } catch {}
});

/* ── Nedladdningar + nedladdningsskydd ──
 * Två lager, precis som Chrome/Brave (fast vårt eget):
 *   1) Moln-hash-rykte — vi räknar filens SHA-256 lokalt och skickar BARA hashen
 *      till vårt Säkerkoll-moln (aldrig själva filen). Molnet slår den mot vår
 *      hotdatabas (1M+ kända skadliga filer, à la Google Safe Browsing) och svarar
 *      farlig/ren. Funkar för alla användare utan lokal antivirus.
 *   2) Lokal ClamAV — extra signaturlager om det råkar finnas installerat.
 * Vid träff i något lager: flytta filen till karantän + varna ("Behåll ändå" finns). */
const CLAMSCAN = ['/usr/bin/clamscan', '/usr/local/bin/clamscan'].find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || null;
const QUARANTINE = path.join(app.getPath('userData'), 'quarantine');
try { fs.mkdirSync(QUARANTINE, { recursive: true }); } catch {}
const downloads = [];
const dlItems = new Map();   // id → DownloadItem (för paus/fortsätt/avbryt medan den pågår)
/* Fingeravtryck (SHA-256) av en färdig fil — det enda som skickas till molnet. */
function sha256File(file) {
  return new Promise((resolve) => {
    try {
      const h = crypto.createHash('sha256');
      const s = fs.createReadStream(file);
      s.on('data', (d) => h.update(d));
      s.on('end', () => resolve(h.digest('hex')));
      s.on('error', () => resolve(null));
    } catch { resolve(null); }
  });
}
/* Fråga vårt moln-nedladdningsskydd om filens hash är känd skadlig. */
async function cloudDownloadCheck(rec) {
  const hash = await sha256File(rec.path);
  if (!hash) return null;
  rec.sha256 = hash;
  try {
    const r = await fetch(SKOLL + '/api/sakerkoll/download-check', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sha256: hash }),   // bara hashen – aldrig adress, filnamn eller storlek
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.verdict === 'dangerous') return { threat: j.threat || 'Känd skadlig fil' };
    if (j && j.ok) return { clean: true };
  } catch {}
  return null; // nådde inte molnet → obekräftat
}
/* Lokal ClamAV som extra lager (om installerat). Löser {threat} eller null. */
function clamScanFile(file) {
  return new Promise((resolve) => {
    if (!CLAMSCAN) return resolve(null);
    let out = ''; let p;
    try { p = spawn(CLAMSCAN, ['--no-summary', '--stdout', file]); }
    catch { return resolve(null); }
    if (p.stdout) p.stdout.on('data', (d) => { out += d; });
    if (p.stderr) p.stderr.on('data', () => {});
    p.on('error', () => resolve(null));
    p.on('exit', (code) => {
      if (code === 1) { const m = out.match(/:\s*(.+?)\s+FOUND/); resolve({ threat: (m && m[1]) || 'Okänt hot' }); }
      else if (code === 0) resolve({ clean: true });   // 0 = ren
      else resolve(null);                              // 2 = fel → oskannad (räknas INTE som ren)
    });
  });
}
/* Flytta en farlig fil till karantän och varna renderaren. */
function quarantineThreat(rec, threat) {
  rec.threat = threat;
  let q = path.join(QUARANTINE, rec.id + '__' + rec.filename);
  try { fs.renameSync(rec.path, q); } catch { try { fs.copyFileSync(rec.path, q); fs.unlinkSync(rec.path); } catch { q = null; } }
  rec.quarantine = q; rec.state = 'infected'; rec.scan = 'infected';
  broadcast('download-update', rec);
  broadcast('download-threat', { id: rec.id, filename: rec.filename, threat: rec.threat });
}
/* Skyddar en färdig nedladdning: moln-hash-rykte först, sen lokal ClamAV. */
async function scanDownload(rec) {
  if (!rec.path) { rec.state = 'completed'; rec.scan = 'unscanned'; broadcast('download-update', rec); return; }
  rec.state = 'scanning'; rec.scan = 'scanning'; broadcast('download-update', rec);
  const cloud = rec.priv ? null : await cloudDownloadCheck(rec);   // 1) moln-hash-rykte (hoppas över i privata fönster)
  if (cloud && cloud.threat) { quarantineThreat(rec, cloud.threat); return; }
  const local = await clamScanFile(rec.path);           // 2) lokal ClamAV (om finns)
  if (local && local.threat) { quarantineThreat(rec, local.threat); return; }
  rec.state = 'completed';
  // 'clean' bara när ETT lager faktiskt sa rent. Molnmiss eller clamscan-fel (kod 2) → 'unscanned' (visas som "ingen känd skadlig fil").
  rec.scan = ((cloud && cloud.clean) || (local && local.clean)) ? 'clean' : 'unscanned';
  broadcast('download-update', rec);
}
let nastaLaddningSokvag = '';   // sökväg vald i "Spara bild som…" (används av nästa will-download)
function trackDownloads(sess) {
  const privSess = (() => { try { return sess === session.fromPartition('skoll-incognito'); } catch { return false; } })();
  sess.on('will-download', (_e, item) => {
    const id = 'd' + Date.now() + Math.floor(Math.random() * 1000);
    let savePath = path.join(webb.downloadDir(), item.getFilename());
    const vald = nastaLaddningSokvag; nastaLaddningSokvag = '';
    // "Spara bild som…" har redan valt sökväg → spara dit direkt, ingen extra dialog
    if (vald) { savePath = vald; try { item.setSavePath(vald); } catch {} }
    // Inställningen "Fråga var filen ska sparas": Chromium visar sparadialogen själv
    else if (webb.prefs.askDownload) { savePath = ''; try { item.setSaveDialogOptions({ defaultPath: savePath }); } catch {} }
    else { try { item.setSavePath(savePath); } catch {} }
    dlItems.set(id, item);
    const rec = { id, filename: item.getFilename(), url: item.getURL(), path: savePath, total: item.getTotalBytes(), received: 0, state: 'progressing', scan: null, priv: privSess };
    downloads.unshift(rec);
    broadcast('download-update', rec);
    try { const fw = BrowserWindow.getFocusedWindow(); let c = fw ? wins.get(fw.webContents.id) : null; if (!c) c = wins.values().next().value; if (c) openDlPopup(c); } catch {}
    item.on('updated', (_e2, state) => { if (!rec.path) { try { rec.path = item.getSavePath() || ''; if (rec.path) rec.filename = path.basename(rec.path); } catch {} } rec.received = item.getReceivedBytes(); rec.total = item.getTotalBytes() || rec.total; rec.state = item.isPaused() ? 'paused' : state; broadcast('download-update', rec); });
    item.once('done', (_e2, state) => {
      dlItems.delete(id);
      rec.received = item.getReceivedBytes();
      try { const p = item.getSavePath(); if (p) { rec.path = p; rec.filename = path.basename(p); } } catch {}
      if (state === 'completed') scanDownload(rec);
      else { rec.state = state; broadcast('download-update', rec); }
    });
  });
}
ipcMain.handle('dl:list', () => downloads);
/* Paus / fortsätt / avbryt en pågående nedladdning (knappar i popupen och i Inställningar › Nedladdningar). */
ipcMain.on('dl:pause', (_e, id) => { const it = dlItems.get(id), r = downloads.find((d) => d.id === id); if (!it || !r) return; try { if (!it.isPaused()) it.pause(); } catch {} r.state = 'paused'; broadcast('download-update', r); });
ipcMain.on('dl:resume', (_e, id) => { const it = dlItems.get(id), r = downloads.find((d) => d.id === id); if (!it || !r) return; try { if (it.canResume()) it.resume(); } catch {} r.state = 'progressing'; broadcast('download-update', r); });
ipcMain.on('dl:cancel', (_e, id) => { const it = dlItems.get(id), r = downloads.find((d) => d.id === id); if (!r) return; try { if (it) it.cancel(); } catch {} dlItems.delete(id); r.state = 'cancelled'; broadcast('download-update', r); });
ipcMain.on('dl:popup-toggle', (e) => { const ctx = wins.get(e.sender.id); if (!ctx) return; if (ctx.dlView) closeDlPopup(ctx); else openDlPopup(ctx); });
ipcMain.on('dl:popup-close', (e) => { const ctx = [...wins.values()].find((c) => c.dlView && !c.dlView.webContents.isDestroyed() && c.dlView.webContents === e.sender); if (ctx) closeDlPopup(ctx); });
ipcMain.on('dl:show-all', (e) => { const ctx = [...wins.values()].find((c) => c.dlView && !c.dlView.webContents.isDestroyed() && c.dlView.webContents === e.sender); if (ctx) { closeDlPopup(ctx); sendTo(ctx, 'open-downloads'); } });
ipcMain.on('dl:popup-size', (e, h) => { const ctx = [...wins.values()].find((c) => c.dlView && !c.dlView.webContents.isDestroyed() && c.dlView.webContents === e.sender); if (ctx && typeof h === 'number') positionDlPopup(ctx, Math.round(h)); });

/* "Spara lösenord"-notisen = flytande kort uppe till höger, som nedladdningsrutan: en
 * WebContentsView OVANPÅ fliken (skalets DOM ligger under sidans native-vy). Tema (ljus/mörk)
 * följer skalet och skickas med som query. */
const PW_W = 372;
function positionPwPopup(ctx, h) {
  if (!ctx || !ctx.pwView || !ctx.win || ctx.win.isDestroyed()) return;
  const cb = ctx.win.getContentBounds();
  if (typeof h === 'number') ctx._pwH = h;
  // Anpassa (flikar): flikraden på sidan/dold → sidan börjar högre upp; upptill blir det som förut (92)
  const top = Math.max(0, Math.round((ctx.topInset || Math.min(92, ctx.bounds ? ctx.bounds.y : 92)) + 6));
  const height = Math.max(60, Math.min(ctx._pwH || 150, cb.height - top - 12));
  try { ctx.pwView.setBounds({ x: Math.round(cb.width - PW_W - 8), y: anpVerktyg.popupY(ctx, top, height), width: PW_W, height }); } catch {}   // popupY: verktygsraden längst ner → rutan ovanför raden
}
function closePwPopup(ctx) {
  if (!ctx || !ctx.pwView) return;
  try { ctx.win.contentView.removeChildView(ctx.pwView); } catch {}
  try { ctx.pwView.webContents.close(); } catch {}
  if (ctx._pwRepos) { try { ctx.win.removeListener('resize', ctx._pwRepos); ctx.win.removeListener('move', ctx._pwRepos); } catch {} ctx._pwRepos = null; }
  ctx.pwView = null;
}
function openPwPopup(ctx, cred, theme) {
  if (!ctx || !ctx.win || ctx.win.isDestroyed() || !cred) return;
  closePwPopup(ctx);                                   // ny fråga ersätter en ev. gammal
  const view = new WebContentsView({ webPreferences: POPUP_PREFS({ transparent: true }) });   // transparent: bara kortet syns, inte vyns rektangel
  try { view.setBackgroundColor('#00000000'); } catch {}
  ctx.pwView = view; ctx._pwH = 150;
  ctx.win.contentView.addChildView(view);
  positionPwPopup(ctx);
  const repos = () => positionPwPopup(ctx);
  ctx._pwRepos = repos;
  ctx.win.on('resize', repos); ctx.win.on('move', repos);
  view.webContents.loadFile(path.join(__dirname, 'ui', 'pwpopup.html'), { query: { theme: theme === 'dark' ? 'dark' : 'light' } });
  view.webContents.on('did-finish-load', () => { try { view.webContents.send('pw-cred', cred); } catch {} });
}
const pwCtxOf = (e) => [...wins.values()].find((c) => c.pwView && !c.pwView.webContents.isDestroyed() && c.pwView.webContents === e.sender);
ipcMain.on('pw:popup-open', (e, d) => { const ctx = ctxFor(e); if (ctx && d && d.cred) openPwPopup(ctx, d.cred, d.theme); });
ipcMain.on('pw:popup-close', (e) => { const ctx = pwCtxOf(e); if (ctx) closePwPopup(ctx); });
ipcMain.on('pw:popup-size', (e, h) => { const ctx = pwCtxOf(e); if (ctx && typeof h === 'number') positionPwPopup(ctx, h); });
ipcMain.on('dl:open', (_e, id) => { const r = downloads.find((d) => d.id === id); if (r && r.state === 'completed' && r.path) shell.openPath(r.path).catch(() => {}); });   // öppna aldrig innan skanningen är klar (completed)
ipcMain.on('dl:folder', (_e, id) => { const r = downloads.find((d) => d.id === id); if (r && r.state !== 'infected' && r.state !== 'deleted') shell.showItemInFolder(r.path); });
ipcMain.on('dl:remove-threat', (_e, id) => {
  const r = downloads.find((d) => d.id === id); if (!r) return;
  try { if (r.quarantine) fs.unlinkSync(r.quarantine); } catch {}
  r.quarantine = null; r.state = 'deleted'; r.scan = 'deleted'; broadcast('download-update', r);
});
ipcMain.on('dl:keep-anyway', (_e, id) => {
  const r = downloads.find((d) => d.id === id); if (!r) return;
  try { if (r.quarantine) fs.renameSync(r.quarantine, r.path); } catch { try { if (r.quarantine) { fs.copyFileSync(r.quarantine, r.path); fs.unlinkSync(r.quarantine); } } catch {} }
  r.quarantine = null; r.state = 'completed'; r.scan = 'overridden'; broadcast('download-update', r);
});

/* ────────── IPC – per fönster (routas via event.sender) ────────── */
// Flikar laddar bara webbadresser och Säkerkolls egna sidor – aldrig file: (lokala filer delar ursprung med skalet
// och kom åt dess localStorage med inloggningstoken, historiken och kakvalvet på disken)
const flikUrlOk = (u) => /^(https?:|adraze:|about:|view-source:https?:)/i.test(String(u || ''));
ipcMain.on('view:load', (e, tabId, url) => { const ctx = ctxFor(e); if (!ctx || !flikUrlOk(url)) return; ctx.discarded.delete(tabId); ensureView(ctx, tabId).webContents.loadURL(url).catch(() => {}); showOnly(ctx, tabId); });
ipcMain.on('view:show', (e, tabId) => { const ctx = ctxFor(e); if (!ctx) return; if (ctx.discarded.has(tabId)) rehydrate(ctx, tabId); showOnly(ctx, tabId); });
ipcMain.on('view:hide', (e) => { const ctx = ctxFor(e); if (!ctx) return; ctx.views.forEach((v) => v.setVisible(false)); ctx.visibleTab = null; });
ipcMain.on('view:bounds', (e, r) => { const ctx = ctxFor(e); if (ctx) { ctx.bounds = r; applyBounds(ctx); } });
ipcMain.on('view:inset-top', (e, px) => { const ctx = ctxFor(e); if (ctx) { ctx.topInset = Math.max(0, px | 0); applyBounds(ctx); } });
ipcMain.on('view:inset-left', (e, px) => { const ctx = ctxFor(e); if (ctx) { ctx.leftInset = Math.max(0, px | 0); applyBounds(ctx); } });
ipcMain.on('view:incognito', (e, id) => { const ctx = ctxFor(e); if (ctx) ctx.incognitoTabs.add(id); });
ipcMain.on('view:default-zoom', (e, f) => { const ctx = ctxFor(e); if (!ctx) return; ctx.defaultZoom = f; ctx.views.forEach((v) => { try { v.webContents.setZoomFactor(f); } catch {} }); });
ipcMain.on('view:zoom', (e, id, dir) => {
  const ctx = ctxFor(e); if (!ctx) return;
  const v = ctx.views.get(id); if (!v) return;
  const wc = v.webContents;
  const z = dir === 0 ? 1 : Math.min(3, Math.max(0.4, wc.getZoomFactor() + dir * 0.1));
  wc.setZoomFactor(z);
});
ipcMain.on('view:print', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) printPage(ctx, v.webContents); });
ipcMain.on('view:back', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) try { v.webContents.navigationHistory.goBack(); } catch { v.webContents.goBack(); } });
ipcMain.on('view:forward', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) try { v.webContents.navigationHistory.goForward(); } catch { v.webContents.goForward(); } });
// Ljud av per flik (minns även om fliken kastas och laddas om)
ipcMain.on('view:mute', (e, id, on) => {
  const ctx = ctxFor(e); if (!ctx) return;
  if (!ctx.mutedTabs) ctx.mutedTabs = new Set();
  if (on) ctx.mutedTabs.add(id); else ctx.mutedTabs.delete(id);
  const v = ctx.views.get(id); if (v) { try { v.webContents.setAudioMuted(!!on); } catch {} }
});
// Högerklick på en flik
ipcMain.on('tab:menu', (e, info) => {
  const ctx = ctxFor(e); if (!ctx || !info) return;
  const go = (a) => () => sendTo(ctx, 'tab-action', a, info.id);
  const m = [
    { label: T('Ny flik'), click: () => sendTo(ctx, 'open-new-tab') },
    { type: 'separator' },
    { label: T('Läs in igen'), enabled: !!info.hasUrl, click: go('reload') },
    { label: T('Duplicera'), enabled: !!info.hasUrl, click: go('duplicate') },
    { label: info.pinned ? T('Lossa flik') : T('Fäst flik'), click: go('pin') },
    { label: info.muted ? T('Slå på ljudet för webbplatsen') : T('Stäng av ljudet för fliken'), click: go('mute') },
    ...anpFlikar.menyPoster(info, go),   // Anpassa: Lägg i ny grupp / Lägg i grupp / Ta bort ur gruppen
    { type: 'separator' },
    { label: T('Stäng'), accelerator: 'CmdOrCtrl+W', click: go('close') },
    { label: T('Stäng andra flikar'), enabled: info.count > 1, click: go('close-others') },
    { label: T('Stäng flikar till höger'), enabled: info.count > 1, click: go('close-right') },
    { type: 'separator' },
    { label: T('Öppna stängd flik igen'), accelerator: 'CmdOrCtrl+Shift+T', enabled: !!info.canReopen, click: go('reopen') },
  ];
  Menu.buildFromTemplate(m).popup({ window: ctx.win });
});
/* Bild-i-bild: flikens video (helst den som spelar, annars den största) ut i ett eget litet
 * fönster som ligger överst – eller tillbaka om den redan är ute. Tittar i alla ramar så att
 * inbäddade videor (iframes) också fungerar. */
const PIP_JS = `(async () => {
  if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return 'ut'; }
  const vs = Array.from(document.querySelectorAll('video')).filter((v) => v.readyState > 0);
  if (!vs.length) return '';
  const yta = (v) => v.offsetWidth * v.offsetHeight;
  vs.sort((a, b) => (a.paused - b.paused) || (yta(b) - yta(a)));
  const v = vs[0];
  v.removeAttribute('disablepictureinpicture'); v.disablePictureInPicture = false;
  await v.requestPictureInPicture(); return 'in';
})().catch(() => 'fel')`;
async function bildIBild(ctx, wc) {
  if (!wc || wc.isDestroyed()) return;
  let ramar = [];
  try { ramar = wc.mainFrame.framesInSubtree; } catch {}
  for (const f of ramar) { try { if (await f.executeJavaScript('!!document.pictureInPictureElement')) { await f.executeJavaScript(PIP_JS, true); return; } } catch {} }
  for (const f of ramar) { try { if (await f.executeJavaScript(PIP_JS, true) === 'in') return; } catch {} }
  sendTo(ctx, 'toast', T('Hittade ingen video att visa i bild-i-bild.'));
}
// Sidan (content-preload, varje ram) säger om den har en video och om den är i bild-i-bild
function skickaPip(wc) {
  let has = false, on = false;
  for (const st of (wc.__pip || new Map()).values()) { has = has || st.has; on = on || st.on; }
  sendTo(wc.__ctx, 'pip-state', wc.__tabId, has, on);
}
ipcMain.on('pip:state', (e, st) => {
  try {
    const wc = e.sender; if (!wc.__ctx || wc.__tabId == null || !e.senderFrame) return;
    if (!wc.__pip) wc.__pip = new Map();
    wc.__pip.set(e.senderFrame.processId + '-' + e.senderFrame.routingId, { has: !!(st && st.has), on: !!(st && st.on) });
    skickaPip(wc);
  } catch {}
});
ipcMain.on('view:pip', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) bildIBild(ctx, v.webContents); });
// Läsläge av/på för en flik
ipcMain.on('view:reader', async (e, id, theme) => {
  const ctx = ctxFor(e); if (!ctx) return;
  const v = ctx.views.get(id); if (!v) return;
  const wc = v.webContents;
  if (wc.__reader) { wc.__reader = false; wc.reload(); return; }
  const ok = await lasvy.visa(wc, theme, { title: T('Läsläge'), min: T('{n} min läsning'), smaller: T('Mindre text'), bigger: T('Större text'), exit: T('Avsluta läsläget') });
  if (ok) { wc.__reader = true; sendTo(ctx, 'reader-available', id, true, true); }
  else sendTo(ctx, 'toast', T('Hittade ingen artikel att visa i läsläge.'));
});
ipcMain.on('view:reload', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) v.webContents.reload(); });
ipcMain.on('view:stop', (e, id) => { const ctx = ctxFor(e); if (!ctx) return; const v = ctx.views.get(id); if (v) v.webContents.stop(); });
ipcMain.on('view:destroy', (e, id) => {
  const ctx = ctxFor(e); if (!ctx) return;
  const v = ctx.views.get(id);
  if (v) { try { ctx.win.contentView.removeChildView(v); } catch {} try { v.webContents.close(); } catch {} ctx.views.delete(id); }
  ctx.incognitoTabs.delete(id); ctx.discarded.delete(id); ctx.lastActive.delete(id);
  if (ctx.htmlFullTab === id) { const was = ctx._wasFull; avslutaHtmlFull(ctx); setFull(ctx, was); applyBounds(ctx); }   // fliken med videon i helskärm stängdes
  if (ctx.visibleTab === id) ctx.visibleTab = null;
});
require('./anpassa-arbetsytor').init({ ctxFor, flikUrlOk });   // Anpassa › Arbetsytor: vilande flikar som laddas först när de visas
ipcMain.on('app:fullscreen', (e) => { const ctx = ctxFor(e); if (ctx) toggleFull(ctx); });
ipcMain.on('app:quit', () => app.quit());
/* ── Sökförslag till adressfältet ──
 * Hämtas här i huvudprocessen (ingen CORS) från den sökmotor användaren valt.
 * Startpage saknar förslags-API → DuckDuckGo, som inte loggar. Svaret är alltid
 * en lista strängar; fel eller timeout ger en tom lista, aldrig ett undantag
 * till skalet. Inkognito frågar aldrig hit (skalet hoppar över förslag där). */
const SUGGEST_URLS = {
  adraze: (q) => 'https://search.adraze.app/api/suggest?q=' + encodeURIComponent(q),
  google: (q) => 'https://suggestqueries.google.com/complete/search?client=firefox&hl=sv&q=' + encodeURIComponent(q),
  duckduckgo: (q) => 'https://duckduckgo.com/ac/?type=list&q=' + encodeURIComponent(q),
  brave: (q) => 'https://search.brave.com/api/suggest?q=' + encodeURIComponent(q),
  startpage: (q) => 'https://duckduckgo.com/ac/?type=list&q=' + encodeURIComponent(q),
};
ipcMain.handle('omni:suggest', async (_e, arg) => {
  try {
    const q = String((arg && arg.q) || '').trim().slice(0, 200);
    if (!q) return [];
    const mk = SUGGEST_URLS[(arg && arg.engine) || 'google'] || SUGGEST_URLS.google;
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 1500);
    const res = await net.fetch(mk(q), { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });
    clearTimeout(t);
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
    return list.map((s) => (typeof s === 'string' ? s : (s && s.phrase) || '')).filter(Boolean).slice(0, 6);
  } catch { return []; }
});
ipcMain.on('i18n:load', (e, lang) => {
  try {
    const code = String(lang || '').replace(/[^a-zA-Z-]/g, '');
    e.returnValue = localeDict(code);
    uiLang = code;                        // skalets språkval – används av trUi() för sid-UI (kortväljaren)
  } catch { e.returnValue = {}; }
});
// Skalet färgar om fönsterknapparna (Windows/Linux-overlay) när tema/inkognito byts.
ipcMain.on('page:click', (e, info) => {
  e.returnValue = 1;
  try {
    const t = Date.now(), href = info && info.href ? String(info.href) : null;
    e.sender.__lastClick = { t, href, knapp: !!(info && info.knapp) };
    // Länkar man nyss klickat på: "Du lämnar …"-rutor (Chrome Web Store, Discord m.fl.) stoppar länken
    // och öppnar sidan först när man bekräftar med en knapp – då ska fliken ändå få öppnas.
    if (href) e.sender.__linkClicks = [...(e.sender.__linkClicks || []).filter((c) => t - c.t < 60000).slice(-4), { t, href }];
  } catch {}
});
ipcMain.on('win:minimize', (e) => { try { BrowserWindow.fromWebContents(e.sender).minimize(); } catch {} });
ipcMain.on('win:toggle-max', (e) => { try { const w = BrowserWindow.fromWebContents(e.sender); if (w.isMaximized()) w.unmaximize(); else w.maximize(); } catch {} });
ipcMain.on('win:close', (e) => { try { BrowserWindow.fromWebContents(e.sender).close(); } catch {} });   // samma väg som systemets kryss (stäng-bekräftelsen sköts som förut)
ipcMain.on('win:titlebar', (e, c) => {
  try { const w = BrowserWindow.fromWebContents(e.sender); if (w && w.setTitleBarOverlay && c) w.setTitleBarOverlay({ color: String(c.color || '#e7edf4'), symbolColor: String(c.symbolColor || '#0e2a47'), height: 44 }); } catch {}
});
ipcMain.on('win:close-ack', (e) => { const ctx = wins.get(e.sender.id); if (ctx) clearTimeout(ctx._stangVakt); });   // skalet har fått frågan och sköter resten
ipcMain.on('win:do-close', (e) => {
  const ctx = wins.get(e.sender.id); if (ctx) { ctx.forceClose = true; clearTimeout(ctx._stangVakt); }
  const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close();
});
// Öppna den flytande "Stäng alla flikar?"-notisen (eget litet fönster ovanför sidan,
// så inget gråas ut och hela sidan är kvar). Skalet ber om den när flikar > 1.
ipcMain.on('open-close-confirm', (e, count) => {
  const ctx = wins.get(e.sender.id); if (!ctx) return;
  const parent = BrowserWindow.fromWebContents(e.sender); if (!parent) return;
  if (ctx.confirmWin && !ctx.confirmWin.isDestroyed()) { ctx.confirmWin.focus(); return; }
  const cb = parent.getContentBounds();
  const w = 372, h = 210;
  const cx = Math.round(cb.x + cb.width - w - 14), cy = Math.round(cb.y + 92);
  const cw = new BrowserWindow({
    icon: path.join(__dirname, 'build', 'icon.png'),
    parent, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: true, minimizable: false, maximizable: false,
    skipTaskbar: true, hasShadow: false, show: false, opacity: 0, width: w, height: h,
    x: cx, y: cy,
    webPreferences: POPUP_PREFS(),
  });
  ctx.confirmWin = cw;
  cw.loadFile(path.join(__dirname, 'ui', 'confirm.html'), { query: { n: String(count || 0) } });
  // X11/Muffin ignorerar positionen tills fönstret är mappat (annars fastnar det i 0,0 uppe
  // till vänster). Kräver movable:true. Visa dolt, positionera med omförsök och tona in vid
  // stäng-krysset uppe till höger.
  cw.webContents.on('did-finish-load', () => {
    cw.show();
    const place = () => { if (!cw.isDestroyed()) { try { cw.setPosition(cx, cy); } catch {} } };
    place();
    [60, 160, 300].forEach((t) => setTimeout(place, t));
    setTimeout(() => { if (!cw.isDestroyed()) { try { cw.setOpacity(1); } catch {} } }, 300);
  });
  cw.on('closed', () => { if (ctx.confirmWin === cw) ctx.confirmWin = null; });
});
ipcMain.on('close-confirm-done', (e, res) => {
  const cw = BrowserWindow.fromWebContents(e.sender);
  const parent = cw ? cw.getParentWindow() : null;
  if (cw && !cw.isDestroyed()) cw.close();
  if (!parent) return;
  if (res && res.ok) {
    const ctx = wins.get(parent.webContents.id);
    if (res.again) parent.webContents.send('persist-skip-close');
    if (ctx) ctx.forceClose = true;
    parent.close();
  }
});

ipcMain.on('open-app-menu', (e) => {
  const ctx = ctxFor(e); if (!ctx) return;
  const t = [
    { label: T('Ny flik'), accelerator: 'CmdOrCtrl+T', click: () => sendTo(ctx, 'open-new-tab') },
    { label: T('Nytt fönster'), accelerator: 'CmdOrCtrl+N', click: () => createWindow(false, ctx) },
    { label: T('Nytt inkognitofönster'), accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(true, ctx) },
    { label: T('Ny inkognitoflik'), click: () => sendTo(ctx, 'new-incognito') },
    ...require('./anpassa-arbetsytor').menyRader(ctx, T),   // Anpassa › Arbetsytor: byt, ny, hantera
    { type: 'separator' },
    { label: T('Lösenord och autofyll'), click: () => sendTo(ctx, 'open-passwords') },
    { label: T('Importera från en annan webbläsare'), click: () => sendTo(ctx, 'open-passwords') },
    { label: T('Historik'), click: () => sendTo(ctx, 'open-history') },
    { label: T('Bokmärken och listor'), click: () => sendTo(ctx, 'open-bookmarks') },
    { label: T('Nedladdade filer'), click: () => sendTo(ctx, 'open-downloads') },
    { type: 'separator' },
    { label: T('Zooma in'), click: () => sendTo(ctx, 'menu-zoom', 1) },
    { label: T('Zooma ut'), click: () => sendTo(ctx, 'menu-zoom', -1) },
    { label: T('Återställ zoom'), click: () => sendTo(ctx, 'menu-zoom', 0) },
    { label: T('Helskärm'), accelerator: 'F11', click: () => toggleFull(ctx) },
    { label: T('Skriv ut…'), accelerator: 'CmdOrCtrl+P', click: () => sendTo(ctx, 'menu-print') },
    { label: T('Fler verktyg'), submenu: [
      { label: T('Utvecklarverktyg'), accelerator: 'F12', enabled: !barnNagonstans(), click: () => { if (barnNagonstans()) return; const v = ctx.views.get(ctx.visibleTab); if (v) try { v.webContents.openDevTools(); } catch {} } },
      { label: T('Rensa surfdata'), click: () => sendTo(ctx, 'open-settings', 'rensa') },
    ] },
    { type: 'separator' },
    { label: T('Hjälp & om'), click: () => sendTo(ctx, 'open-settings', 'om') },
    { label: T('Inställningar'), click: () => sendTo(ctx, 'open-settings') },
    { label: T('Avsluta'), accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
  ];
  Menu.buildFromTemplate(t).popup({ window: ctx.win });
});

/* ── Krypto-panel (per fönster) ── */
function loadKrypto(ctx, mode) {
  if (!ctx.kryptoView) return;
  if (ctx.kryptoView._mode === mode) return;   // redan rätt innehåll
  ctx.kryptoView._mode = mode;
  if (mode === 'pro') {
    ctx.kryptoView.webContents.loadFile(path.join(__dirname, 'ui', 'krypto.html')).catch(() => {});
  } else {
    const hash = mode === 'signedout' ? 'signedout' : 'nopro';
    ctx.kryptoView.webContents.loadFile(path.join(__dirname, 'ui', 'krypto-lock.html'), { hash }).catch(() => {});
  }
}
ipcMain.on('krypto:toggle', (e, open, mode, token) => {
  const ctx = ctxFor(e); if (!ctx) return;
  ctx.kryptoOpen = !!open && !falkInst.av();   // Krypto avstängd i Inställningar › Krypto: panelen öppnas aldrig
  if (token) ctx.authToken = token;   // sessionstoken för Krypto-chattens API-anrop
  if (ctx.kryptoOpen) {
    if (!ctx.kryptoView) {
      ctx.kryptoView = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'krypto-preload.js'), contextIsolation: true } });
      ctx.win.contentView.addChildView(ctx.kryptoView);
      const wc = ctx.kryptoView.webContents;
      wc.setWindowOpenHandler(({ url }) => { sendTo(ctx, 'open-new-tab', url); return { action: 'deny' }; });
      // Panelen får ALDRIG navigera till en webbplats – bara våra egna file://-sidor.
      // Allt annat (även säkerkoll.se) öppnas som en ny flik i stället.
      wc.on('will-navigate', (ev, url) => {
        if (url.startsWith('https://krypto.local/')) {
          ev.preventDefault();
          if (url.includes('/checkout')) {          // egen kassa (Stripe Payment Element) i panelen
            const plan = ((url.split('plan=')[1] || 'pro_month').replace(/[^a-z_]/g, '')) || 'pro_month';
            ctx.kryptoView._mode = 'checkout';
            ctx.kryptoView.webContents.loadFile(path.join(__dirname, 'ui', 'checkout.html'), { hash: plan }).catch(() => {});
          }
          else if (url.includes('/back')) { ctx.kryptoView._mode = null; loadKrypto(ctx, ctx.authToken ? 'nopro' : 'signedout'); }
          else if (url.includes('login')) sendTo(ctx, 'open-login');
          else if (url.includes('recheck')) sendTo(ctx, 'krypto-recheck');
        } else if (url.startsWith('file:')) {
          if (!url.startsWith(UI_URL)) ev.preventDefault();   // panelen får bara ladda våra egna ui/-sidor, inga andra lokala filer
        } else {
          ev.preventDefault(); sendTo(ctx, 'open-new-tab', url);
        }
      });
    }
    ctx.kryptoView.webContents.__ctx = ctx;
    loadKrypto(ctx, mode || 'nopro');
  }
  applyBounds(ctx);
});
// Skicka en färdig fråga (från "Var ska jag börja?"-quizet) in i Krypto-panelen.
ipcMain.on('krypto:prefill', (e, text) => {
  const ctx = ctxFor(e) || e.sender.__ctx; if (!ctx || !ctx.kryptoView || falkInst.av()) return;
  const wc = ctx.kryptoView.webContents, skicka = () => { try { wc.send('krypto-prefill', String(text || '')); } catch {} };
  // Anpassa/startsida (Krypto-rutan): panelen kan just ha öppnats och laddar fortfarande → skicka när den laddat klart
  if (wc.isLoading()) wc.once('did-finish-load', skicka); else skicka();
});
// Krypto helskärm på/av: panelen täcker hela webbytan (enklare att läsa/skriva långa rapporter).
// Förnamnet till Kryptos hälsning ("Hej, Cetto"). Bara namnet, aldrig token.
ipcMain.handle('krypto:me', async (e) => {
  const ctx = e.sender.__ctx; const token = ctx && ctx.authToken;
  if (!token) return { name: '' };
  const j = await adrazeApi('/me', null, token, 'GET');
  return { name: (j.ok && j.me && j.me.namn) || '' };
});
ipcMain.on('krypto:expand', (e, full) => {
  const ctx = ctxFor(e) || e.sender.__ctx; if (!ctx) return;
  ctx.kryptoFull = !!full;
  applyBounds(ctx); raiseKrypto(ctx);
});

/* Krypto-chatt: proxar till Säkerkolls server med fönstrets token, så token aldrig
 * behöver ligga i panelen. */
const KRYPTO_LOG = path.join(app.getPath('userData'), 'krypto-chat.log');
function klog(o) { try { fs.appendFileSync(KRYPTO_LOG, new Date().toISOString() + ' ' + JSON.stringify(o) + '\n'); } catch {} }
/* Egen kassa: panelen (ui/checkout.html) ber om en betalningsavsikt och bekräftar
 * köpet via oss – token läggs på här, så sidan ser varken token eller nyckel. */
async function billingCall(e, pathname, body) {
  const ctx = e.sender.__ctx; const token = ctx && ctx.authToken;
  if (!token) return { ok: false, error: 'no_session', needLogin: true };
  try {
    // Säkerkolls egen server (pro.js): Stripe-prenumeration på Säkerkoll-kontot
    const r = await fetch(ADRAZE_API + '/pro/' + pathname, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body || {}), signal: AbortSignal.timeout(30000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) return { ok: false, error: 'no_session', needLogin: true };
    if (!r.ok || !j.ok) return { ok: false, error: j.error === 'already_pro' ? 'already_pro' : 'http_' + r.status, kalla: j.kalla === 'sakerkoll' ? 'sakerkoll' : undefined, message: j.message || j.error || 'Något gick fel. Försök igen.' };
    return j;
  } catch { return { ok: false, error: 'unreachable', message: 'Kunde inte nå servern. Kontrollera din uppkoppling.' }; }
}
// Inställningar › Konto: Pro-status, säga upp och ångra uppsägningen (skalet, inte panelen)
async function proCall(e, method, pathname, tok) {
  const ctx = ctxFor(e) || e.sender.__ctx; const token = (typeof tok === 'string' && tok) || (ctx && ctx.authToken);
  if (!token) return { ok: false, error: 'no_session' };
  try {
    const r = await fetch(ADRAZE_API + '/pro/' + pathname, { method, headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: method === 'POST' ? '{}' : undefined, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) return { ok: false, message: j.message || j.error || 'Något gick fel. Försök igen.' };
    return j;
  } catch { return { ok: false, message: 'Kunde inte nå servern. Kontrollera din uppkoppling.' }; }
}
// Synk: bokmärken mellan enheter (kräver inloggning; token kommer från skalet)
ipcMain.handle('synk:get', async (_e, token, sorts) => {
  if (!token) return { ok: false, error: 'no_session' };
  return adrazeApi('/synk/get', { sorts }, token);
});
ipcMain.handle('synk:push', async (_e, token, sorts, poster, borttagna) => {
  if (!token) return { ok: false, error: 'no_session' };
  return adrazeApi('/synk/push', { sorts, poster: poster || [], borttagna: borttagna || [] }, token);
});
ipcMain.handle('pro:status', (e, t) => proCall(e, 'GET', 'status', t));
ipcMain.handle('pro:cancel', (e, t) => proCall(e, 'POST', 'cancel', t));
ipcMain.handle('pro:resume', (e, t) => proCall(e, 'POST', 'resume', t));
ipcMain.handle('billing:intent', (e, plan) => billingCall(e, 'intent', { plan: String(plan || 'pro_month') }));
ipcMain.handle('billing:confirm', (e, d) => billingCall(e, 'confirm', { subscription: d && d.subscription, payment_intent: d && d.payment_intent }));
// Samtycke (Store-policy 10.5.2): inget skickas till AI-tjänsten förrän användaren sagt ja i Krypto-panelen
ipcMain.handle('krypto:samtycke', (_e, v) => { if (typeof v === 'boolean') webb.setFalkSamtycke(v); return !!webb.prefs.falkSamtycke; });
// Kryptos kvot (gratis: 50 000 tokens och 2 sökfrågor per 14 dagar, Pro: 2 miljoner per 30 dagar), visas i panelen
ipcMain.handle('krypto:kvot', async (e) => {
  const ctx = e.sender.__ctx, token = ctx && ctx.authToken;
  if (!token || falkInst.av()) return null;
  try {
    const r = await fetch(ADRAZE_API + '/falk/kvot', { headers: { accept: 'application/json', authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    return r.ok && j.kvot ? j.kvot : null;
  } catch { return null; }
});
ipcMain.handle('krypto:chat', async (e, messages, opts) => {
  // Krypto avstängd: ingenting lämnar datorn, även om en gammal panel skulle leva kvar
  if (falkInst.av()) return { ok: false, message: 'Krypto är avstängd. Slå på den under Inställningar › Krypto.' };
  if (!webb.prefs.falkSamtycke) return { ok: false, samtycke: true, message: 'Godkänn först att Krypto får skicka till AI-tjänsten.' };
  const ctx = e.sender.__ctx;
  const token = ctx && ctx.authToken;
  if (!token) { klog({ stage: 'no-token' }); return { ok: false, needLogin: true, message: 'Logga in med din mejl (kontoknappen) för att låsa upp Krypto.' }; }
  const payload = { messages: (Array.isArray(messages) ? messages : []).slice(-16), ...(opts && opts.flik ? { flik: true } : {}), ...(opts && (opts.modell === 'qwen' || opts.modell === 'deepseek') ? { modell: opts.modell } : {}) };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // Säkerkolls egen server (pro.js /falk/chat): gratis med liten kvot, Pro med stor
      const r = await fetch(ADRAZE_API + '/falk/chat', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(90000),
      });
      const json = await r.json().catch(() => ({}));
      if (r.status === 401) return { ok: false, needLogin: true, message: 'Logga in igen för att använda Krypto.' };
      if (!r.ok || !json.ok) { klog({ stage: 'http', attempt, status: r.status, error: json.error }); return { ok: false, error: json.error, message: json.message || json.error || 'Något gick fel. Försök igen om en stund.', ...(json.kvot ? { kvot: json.kvot } : {}) }; }
      klog({ stage: 'ok', attempt });
      return { ok: true, reply: json.reply, sources: Array.isArray(json.sources) ? json.sources.slice(0, 6) : [], actions: Array.isArray(json.actions) ? json.actions.slice(0, 3) : [],
        ...(json.kvot ? { kvot: json.kvot } : {}), ...(json.modell ? { modell: String(json.modell) } : {}), ...(json.uppgradera ? { uppgradera: String(json.uppgradera) } : {}) };
    } catch (err) {
      klog({ stage: 'throw', attempt, err: String(err && (err.name || err.message || err)) });
      if (attempt === 2) return { ok: false, message: 'Kunde inte nå Krypto just nu. Kontrollera din uppkoppling och försök igen.' };
      await new Promise((r) => setTimeout(r, 800)); // kort backoff, försök igen en gång
    }
  }
});

/* Krypto ser och styr fliken: panelen ber om en bild av sidan (text + numrerade knappar, länkar och fält)
 * och skickar handlingar (klicka, skriv, tangent, gå till, scrolla, tillbaka). Allt körs i en egen isolerad
 * värld så sidans skript varken ser eller kan påverka det. Lösenord och kortuppgifter läses eller skrivs aldrig,
 * och sista köp-/betala-klicket kräver att användaren godkänner i panelen. */
const FALK_VARLD = 1001;
const FALK_BILD = `(() => {
  const syns = (el) => { const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  document.querySelectorAll('[data-falk]').forEach((e) => e.removeAttribute('data-falk'));
  const sel = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=true],summary';
  const items = []; let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (n >= 160) break; if (!syns(el)) continue;
    const id = ++n; el.setAttribute('data-falk', id);
    const tag = el.tagName.toLowerCase(), typ = (el.getAttribute('type') || '').toLowerCase();
    const falt = /^(input|textarea|select)$/.test(tag);
    let namn = (el.getAttribute('aria-label') || (falt ? '' : el.innerText) || el.title || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim();
    if (!namn && el.querySelector('img[alt]')) namn = el.querySelector('img[alt]').alt;
    if (falt) { const l = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); namn = [namn, l && l.innerText, el.placeholder, el.name].filter(Boolean).join(' · ').replace(/\\s+/g, ' '); }
    const hemligt = typ === 'password' || /cc-|card|kort|cvc|cvv|kontonummer/i.test((el.autocomplete || '') + ' ' + (el.name || '') + ' ' + (el.id || ''));
    const r = el.getBoundingClientRect();
    // Skicka ALDRIG texten i inmatningsfält till servern/AI:n (kan vara lösenord, 2FA-kod, PIN, kort). Bara
    // kryssrutans på/av och sökfältets text går med; select hanteras nedan.
    let varde = '';
    if (falt && !hemligt) { if (typ === 'checkbox' || typ === 'radio') varde = el.checked ? 'i' : ''; else if (typ === 'search') varde = String(el.value || '').slice(0, 60); }
    if (tag === 'select') { varde = (el.selectedOptions[0] && el.selectedOptions[0].text) || ''; namn = (namn ? namn + ' · ' : '') + 'val: ' + Array.from(el.options).slice(0, 12).map((o) => o.text.trim()).join(', '); }
    items.push({ id, tag, typ, namn: namn.slice(0, 160), varde, hemligt, synlig: r.top < innerHeight && r.bottom > 0 });
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 14000);
  return { url: location.href, titel: document.title, text, items, nere: Math.round(scrollY), hojd: document.documentElement.scrollHeight, fonster: innerHeight };
})()`;
const FALK_KOP = /(slutför|genomför|bekräfta|lägg|skicka|godkänn|fullfölj)\s*(köp|beställning|order|betalning)|^\s*(köp|betala|beställ|swisha)(\s+(nu|och betala|med\s+\S+))?\s*$|\bbetala\b|place\s+order|buy\s+now|\bpay\b|complete\s+(purchase|order|payment)|confirm\s+(order|purchase|payment)|submit\s+(order|payment)|purchase|\b(skicka|send|publicera|post(a)?|svara|reply|radera|ta\s*bort|delete|överför|transfer|signera|sign|slutför|godkänn|approve|bekräfta|confirm)\b/i;
// Är det fokuserade elementet ett kort- eller lösenordsfält? (Krypto ska aldrig skriva/trycka i dem – se wallet:valj)
const FALK_KORTFALT = `(() => { const el = document.activeElement; if (!el || !el.tagName) return false;
  const typ = (el.getAttribute('type') || '').toLowerCase();
  return typ === 'password' || /cc-|card|kort|cvc|cvv|kontonummer|credit/i.test((el.autocomplete || '') + ' ' + (el.name || '') + ' ' + (el.id || '')); })()`;
const falkInkognito = (wc) => { try { return wc.session === session.fromPartition('skoll-incognito'); } catch { return false; } };
function falkFlik(ctx) { const v = activeView(ctx) || (ctx.senasteFlik != null && ctx.views.get(ctx.senasteFlik)); const wc = v && v.webContents; return wc && !wc.isDestroyed() ? wc : null; }
// executeJavaScript väntar tills sidan laddat klart, och vissa sidor (strömmar, annonser som laddar i evighet)
// blir aldrig klara – då hängde Krypto på "granskar". Ge upp efter några sekunder i stället.
const falkTid = (p, ms) => Promise.race([p, new Promise((_, nej) => setTimeout(() => nej(new Error('tidsgräns')), ms))]);
const falkKor = (wc, kod) => (wc.isLoadingMainFrame() && wc.mainFrame)
  ? falkTid(wc.mainFrame.executeJavaScript(kod, true), 6000)
  : falkTid(wc.executeJavaScriptInIsolatedWorld(FALK_VARLD, [{ code: kod }], true), 6000);
function falkVantaLaddat(wc, ms) {
  return new Promise((ok) => {
    const klar = () => { clearTimeout(t); try { wc.off('did-stop-loading', klar); } catch {} setTimeout(ok, 500); };
    const t = setTimeout(klar, ms);
    if (wc.isLoading()) wc.once('did-stop-loading', klar); else setTimeout(() => { if (wc.isLoading()) wc.once('did-stop-loading', klar); else klar(); }, 700);
  });
}
// Snabbt: bara titel och adress (för "Den här sidan"-chippet i panelen)
ipcMain.handle('krypto:tab', (e) => {
  const ctx = e.sender.__ctx; const wc = ctx && falkFlik(ctx);
  const url = wc ? wc.getURL() : '';
  return /^https?:/i.test(url) ? { url, titel: wc.getTitle(), av: webb.prefs.falkSida === false || !webb.prefs.falkSamtycke || falkInkognito(wc) } : null;
});
// "Krypto granskar sidan" i adressfältet medan Krypto läser eller styr fliken
function falkGranskar(ctx, wc) {
  if (!ctx || !wc || wc.__tabId == null) return;
  sendTo(ctx, 'falk-granskar', wc.__tabId, true);
  clearTimeout(wc.__falkTimer);
  wc.__falkTimer = setTimeout(() => sendTo(ctx, 'falk-granskar', wc.__tabId, false), 4000);
}
ipcMain.handle('krypto:page', async (e) => {
  const ctx = e.sender.__ctx; const wc = ctx && falkFlik(ctx);
  if (falkInst.av() || webb.prefs.falkSida === false || !webb.prefs.falkSamtycke) return null;
  if (!wc || !/^https?:/i.test(wc.getURL())) return null;
  if (falkInkognito(wc)) return null;   // inkognito: Krypto läser aldrig sidan
  falkGranskar(ctx, wc);
  try { return await falkKor(wc, FALK_BILD); } catch { return null; }
});
ipcMain.handle('krypto:act', async (e, a) => {
  const ctx = e.sender.__ctx; if (!ctx || !a) return { ok: false, fel: 'Ingen flik.' };
  if (falkInst.av()) return { ok: false, fel: 'Krypto är avstängd i Inställningar.' };
  if (webb.prefs.falkSida === false || !webb.prefs.falkSamtycke) return { ok: false, fel: 'Sidgranskning är avstängd i Inställningar.' };
  let wc = falkFlik(ctx);
  if (wc && falkInkognito(wc)) return { ok: false, fel: 'Krypto läser och styr inte inkognitoflikar.' };
  falkGranskar(ctx, wc);
  const namn = String(a.name || '').toLowerCase().replace(/[åä]/g, 'a').replace(/ö/g, 'o');
  const v = String(a.value || '').trim();
  try {
    if (namn === 'ga' || namn === 'oppna') {
      let url = v; if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      if (!/^https?:\/\/[^\s/]+\.[^\s]+/i.test(url)) return { ok: false, fel: 'Ogiltig adress.' };
      // Lämnar navigeringen sajten användaren står på? Fråga först och visa hela adressen – text på en sida
      // kan annars styra Krypto att öppna t.ex. webbmejlen eller skicka data till en främmande adress.
      if (!a.godkant && wc && /^https?:/i.test(wc.getURL()) && !sameSite(wc.getURL(), url)) return { ok: false, godkann: true, vad: url, slag: 'ga' };
      if (wc && /^https?:/i.test(wc.getURL())) wc.loadURL(url).catch(() => {});
      else { sendTo(ctx, 'open-new-tab', url); await new Promise((r) => setTimeout(r, 900)); wc = falkFlik(ctx); }
      if (wc) await falkVantaLaddat(wc, 12000);
      return { ok: true, vad: url };
    }
    if (!wc || !/^https?:/i.test(wc.getURL())) return { ok: false, fel: 'Det finns ingen webbsida öppen i fliken.' };
    if (namn === 'tillbaka') { try { wc.navigationHistory.goBack(); } catch { wc.goBack(); } await falkVantaLaddat(wc, 8000); return { ok: true }; }
    if (namn === 'scrolla') { await falkKor(wc, `window.scrollBy(0, ${/upp|up/i.test(v) ? -1 : 1} * innerHeight * 0.85)`); await new Promise((r) => setTimeout(r, 500)); return { ok: true }; }
    if (namn === 'tangent') {
      const key = ({ enter: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', ner: 'Down', upp: 'Up' })[v.toLowerCase()] || 'Enter';
      if (key === 'Enter' && !a.godkant) {
        // Enter på en knapp/länk eller i ett formulärfält (eller i en chattruta) skickar något – fråga användaren först
        const fokus = await falkKor(wc, `(() => { const el = document.activeElement; if (!el || el === document.body || el === document.documentElement) return { risk: false };
          const tag = el.tagName.toLowerCase(), typ = (el.getAttribute('type') || '').toLowerCase();
          const knapp = /^(button|a|summary|iframe|frame)$/.test(tag) || el.getAttribute('role') === 'button' || (tag === 'input' && /^(submit|image|button|reset|checkbox|radio)$/.test(typ));
          const std = el.form && el.form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
          const namn = ((std && (std.getAttribute('aria-label') || std.innerText || std.value)) || el.getAttribute('aria-label') || el.innerText || el.value || el.title || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 90);
          return { risk: !!(knapp || el.form || tag === 'textarea' || el.isContentEditable), namn }; })()`).catch(() => ({ risk: true, namn: '' }));
        if (fokus && fokus.risk) return { ok: false, godkann: true, vad: (fokus.namn || 'Enter'), slag: FALK_KOP.test(fokus.namn || '') ? 'kop' : 'formular' };
      }
      // Trycker Krypto tangent i ett kortfält kan en ond kassa plocka ut kortet via kortväljaren (ner + enter). Neka.
      const kfTangent = await falkKor(wc, FALK_KORTFALT).catch(() => false);
      if (kfTangent) return { ok: false, fel: 'Krypto trycker inte tangenter i kort- eller lösenordsfält.' };
      wc.__falkSenast = Date.now();   // markera att Krypto styrde inmatningen här (wallet:valj/pw:for-origin spärras 15 s)
      wc.sendInputEvent({ type: 'keyDown', keyCode: key }); if (key === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' }); wc.sendInputEvent({ type: 'keyUp', keyCode: key });
      await falkVantaLaddat(wc, 8000); return { ok: true };
    }
    const [idDel, ...rest] = v.split('|'); const id = parseInt(idDel, 10);
    if (!id) return { ok: false, fel: 'Saknar nummer på elementet.' };
    const info = await falkKor(wc, `(() => { const el = document.querySelector('[data-falk="${id}"]'); if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect(), typ = (el.getAttribute('type') || '').toLowerCase();
      const namn = (el.getAttribute('aria-label') || el.innerText || el.value || el.title || '').replace(/\\s+/g, ' ').trim().slice(0, 90);
      const hemligt = typ === 'password' || /cc-|card|kort|cvc|cvv|kontonummer/i.test((el.autocomplete || '') + ' ' + (el.name || '') + ' ' + (el.id || ''));
      const tag = el.tagName.toLowerCase();
      // Skickar ett klick formuläret? (knapp utan type räknas som submit) – då frågar vi användaren först
      const submit = !!el.form && ((tag === 'button' && (!typ || typ === 'submit')) || (tag === 'input' && (typ === 'submit' || typ === 'image')));
      const skrivbar = tag === 'textarea' || tag === 'select' || el.isContentEditable || (tag === 'input' && /^(|text|search|email|tel|url|number|date|datetime-local|month|week|time)$/.test(typ));
      const etiketter = [el.getAttribute('aria-label'), el.innerText, el.value, el.title].filter(Boolean).join(' · ').replace(/\\s+/g, ' ').slice(0, 300);
      const lank = (tag === 'a' && el.href && /^https?:/i.test(el.href)) ? el.href : '';
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, namn, tag, hemligt, submit, skrivbar, etiketter, lank }; })()`);
    if (!info) return { ok: false, fel: fyll('Hittade inte element {id} längre. Sidan kan ha ändrats.', { id }) };
    if (namn === 'klicka') {
      // Klick i ett kort- eller lösenordsfält öppnar kortväljaren/autofyll – det sköter användaren själv.
      if (info.hemligt) return { ok: false, fel: 'Krypto klickar inte i kort- eller lösenordsfält.' };
      // Lämnar länken sajten användaren står på? Fråga först och visa hela adressen (ren navigering inom samma sajt frågar vi inte om).
      if (!a.godkant && info.lank && !sameSite(wc.getURL(), info.lank)) return { ok: false, godkann: true, vad: info.lank, slag: 'ga' };
      // Köp-/betalknappar OCH alla knappar som skickar ett formulär (publicera, skicka, beställa …) godkänns av användaren
      if (!a.godkant && FALK_KOP.test(info.etiketter || info.namn)) return { ok: false, godkann: true, vad: info.namn, slag: 'kop' };
      if (!a.godkant && info.submit) return { ok: false, godkann: true, vad: info.namn || 'Skicka', slag: 'formular' };
      wc.__falkSenast = Date.now();   // Krypto styrde inmatningen här (wallet:valj/pw:for-origin spärras 15 s)
      const z = wc.getZoomFactor() || 1, x = Math.round(info.x * z), y = Math.round(info.y * z);
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      await falkVantaLaddat(wc, 10000);
      return { ok: true, vad: info.namn };
    }
    if (namn === 'skriv') {
      if (info.hemligt) return { ok: false, fel: 'Lösenord och kortuppgifter fyller användaren i själv.' };
      if (!info.skrivbar) return { ok: false, fel: 'Det går bara att skriva i textfält.' };   // annars kunde skriv flytta fokus till en knapp
      const text = rest.join('|');
      if (info.tag === 'select') {
        const r = await falkKor(wc, `(() => { const el = document.querySelector('[data-falk="${id}"]'); const t = ${JSON.stringify(text.toLowerCase())};
          const o = Array.from(el.options).find((o) => o.text.toLowerCase().includes(t) || o.value.toLowerCase() === t); if (!o) return false;
          el.value = o.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
        return r ? { ok: true, vad: info.namn } : { ok: false, fel: 'Hittade inget sådant val i listan.' };
      }
      await falkKor(wc, `(() => { const el = document.querySelector('[data-falk="${id}"]'); el.focus(); if (el.select) el.select(); else document.execCommand('selectAll'); })()`);
      wc.__falkSenast = Date.now();   // Krypto styrde inmatningen här (wallet:valj/pw:for-origin spärras 15 s)
      wc.insertText(text);
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true, vad: info.namn };
    }
    return { ok: false, fel: 'Okänd handling.' };
  } catch (err) { return { ok: false, fel: fyll('Det gick inte: {x}', { x: String(err && err.message || err).slice(0, 120) }) }; }
});

// Krypto som agent: panelen skickar hit kommandon (t.ex. byt sökmotor, av/på skydd).
// Fönster-/process-actions körs här; UI-inställningar rel:as vidare till skalet.
ipcMain.on('krypto:action', (e, a) => {
  try {
    const ctx = e.sender.__ctx; if (!ctx || !a || !a.name) return;
    const name = String(a.name).toLowerCase().replace(/[åä]/g, 'a').replace(/ö/g, 'o');
    if (name === 'inkognito' || name === 'incognito') { createWindow(true, ctx); return; }
    if (name === 'nedladdningar' || name === 'downloads') { sendTo(ctx, 'open-downloads'); return; }
    if (name === 'losenord' || name === 'autofyll' || name === 'autofill') { sendTo(ctx, 'open-passwords'); return; }
    if (name === 'wallet' || name === 'planbok' || name === 'kort' || name === 'adraze wallet') { sendTo(ctx, 'open-settings', 'wallet'); return; }
    if (name === 'falk_installningar') { sendTo(ctx, 'open-settings', 'krypto'); return; }
    if (name === 'rapportera_svar') {   // Store-policy 11.16: rapportera olämpliga AI-svar till oss (via supportsidan, förifyllt)
      const q = new URLSearchParams({ kategori: 'webblasare', amne: String(a.amne || 'Rapport: Krypto-svar').slice(0, 140), text: String(a.text || '').slice(0, 4000) });
      sendTo(ctx, 'open-new-tab', 'https://support.adraze.app/?' + q); return;
    }
    // sokmotor / adblock / realtidsskydd / minska_rorelse sköts i skalet.
    // Handlingar som SÄNKER skyddet körs aldrig direkt på modellens ord – svaret kan bygga på en sida, ett mejl eller en
    // sökträff som Krypto läst. En ruta visar exakt vad som ändras; "Avbryt" är förvalt.
    const sank = falkSankning(name, a);
    if (sank) {
      dialog.showMessageBox(ctx.win, { type: 'warning', title: 'Krypto', message: sank, buttons: [T('Avbryt'), T('Tillåt')], defaultId: 0, cancelId: 0, noLink: true,
        detail: T('Förslaget kommer från Krypto (AI) och kan bygga på text från en webbsida, ett mejl eller en sökträff. Godkänn bara om det var du som bad om det.') })
        .then((r) => { if (r && r.response === 1) sendTo(ctx, 'krypto-set', a); }).catch(() => {});
      return;
    }
    sendTo(ctx, 'krypto-set', a);
  } catch {}
});
// Vilka Krypto-handlingar sänker skyddet? (samma tolkning av "av" som skalets kryptoOnOff)
// Normalisera värdet FÖRST (NFKC + gemener) så t.ex. Kelvin-tecknet (U+212A) i "inaKtiv" tolkas som k –
// annars kunde dialogen hoppas över medan skalet ändå stängde av skyddet. Samma normalisering som shellens kryptoOnOff.
const falkAv = (v) => /(^av$|off|nej|stäng|stang|inaktiv|false|^0$|\bav\b)/.test(String(v == null ? '' : v).normalize('NFKC').toLowerCase().trim());
function falkSankning(name, a) {
  const v = String((a && a.value) || '').trim();
  if ((name === 'adblock' || name === 'annonsblockerare') && falkAv(v)) return T('Krypto vill stänga av annonsblockeraren.');
  if ((name === 'realtidsskydd' || name === 'skydd') && falkAv(v)) return T('Krypto vill stänga av realtidsskyddet (varningen för farliga sidor).');
  if (name === 'sokmotor' || name === 'sok') return T('Krypto vill byta sökmotor till "{x}".', { x: v.slice(0, 40) });
  if (name === 'tillat' || name === 'avblockera' || name === 'unblock') {
    const [barn, sidor, min] = v.split('|').map((x) => String(x || '').trim());
    const m = parseInt(min, 10);
    const v2 = { sidor: (sidor || '?').slice(0, 200), barn: (barn || '?').slice(0, 40), m };
    return m > 0 ? T('Krypto vill tillåta {sidor} för {barn} i {m} minuter.', v2) : T('Krypto vill tillåta {sidor} för {barn} för alltid.', v2);
  }
  return '';
}
// Anpassa › Ångra (ångra en grupp, spara som fil) och Krypto ändrar Anpassa-inställningar (anpassa-falk.js, ui/anpassa-falk.js)
require('./anpassa-angra').init({ ctxFor, sendTo, POPUP_PREFS, T });   // + toasten "Ändrat · Ångra" ovanpå webbsidan
require('./anpassa-falk').init({ T });
// Inställningar › Krypto. Stängs Krypto av rivs panelen i alla fönster direkt (samtalen ligger kvar på datorn).
falkInst.init({ anpassa, wins, applyBounds, stang(ctx) {
  ctx.kryptoOpen = false; ctx.kryptoFull = false;
  if (ctx.kryptoView) { const v = ctx.kryptoView; ctx.kryptoView = null; try { ctx.win.contentView.removeChildView(v); } catch {} try { v.webContents.close(); } catch {} }
  ctx.pK = 0;
  try { applyBounds(ctx); } catch {}
} });

/* ────────── Kortkommandon (Chromium-lika) ──────────
 * Acceleratorerna i popup-menyerna är bara etiketter. Riktiga genvägar fångas
 * här via before-input-event på VARJE webContents (skal + flik-vyer + Krypto),
 * så de funkar även när fokus ligger i en webbsida. */
function ctxForWc(wc) { return wins.get(wc.id) || wc.__ctx || null; }
function activeView(ctx) { return ctx && ctx.visibleTab ? ctx.views.get(ctx.visibleTab) : null; }
// Anpassa › kortkommandon, kommandopalett och musgester: egna kortkommandon, Ctrl+K och högerklicksgester (anpassa-kortkommandon.js)
const anpKortkommandon = require('./anpassa-kortkommandon');
anpKortkommandon.init({ anpassa, wins, sendTo, activeView, openFind, closeFind, openDlPopup, savePage, printPage, bildIBild, createWindow, toggleFull, barnNagonstans, showQR, T, oversattning, oversattVaxla });
function handleShortcut(wc, input) {
  if (input.type !== 'keyDown') return false;
  const ctx = ctxForWc(wc);
  if (!ctx) return false;
  if (wc.__sidopanel && sidopanel.genvag(wc, input)) return true;   // Anpassa: sidopanel – F5, Alt+pil och zoom gäller appen i panelen
  { const r = anpKortkommandon.tangent(wc, input, ctx); if (r !== undefined) return r; }   // Anpassa: användarens kortkommandon först; undefined = inte deras
  const mod = input.control || input.meta;      // Ctrl (eller Cmd på mac)
  const shift = input.shift;
  const k = (input.key || '').toLowerCase();
  if (mod && !shift && k === 't') { sendTo(ctx, 'open-new-tab'); return true; }
  // Sök på sidan
  if (mod && !shift && k === 'f') {
    const v = activeView(ctx); if (!v) return false;
    const sel = wc === v.webContents ? v.webContents.executeJavaScript('String(getSelection()||"").slice(0,200)').catch(() => '') : Promise.resolve('');
    sel.then((t) => openFind(ctx, (t || '').includes('\n') ? '' : t));
    return true;
  }
  if (k === 'f3' || (mod && k === 'g')) { const back = shift; if (ctx.findView) { try { ctx.findView.webContents.send('find-step', !back); } catch {} } else openFind(ctx, ''); return true; }
  if (k === 'escape' && ctx.findView && activeView(ctx) && wc === activeView(ctx).webContents) { closeFind(ctx); return false; }
  // Flikar
  if (mod && shift && k === 't') { sendTo(ctx, 'shortcut', 'reopen-tab'); return true; }
  if ((mod && k === 'tab') || (mod && (k === 'pagedown' || k === 'pageup'))) { sendTo(ctx, 'shortcut', 'switch-tab', (k === 'pageup' || (k === 'tab' && shift)) ? -1 : 1); return true; }
  if (mod && !shift && /^[1-9]$/.test(k)) { sendTo(ctx, 'shortcut', 'tab-index', k === '9' ? -1 : Number(k) - 1); return true; }
  if (mod && !shift && k === 'd') { sendTo(ctx, 'shortcut', 'bookmark'); return true; }
  if (mod && shift && k === 'b') { sendTo(ctx, 'shortcut', 'toggle-bmbar'); return true; }
  if (mod && !shift && k === 'h') { sendTo(ctx, 'open-history'); return true; }
  if (mod && !shift && k === 'j') { openDlPopup(ctx); return true; }
  if (mod && shift && k === 'delete') { sendTo(ctx, 'open-settings', 'rensa'); return true; }
  if (mod && !shift && k === 's') { const v = activeView(ctx); if (v) savePage(ctx, v.webContents); return true; }
  if (input.alt && !mod && (k === 'arrowleft' || k === 'arrowright')) {
    const v = activeView(ctx); if (!v) return false;
    const nav = v.webContents.navigationHistory;
    try { if (k === 'arrowleft') { if (nav.canGoBack()) nav.goBack(); } else if (nav.canGoForward()) nav.goForward(); } catch {}
    return true;
  }
  if (mod && !shift && k === 'n') { createWindow(false, ctx); return true; }
  if (mod && shift && k === 'n') { createWindow(true, ctx); return true; }
  if (mod && !shift && k === 'w') { sendTo(ctx, 'close-tab'); return true; }
  if (mod && !shift && k === 'l') { try { ctx.win.webContents.focus(); } catch {} sendTo(ctx, 'focus-address'); return true; }
  if (mod && shift && k === 'r' && !input.alt) { const v = activeView(ctx); if (v) v.webContents.reloadIgnoringCache(); return true; }   // Ctrl+Shift+Alt+R = nödutgången (anpassa-avancerat.js)
  if (mod && !shift && k === 'r') { const v = activeView(ctx); if (v) v.webContents.reload(); return true; }
  if (mod && shift && k === 'p') { const v = activeView(ctx); if (v) bildIBild(ctx, v.webContents); return true; }
  if (mod && !shift && k === 'p') { const v = activeView(ctx); if (v) printPage(ctx, v.webContents); return true; }
  if (mod && (k === '+' || k === '=')) { sendTo(ctx, 'menu-zoom', 1); return true; }
  if (mod && (k === '-' || k === '_')) { sendTo(ctx, 'menu-zoom', -1); return true; }
  if (mod && k === '0') { sendTo(ctx, 'menu-zoom', 0); return true; }
  if (mod && !shift && k === 'q') { app.quit(); return true; }
  if (k === 'f11') { toggleFull(ctx); return true; }
  if (k === 'f12' || (mod && shift && k === 'i')) { if (barnNagonstans()) return true; const v = activeView(ctx); if (v) try { v.webContents.openDevTools(); } catch {} return true; }   // aldrig i barnläge
  if (k === 'f5') { const v = activeView(ctx); if (v) v.webContents.reload(); return true; }
  return false;
}
app.on('web-contents-created', (_e, wc) => {
  wc.on('before-input-event', (ev, input) => { try { if (handleShortcut(wc, input)) ev.preventDefault(); } catch {} });
  // Context-meny: bara för skalets webContents (native flik-vyer har sin egen i ensureView).
  wc.on('context-menu', (_ev, params) => { const ctx = wins.get(wc.id); if (ctx) buildShellMenu(ctx, wc, params).catch(() => {}); });
});

/* ────────── Fönster ────────── */
let stangerAppen = false;
app.on('before-quit', () => { if (!stangerAppen) { stangerAppen = true; skrivStartkonto(); } });
function createWindow(incognito, fran) {
  if (incognito && barnNagonstans()) {   // barnläge: inget inkognito (föräldern ska se historiken)
    try { const fw = BrowserWindow.getFocusedWindow(); const c = fw && wins.get(fw.webContents.id); if (c) sendTo(c, 'toast', T('Inkognito finns inte i barnläge.')); } catch {}
    return null;
  }
  const win = new BrowserWindow({
    icon: path.join(__dirname, 'build', 'icon.png'),
    width: 1280, height: 820, minWidth: 900, minHeight: 600,
    backgroundColor: incognito ? '#0a0512' : '#0e2a47',
    title: incognito ? T('Säkerkoll – Inkognito') : 'Säkerkoll',
    // Som Brave/Chrome: ingen egen titelrad – flikarna ligger i samma rad som fönsterknapparna.
    // macOS: trafikljusen ritas av systemet uppe till vänster (skalet lämnar plats). Windows/Linux:
    // Electrons Window Controls Overlay ritar minimera/maximera/stäng uppe till höger i flikraden.
    // Som Brave/Chrome: ingen systemtitelrad. Mac: trafikljusen ritas av systemet uppe till
    // vänster. Windows/Linux: ramlöst fönster – skalet ritar minimera/maximera/stäng själv
    // längst till höger i flikraden (#winctl) och pratar med oss via win:minimize/toggle-max/close.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 14 }, fullscreenable: false }   // gröna knappen = maximera (zoom), inte helskärm; helskärm bara via F11/sidan (setFull slår på det tillfälligt)
      : { frame: false }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  const id = win.webContents.id;
  const ctx = makeCtx(win, incognito);
  // Nytt fönster får samma konto som fönstret det öppnades från (ett barn kan inte öppna ett fönster som förälder)
  ctx.acctKey = barnLasNyckel() || (fran && fran.acctKey !== undefined ? fran.acctKey : senasteKonto);   // barnlås: alltid barnets konto
  wins.set(id, ctx);
  // Skalet (file://, full IPC) får aldrig navigera bort eller öppna fönster – inte ens om någon lyckas
  // injicera HTML i det (t.ex. <meta http-equiv=refresh>). Bara omladdning av skalet självt släpps igenom.
  const skalSokvag = require('url').pathToFileURL(path.join(__dirname, 'ui', 'shell.html')).pathname;
  win.webContents.on('will-navigate', (ev, url) => {
    try { const u = new URL((ev && ev.url) || url); if (u.protocol === 'file:' && u.pathname === skalSokvag) return; } catch {}
    ev.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'ui', 'shell.html'), incognito ? { query: { incognito: '1' } } : {});
  // Startades Säkerkoll med en länk (t.ex. som standardwebbläsare)? Öppna den när skalet laddat.
  win.webContents.once('did-finish-load', () => {
    if (pendingUrl && !incognito) { sendTo(ctx, 'open-new-tab', pendingUrl); pendingUrl = null; }
  });
  win.on('resize', () => sendTo(ctx, 'window-resized'));
  win.on('maximize', () => sendTo(ctx, 'win-maximized', true));
  win.on('unmaximize', () => sendTo(ctx, 'win-maximized', false));
  win.on('enter-full-screen', () => applyBounds(ctx));   // räkna om vy-bounds när övergången är klar (rätt storlek)
  win.on('blur', () => { ctx._blurAt = Date.now(); });
  // Electron på Wayland ritar fönsterram och skugga själv (CSD). När fönstret
  // blir inaktivt ritas skuggan tunnare, och Chromium krymper då felaktigt
  // själva innehållsytan (electron/electron#48588). Ett maximerat fönster
  // blev 1372x912 på en 1920x1080-skärm i samma ögonblick som fokus gick till
  // den andra skärmen (Cetto 2026-09-04, ADRAZE_WIN_DEBUG-logg). Vakten: är
  // fönstret maximerat men mindre än det BRUKAR bli maximerat på just den
  // skärmen, sätt tillbaka storleken.
  //
  // "Brukar bli" mäts på fönstret självt — vi frågar INTE efter skärmens
  // arbetsyta. Electron på Wayland känner nämligen inte till panelen (Dash to
  // Panel sitter bara på primärskärmen) utan rapporterar workArea == hela
  // skärmen för alla skärmar. Den gamla vakten jämförde mot den, tyckte att ett
  // korrekt maximerat 1920x1034-fönster hade krympt, växte det till 1920x1080,
  // fick det tillbakaklämt av kompositören, slog till igen — och fönstret
  // skakade i all oändlighet, men bara på skärmen med panel (Cetto 2026-09-20).
  // Därför två ändringar: lär av fönstret, och ge upp efter några försök i
  // stället för att stå och bråka med kompositören.
  const REGROW_MAX = 3;
  const maxReal = new Map();                 // skärm-id -> {width,height} = maximerat på riktigt
  const dispId = (b) => { try { return screen.getDisplayMatching(b).id; } catch { return -1; } };
  // Lär bara av ett fönster som HAR fokus: CSD-krympningen slår till vid blur,
  // och den storleken får aldrig bli den vi minns som "maximerat".
  const learnMax = () => {
    try {
      if (win.isDestroyed() || !win.isMaximized() || win.isFullScreen() || !win.isFocused()) return;
      const b = win.getBounds();
      const id = dispId(b), prev = maxReal.get(id);
      if (prev && b.width <= prev.width && b.height <= prev.height) return;
      maxReal.set(id, { width: Math.max(b.width, prev ? prev.width : 0), height: Math.max(b.height, prev ? prev.height : 0) });
    } catch {}
  };
  win.on('maximize', () => { ctx._regrowTries = 0; setTimeout(learnMax, 250); });
  win.on('unmaximize', () => { ctx._regrowTries = 0; });
  win.once('show', () => setTimeout(learnMax, 600));   // startade redan maximerat: ingen maximize-händelse
  win.on('resize', () => {
    try {
      if (!win.isMaximized() || win.isFullScreen()) return;
      const b = win.getBounds();
      const known = maxReal.get(dispId(b));
      if (!known) { setTimeout(learnMax, 250); return; }   // vet inte än: mät först, väx aldrig på gissning
      if (b.width >= known.width - 4 && b.height >= known.height - 4) { learnMax(); return; }
      if (ctx._regrow) return;
      if ((ctx._regrowTries || 0) >= REGROW_MAX) return;    // kompositören vann: sluta bråka
      ctx._regrowTries = (ctx._regrowTries || 0) + 1;
      ctx._regrow = setTimeout(() => {
        ctx._regrow = null;
        try {
          if (win.isDestroyed() || !win.isMaximized()) return;
          const nb = win.getBounds();
          if (nb.width >= known.width - 4 && nb.height >= known.height - 4) return;
          win.setSize(known.width, known.height);
          setTimeout(() => {
            try {
              if (win.isDestroyed() || !win.isMaximized()) return;
              const b2 = win.getBounds();
              if (b2.width >= known.width - 4 && b2.height >= known.height - 4) return;
              // Sista försöket bet inte heller: acceptera kompositörens mått som
              // det nya "maximerat" i stället för att fortsätta kasta om fönstret.
              if ((ctx._regrowTries || 0) >= REGROW_MAX) { maxReal.set(dispId(b2), { width: b2.width, height: b2.height }); return; }
              win.unmaximize(); win.maximize();
            } catch {}
          }, 150);
        } catch {}
      }, 40);
    } catch {}
  });
  // Tillfällig felsökning (ADRAZE_WIN_DEBUG=1): logga fönstrets läge vid varje händelse.
  if (process.env.ADRAZE_WIN_DEBUG) {
    const fs = require('fs'); const os = require('os');
    const logf = path.join(os.homedir(), '.config', 'AdRaze', 'win-debug.log');
    const log = (ev) => { try { const b = win.getBounds(); fs.appendFileSync(logf, `${new Date().toISOString()} ${ev} bounds=${b.x},${b.y} ${b.width}x${b.height} max=${win.isMaximized()} full=${win.isFullScreen()} focus=${win.isFocused()} htmlFull=${!!ctx.htmlFull} wanted=${!!ctx.fullWanted}\n`); } catch {} };
    for (const ev of ['blur', 'focus', 'resize', 'resized', 'move', 'moved', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'minimize', 'restore', 'show', 'hide']) win.on(ev, () => log(ev));
    log('start');
    if (process.env.ADRAZE_WIN_DEBUG_MAX) setTimeout(() => { try { win.maximize(); } catch {} }, 2500);
  }
  win.on('leave-full-screen', () => {
    applyBounds(ctx);
    if (process.platform === 'darwin' && !ctx.fullWanted) { try { win.setFullScreenable(false); } catch {} }   // tillbaka: gröna knappen maximerar
    // Begärde ingen det här (F11/meny/sidan sätter fullWanted=false först) och
    // fönstret är utan fokus, så är det skrivbordet som tog helskärmen. Ta
    // tillbaka den. Fördröjningen låter kompositorns konfiguration landa.
    if (ctx.fullWanted && (!win.isFocused() || Date.now() - (ctx._blurAt || 0) < 1500)) {
      setTimeout(() => { try { if (ctx.fullWanted && !win.isDestroyed() && !win.isFullScreen()) win.setFullScreen(true); } catch {} }, 80);
    }
  });
  // Bekräfta innan man stänger ett fönster med flera flikar (Brave-likt). Skalet
  // avgör om dialogen behövs (det vet flik-antalet) och kallar win:do-close när OK.
  win.on('close', (e) => {
    if (ctx.forceClose) return;                    // redan bekräftat → stäng på riktigt
    e.preventDefault();
    if (win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('confirm-close');
      // Skalet svarar direkt (win:close-ack) när det fått frågan. Kommer inget svar – skalet laddas, laddas om eller har
      // hängt sig – stängs fönstret ändå. Förr väntade det för evigt, och hela Säkerkoll blev hängande vid avstängning.
      clearTimeout(ctx._stangVakt);
      ctx._stangVakt = setTimeout(() => { if (!win.isDestroyed() && !ctx.forceClose) { ctx.forceClose = true; try { win.close(); } catch {} } }, 2500);
    } else { ctx.forceClose = true; win.destroy(); }
  });
  win.on('closed', () => {
    ctx.views.forEach((v) => { try { v.webContents.close(); } catch {} });
    ctx.views.clear();
    if (ctx.kryptoView) { try { ctx.kryptoView.webContents.close(); } catch {} ctx.kryptoView = null; }
    closeNotis(ctx);
    chattDestroy(ctx);
    wins.delete(id);
    if (!stangerAppen) skrivStartkonto();   // ett fönster stängdes: startkontot räknas om bland de som är kvar
  });
  win.on('focus', () => { ctx.fokusTid = Date.now(); skrivStartkonto(); });
  return win;
}

/* ── Standardwebbläsare ──
   Registrerar Säkerkoll som hanterare för http/https så att länkar från andra
   program (mejl, chatt, PDF:er) öppnas här. Linux styrs av en .desktop-fil +
   xdg-settings; Windows 10/11 tillåter inte att program sätter sig själva som
   standard, så där öppnas systemets val med Säkerkoll registrerad som alternativ. */
const DESKTOP_ID = 'adraze-browser.desktop';

function urlFromArgv(argv) {
  return (argv || []).find((s) => /^https?:\/\//i.test(String(s))) || null;
}
let pendingUrl = urlFromArgv(process.argv);

// Öppna en länk som kom utifrån (OS:et) i en ny flik i ett vanligt fönster.
function openExternalLink(url) {
  if (!/^https?:\/\//i.test(String(url))) return;
  const ctx = [...wins.values()].find((c) => !c.incognito) || [...wins.values()][0];
  if (!ctx) { pendingUrl = url; return; }
  if (ctx.win.isMinimized()) ctx.win.restore();
  ctx.win.focus();
  sendTo(ctx, 'open-new-tab', url);
}

function xdg(args) {
  return new Promise((res) => {
    try { execFile(args[0], args.slice(1), (err, out) => res(err ? null : String(out || '').trim())); }
    catch { res(null); }
  });
}

/* Chromiums sandlåda på Linux bygger på user namespaces. Den stängs bara av där systemet inte
 * tillåter dem: äldre Debian (unprivileged_userns_clone=0) och Ubuntu 24.04+ (AppArmor) utan
 * Säkerkolls regel i /etc/apparmor.d/adraze (installeraren lägger dit den, som Chrome/Brave gör). */
function lasSysctl(f, std) { try { return fs.readFileSync('/proc/sys/' + f, 'utf8').trim(); } catch { return std; } }
function sandladeFlagga() {
  if (process.platform !== 'linux') return '';
  if (lasSysctl('kernel/unprivileged_userns_clone', '1') === '0' || lasSysctl('user/max_user_namespaces', '1') === '0') return '--no-sandbox';
  if (lasSysctl('kernel/apparmor_restrict_unprivileged_userns', '0') === '1' && !fs.existsSync('/etc/apparmor.d/adraze')) return '--no-sandbox';
  return '';
}
// Samma beslut i skalskript (installer + startfilen ~/.local/bin/adraze)
const WRAPPER_KOLL = [
  'FLAGGA=""',
  'if [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = "0" ] || [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)" = "0" ]; then FLAGGA="--no-sandbox"',
  'elif [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ] && [ ! -e /etc/apparmor.d/adraze ]; then FLAGGA="--no-sandbox"; fi',
];
// Installerarens startfil ~/.local/bin/adraze hålls i nyaste form (äldre stängde alltid av
// sandlådan, och ingen rensade CHROME_DESKTOP – se build/afterPack.js)
function wrapperText(appimage) {
  return ['#!/bin/sh', '# Säkerkoll i Chromiums sandlåda när systemet tillåter den (annars utan)',
    'unset CHROME_DESKTOP   # ärvd från andra Electron-appar får castlabs-Electron att krascha vid start',
    ...WRAPPER_KOLL, `exec "${appimage}" $FLAGGA "$@"`, ''].join('\n');
}
function lagaWrapper() {
  if (process.platform !== 'linux') return;
  const fil = path.join(app.getPath('home'), '.local', 'bin', 'adraze');
  try {
    const gammal = fs.readFileSync(fil, 'utf8');
    const m = /^exec "([^"]+)" (?:--no-sandbox|\$FLAGGA) "\$@"$/m.exec(gammal);
    if (!m) return;                                  // inte vår fil – rör inte
    const ny = wrapperText(m[1]);
    if (ny === gammal) return;
    fs.writeFileSync(fil, ny, { mode: 0o755 });
    console.log('[startfil] uppdaterad');
  } catch {}
}

/* Omstart efter uppdatering. electron-updater startar annars den nya versionen MEDAN den här
 * fortfarande lever och med den här processens miljö: den nya förlorar enkelinstans-låset och
 * stänger sig (ingen Säkerkoll kommer tillbaka), och CHROME_DESKTOP + den gamla AppImage-monteringens
 * sökvägar följer med. I stället: ett litet skript väntar tills den här processen är helt borta
 * och startar sedan Säkerkoll med ren miljö, via startfilen om den finns. */
function renMiljo() {
  const env = { ...process.env };
  for (const k of ['CHROME_DESKTOP', 'APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'APPIMAGE_SILENT_INSTALL', 'APPIMAGE_EXIT_AFTER_INSTALL',
    'GSETTINGS_SCHEMA_DIR', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[k];
  const montering = process.env.APPDIR;                 // AppRun lade sin monteringsmapp först i sökvägarna
  if (montering) for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS']) {
    if (env[k] != null) env[k] = env[k].split(':').filter((p) => p && !p.startsWith(montering)).join(':');
  }
  if (!env.LD_LIBRARY_PATH) delete env.LD_LIBRARY_PATH;
  return env;
}
function startaOmEfterAvslut() {
  const wrapper = path.join(app.getPath('home'), '.local', 'bin', 'adraze');
  const appimage = process.env.APPIMAGE;
  const mal = fs.existsSync(wrapper) ? [wrapper] : appimage ? [appimage, ...(sandladeFlagga() ? ['--no-sandbox'] : [])] : null;
  if (!mal) return false;
  // Chromium lämnar fd:er öppna utan CLOEXEC (v8-snapshot från AppImage-monteringen, devtools-uttag,
  // pipes). Ärvs de håller den nya versionen den gamla monteringen upptagen, och då blir den gamla
  // AppImage-processen och den raderade filen kvar tills Säkerkoll stängs. Stäng allt utom 0–2 först.
  // Vänta (högst 30 s) tills den här processen är borta, starta sedan
  const stang = 'for f in /proc/$$/fd/*; do n=${f##*/}; [ "$n" -gt 2 ] && eval "exec $n>&-"; done 2>/dev/null; ';
  const skript = stang + 'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 300 ]; do sleep 0.1; i=$((i+1)); done; shift; exec "$@"';
  const skal = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';   // dash klarar bara fd 0–9 i exec n>&-
  try {
    spawn(skal, ['-c', skript, 'adraze-omstart', String(process.pid), ...mal], { detached: true, stdio: 'ignore', env: renMiljo(), cwd: app.getPath('home') }).unref();
    return true;
  } catch (e) { console.warn('[omstart]', String(e)); return false; }
}

function desktopEntry(icon) {
  // Föredra installerarens wrapper ~/.local/bin/adraze (väljer sandlåda och
  // överlever uppdateringar). AppImage: peka på .AppImage-filen (mount-sökvägen
  // försvinner vid avslut). OBS: inga citattecken runt sökvägen — xdg-settings
  // parser av Exec tål dem inte.
  const wrapper = path.join(app.getPath('home'), '.local', 'bin', 'adraze');
  const exec = fs.existsSync(wrapper) ? wrapper
    : process.env.APPIMAGE ? `env -u CHROME_DESKTOP ${process.env.APPIMAGE} ${sandladeFlagga()}`.trim()
    : app.isPackaged ? process.execPath
    : `${process.execPath} ${__dirname} ${sandladeFlagga()}`.trim();
  return [
    '[Desktop Entry]',
    'Name=Säkerkoll',
    'GenericName=Webbläsare',
    'Comment=Webbläsaren som stoppar reklamen innan den laddas',
    `Exec=${exec} %U`,
    `Icon=${icon}`,
    'Type=Application',
    'Terminal=false',
    'StartupNotify=true',
    'Categories=Network;WebBrowser;',
    'MimeType=text/html;application/xhtml+xml;x-scheme-handler/http;x-scheme-handler/https;',
    'StartupWMClass=AdRaze',
  ].join('\n') + '\n';
}

/* Programmenyn på Linux: installeraren (install.sh) skrev adraze-browser.desktop med Name=AdRaze och en egen ikonfil.
 * Filens id och sökvägar är kvar (standardwebbläsaren pekar på id:t), bara namnet och ikonens bild byts, en gång.
 * Bara i den installerade appen (inte i tester eller dev, som annars skulle skriva om datorns riktiga meny). */
function brandaDesktopFil() {
  if (process.platform !== 'linux' || !app.isPackaged || process.env.ADRAZE_NO_UPDATES) return;
  try {
    const data = process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share');
    const fil = path.join(data, 'applications', DESKTOP_ID);
    if (!fs.existsSync(fil)) return;
    const text = fs.readFileSync(fil, 'utf8');
    if (!/^Name=AdRaze\s*$/m.test(text)) return;
    fs.writeFileSync(fil, text.replace(/^Name=AdRaze\s*$/m, 'Name=Säkerkoll'));
    const ikon = (/^Icon=(.+)$/m.exec(text) || [])[1];
    if (ikon && ikon.startsWith(path.join(data, 'icons') + path.sep) && /adraze\.png$/.test(ikon) && fs.existsSync(ikon)) {
      fs.writeFileSync(ikon, fs.readFileSync(path.join(__dirname, 'ui', 'ikon-512.png')));
    }
    xdg(['update-desktop-database', path.dirname(fil)]).catch(() => {});
  } catch {}
}

async function setDefaultBrowserLinux() {
  const home = app.getPath('home');
  const appsDir = path.join(home, '.local', 'share', 'applications');
  let icon = path.join(__dirname, 'ui', 'ikon-512.png');   // build/ följer inte med i paketet
  try {
    const iconDir = path.join(home, '.local', 'share', 'icons');
    fs.mkdirSync(iconDir, { recursive: true });
    const dst = path.join(iconDir, 'adraze.png');
    fs.writeFileSync(dst, fs.readFileSync(icon)); icon = dst;   // copyFileSync klarar inte asar-sökvägar
  } catch {}
  fs.mkdirSync(appsDir, { recursive: true });
  fs.writeFileSync(path.join(appsDir, DESKTOP_ID), desktopEntry(icon));
  await xdg(['update-desktop-database', appsDir]);
  await xdg(['xdg-settings', 'set', 'default-web-browser', DESKTOP_ID]);
  // xdg-settings räcker inte på alla skrivbord — sätt mime-defaulterna direkt också.
  await xdg(['xdg-mime', 'default', DESKTOP_ID, 'x-scheme-handler/http', 'x-scheme-handler/https', 'text/html']);
  return isDefaultBrowserLinux();
}

async function isDefaultBrowserLinux() {
  if ((await xdg(['xdg-settings', 'get', 'default-web-browser'])) === DESKTOP_ID) return true;
  return (await xdg(['xdg-mime', 'query', 'default', 'x-scheme-handler/http'])) === DESKTOP_ID;
}

function registerProtocolClient() {
  for (const p of ['http', 'https']) {
    if (app.isPackaged) app.setAsDefaultProtocolClient(p);
    else app.setAsDefaultProtocolClient(p, process.execPath, [__dirname, ...(sandladeFlagga() ? ['--no-sandbox'] : [])]);
  }
}

ipcMain.handle('defaultbrowser:state', async () => {
  try {
    if (process.platform === 'linux') {
      return { default: await isDefaultBrowserLinux() };
    }
    return { default: app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https') };
  } catch { return { default: false }; }
});

ipcMain.handle('defaultbrowser:set', async () => {
  try {
    if (process.platform === 'linux') {
      const ok = await setDefaultBrowserLinux();
      return { ok };
    }
    registerProtocolClient();
    if (process.platform === 'win32' && !app.isDefaultProtocolClient('http')) {
      shell.openExternal('ms-settings:defaultapps');
      return { ok: false, manual: true };
    }
    return { ok: app.isDefaultProtocolClient('http') };
  } catch { return { ok: false }; }
});

// macOS skickar länkar hit i stället för via argv.
app.on('open-url', (e, url) => { e.preventDefault(); openExternalLink(url); });

// Startad av electron-updater i en äldre Säkerkoll (0.1.38 och tidigare startar den nya versionen
// innan de själva stängt): vänta tyst tills den gamla processen som håller låset är borta, annars
// förlorar vi låset och stänger oss – och ingen Säkerkoll kommer tillbaka efter uppdateringen.
function vantaPaGammalInstans() {
  try {
    const lank = fs.readlinkSync(path.join(app.getPath('userData'), 'SingletonLock'));   // "värd-pid"
    const pid = parseInt(String(lank).split('-').pop(), 10);
    if (!pid || pid === process.pid) return;
    const vila = new Int32Array(new SharedArrayBuffer(4));
    const slut = Date.now() + 20000;
    while (Date.now() < slut) {
      try { process.kill(pid, 0); } catch { return; }      // borta
      Atomics.wait(vila, 0, 0, 100);
    }
  } catch {}
}
if (process.platform === 'linux' && process.env.APPIMAGE_SILENT_INSTALL === 'true') {
  vantaPaGammalInstans();
  delete process.env.APPIMAGE_SILENT_INSTALL;
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const url = urlFromArgv(argv);
    if (url) { openExternalLink(url); return; }
    const all = BrowserWindow.getAllWindows();
    if (all.length) { const w = all[all.length - 1]; if (w.isMinimized()) w.restore(); w.focus(); }
  });
}

app.whenReady().then(async () => {
  lagaWrapper();
  console.log('[sandlåda]', app.commandLine.hasSwitch('no-sandbox') ? 'AV (systemet tillåter den inte)' : 'på');
  // [widevine-init] Widevine DRM (Netflix/Spotify/HBO m.fl.). castlabs-Electron laddar CDM:en vid start.
  try {
    if (components && components.whenReady) {
      // Vänta högst några sekunder: svarar inte nedladdningen av Widevine (ny profil, ingen kontakt med servern)
      // ska fönstret öppnas ändå. Widevine blir klart i bakgrunden och fungerar då utan omstart av appen.
      const klar = components.whenReady().then(() => true, (e) => { console.error('[widevine] init misslyckades:', e && e.message); return true; });
      const iTid = await Promise.race([klar, new Promise((r) => setTimeout(() => r(false), 6000))]);
      if (iTid) console.log('[widevine]', components.status && JSON.stringify(components.status()));
      else { console.log('[widevine] inte klart efter 6 s, startar ändå'); klar.then(() => console.log('[widevine] klart i efterhand', components.status && JSON.stringify(components.status()))); }
    }
  } catch (e) { console.error('[widevine] init misslyckades:', e && e.message); }
  setInterval(sweepIdleTabs, DISCARD_SWEEP_MS).unref();   // kasta lediga bakgrundsflikar löpande
  // Presentera oss som vanlig Chrome — annars ser sajter (t.ex. Google) "Electron"
  // + appnamnet i user-agent och tror att det är en bot ("unusual traffic").
  try {
    app.userAgentFallback = app.userAgentFallback
      .replace(new RegExp(' ' + app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/\\S+', 'i'), '')
      .replace(/ sakerkoll-browser\/\S+/i, '')
      .replace(/ Electron\/\S+/i, '');
    session.defaultSession.setUserAgent(app.userAgentFallback);
  } catch {}
  applyClientHints(session.defaultSession);
  webb.setup({ arBarn: () => barnNagonstans() }); webb.applyDns();   // barnläge: inga behörigheter/skydd ändras via Integritet
  webb.extraSessioner = () => (KONTO_PER_FONSTER ? allaKontoSessioner().slice(1) : []);
  importera.setup({
    T,
    kakSession: (e) => { if (!KONTO_PER_FONSTER) return null; try { const ctx = ctxFor(e); return kontoSession(ctx && ctx.acctKey !== undefined ? ctx.acctKey : senasteKonto); } catch { return null; } },
    installeraTillagg: (id) => tillagg.installera(id),
    // Spara importerade lösenord i det aktiva valvet (samma avdubbling som pw:save)
    sparaLosen: (lista) => {
      const l = loadPw(); let antal = 0;
      for (const c of lista) {
        if (!c.origin || !c.password) continue;
        if (l.find((p) => p.never && p.origin === c.origin)) continue;
        const i = l.findIndex((p) => p.origin === c.origin && p.username === (c.username || ''));
        const rec = { origin: c.origin, username: c.username || '', password: c.password, autofill: true };
        if (i >= 0) l[i] = { ...l[i], ...rec }; else l.unshift({ id: 'p' + Date.now() + Math.floor(Math.random() * 1e6), ...rec });
        antal++;
      }
      savePwList(l); return antal;
    },
  });
  tillagg.setup();
  tillagg.laddaSparade().catch(() => {});
  webb.installPermissions(session.defaultSession, false);
  installAdblockOn(session.defaultSession);
  trackDownloads(session.defaultSession);
  // Kakorna skrivs till disk strax efter varje ändring (inte bara med jämna mellanrum) – en inloggning ska finnas kvar efter omstart
  try { let ft = null; session.defaultSession.cookies.on('changed', () => { clearTimeout(ft); ft = setTimeout(() => { try { session.defaultSession.cookies.flushStore(); } catch {} }, 1500); }); } catch {}
  migrateGoogleCookieFix();
  brandaDesktopFil();
  // Kakvalv i gammal klartext (före 0.1.86) skrivs om krypterade direkt vid start – inte först när kontot loggar in igen
  try { for (const f of fs.readdirSync(COOKIE_DIR)) if (/^ck-[0-9a-f]+\.json$/.test(f)) { try { lasKakvalv(path.join(COOKIE_DIR, f)); } catch {} } } catch {}
  // Ingen OS-menyrad (File/Edit/View…) i fönstret — webbläsaren har sin egen ≡-meny.
  // På macOS behålls en riktig meny (systemets menyrad + Cmd+C/V/A m.m.).
  try {
    if (process.platform === 'darwin') {
      // Som rollen 'viewMenu', men utvecklarverktygen (skalets!) går inte att öppna i barnläge
      const visa = { label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' },
        { label: 'Toggle Developer Tools', accelerator: 'Alt+Command+I', click: (_m, w) => { if (!barnNagonstans() && w) try { w.webContents.toggleDevTools(); } catch {} } },
        { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] };
      // Appmenyn byggs med egna etiketter: rollens standard tar namnet ur app.name, som är 'AdRaze' (datamappen, byts aldrig)
      try { app.setAboutPanelOptions({ applicationName: 'Säkerkoll', applicationVersion: app.getVersion() }); } catch {}
      const appMeny = { label: 'Säkerkoll', submenu: [{ role: 'about', label: T('Om Säkerkoll') }, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
        { role: 'hide', label: T('Göm Säkerkoll') }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit', label: T('Avsluta Säkerkoll') }] };
      Menu.setApplicationMenu(Menu.buildFromTemplate([appMeny, { role: 'editMenu' }, visa, { role: 'windowMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
  } catch {}
  try { await flyttaVidLagesbyte(); } catch {}
  try { await fyllKontoSession(senasteKonto); } catch {}   // första fönstrets konto har sina kakor innan flikarna laddar
  createWindow(false);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(false); });
  startAutoUpdate();
});

// Auto-uppdatering (Linux/AppImage): hämtar nya versioner i bakgrunden och
// installerar dem nästa gång Säkerkoll startas om — ingen ominstallation för hand.
function semverGt(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
}
// macOS kan inte tyst-uppdatera osignerad (Squirrel kräver signering) → notifiera i stället.
function checkMacUpdate() {
  const f = globalThis.fetch;
  if (!f) return;
  let toasted = '';                     // en notis per version – aldrig samma tjat varje koll
  const ping = () => f('https://api.github.com/repos/northcrafto/adraze-dl/releases/latest', { headers: { 'User-Agent': 'AdRaze' } })
    .then((r) => r.json())
    .then((j) => {
      const latest = ((j && j.tag_name) || '').replace(/^v/, '');
      if (latest && semverGt(latest, app.getVersion()) && latest !== toasted) {
        toasted = latest;
        broadcast('toast', T('En ny version finns ({v}) — ladda ner på {x}', { v: latest, x: 'GitHub' }));
      }
    }).catch(() => {});
  setTimeout(ping, 6000);
  setInterval(ping, 30 * 60 * 1000);
}

function startAutoUpdate() {
  // releaser i northcrafto/adraze-dl
  if (process.env.ADRAZE_NO_UPDATES) return;
  if (process.windowsStore) return;               // Microsoft Store sköter uppdateringarna själv
  // mac: signerad + notariserad sedan 0.1.76 → samma automatiska uppdatering (zip + latest-mac.yml).
  // Utan electron-updater (osignerat dev-bygge) blir det bara en notis.
  if (process.platform === 'darwin' && !autoUpdater) { checkMacUpdate(); return; }
  if (!autoUpdater) return;
  const log = (m) => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), new Date().toISOString().slice(0, 19) + ' ' + m + '\n'); } catch {} };
  try {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false;     // aldrig tyst byte vid stängning – bara via "Starta om & uppdatera"-notisen
    autoUpdater.on('checking-for-update', () => log('checking @ ' + app.getVersion()));
    autoUpdater.on('update-available', (i) => log('available ' + (i && i.version)));
    autoUpdater.on('update-not-available', (i) => log('up-to-date ' + (i && i.version)));
    autoUpdater.on('update-downloaded', (info) => {
      const v = (info && info.version) || '';
      log('downloaded ' + v);
      if (v && v === updDownloaded) return;     // samma fil igen (cache-träff vid omkoll) – tyst
      updDownloaded = v;
      broadcast('update-ready', v);
    });
    autoUpdater.on('error', (e) => { log('error ' + (e && e.message)); if (updInstallTried && /filepath|not downloaded|no update/i.test(String(e && e.message))) installRetry(); });
    runUpdateCheck = () => { try { return autoUpdater.checkForUpdates().catch(() => null); } catch { return Promise.resolve(null); } };
    setTimeout(runUpdateCheck, 5000);
    setTimeout(runUpdateCheck, 3 * 60 * 1000);   // en version släppt precis före start syns inte direkt i GitHubs flöde
    setInterval(runUpdateCheck, 10 * 60 * 1000);
    // …och när fönstret får fokus igen (högst var 10:e minut) – så att notisen alltid
    // pekar på den senaste släppta versionen, inte den som råkade vara ny vid start.
    let lastFocusCheck = 0;
    app.on('browser-window-focus', () => { const n = Date.now(); if (n - lastFocusCheck > 3 * 60 * 1000) { lastFocusCheck = n; runUpdateCheck(); } });
  } catch {}
}
// Användaren tryckte "Starta om & uppdatera" i banner → installera den hämtade uppdateringen nu.
// Färsk koll först: har en ännu nyare version släppts sedan filen hämtades? Då tas den
// i stället, så att man aldrig startar om till en redan gammal version.
let updDownloaded = '';
let updInstalling = false;
let updInstallTried = false, updRetried = false;
let runUpdateCheck = () => Promise.resolve(null);
ipcMain.on('update:install', async () => {
  if (!autoUpdater || updInstalling) return;
  updInstalling = true;
  try {
    const res = await Promise.race([runUpdateCheck(), new Promise((r) => setTimeout(() => r(null), 8000))]);
    const v = res && res.updateInfo && res.updateInfo.version;
    if (v && res.downloadPromise && (!updDownloaded || semverGt(v, updDownloaded))) {
      if (updDownloaded) broadcast('toast', T('Hämtar nyaste versionen ({v})…', { v }));
      await res.downloadPromise;                 // update-downloaded → updDownloaded = v
    }
  } catch {}
  updInstalling = false;
  // Linux/AppImage: electron-updater byter bara filen; vi startar om själva (startaOmEfterAvslut)
  const egenOmstart = process.platform === 'linux' && !!process.env.APPIMAGE;
  if (egenOmstart) {
    autoUpdater.autoRunAppAfterInstall = false;
    // Sänds först när filen verkligen är bytt (precis innan electron-updater stänger appen)
    try { require('electron').autoUpdater.once('before-quit-for-update', () => startaOmEfterAvslut()); } catch {}
  }
  updInstallTried = true;
  try { autoUpdater.quitAndInstall(false, true); } catch { installRetry(); }
  // Inget hände (filen saknades och inget fel kom)? Hämta igen och installera.
  let stanger = false; app.once('before-quit', () => { stanger = true; });
  setTimeout(() => { if (!updRetried && !stanger) installRetry(); }, 6000);
});
// Den hämtade filen fanns inte längre (en ny koll började hämta om den) → hämta klart och installera,
// i stället för att bara starta om till samma gamla version.
async function installRetry() {
  if (updRetried || !autoUpdater) return;
  updRetried = true;
  broadcast('toast', T('Hämtar uppdateringen…'));
  try {
    const r = await autoUpdater.checkForUpdates();
    if (r && r.downloadPromise) await r.downloadPromise;
    autoUpdater.quitAndInstall(false, true);
  } catch { broadcast('toast', T('Uppdateringen kunde inte installeras. Försök igen om en stund.')); updRetried = false; updInstallTried = false; }
}
// Inställningarnas "Programuppdatering": din version, den senaste på GitHub och om den redan är hämtad.
let updLatest = { v: '', notes: '', date: '', at: 0 };
async function latestRelease(force) {
  if (!force && Date.now() - updLatest.at < 5 * 60 * 1000 && updLatest.v) return updLatest;
  try {
    const r = await fetch('https://api.github.com/repos/northcrafto/adraze-dl/releases/latest', { headers: { 'User-Agent': 'AdRaze' }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const v = ((j && j.tag_name) || '').replace(/^v/, '');
    if (v) updLatest = { v, notes: String(j.body || '').slice(0, 600), date: j.published_at || '', at: Date.now() };
  } catch {}
  return updLatest;
}
ipcMain.handle('update:status', async (_e, force) => {
  if (force) { try { await Promise.race([runUpdateCheck(), new Promise((r) => setTimeout(r, 8000))]); } catch {} }
  const l = await latestRelease(!!force);
  const current = app.getVersion();
  return {
    current, latest: (l.v && semverGt(l.v, current)) ? l.v : current, notes: (l.v && !semverGt(current, l.v)) ? l.notes : '', date: l.date,   // en förhandsinstallerad version (nyare än den publicerade) visas som senaste
    available: !!(l.v && semverGt(l.v, current)),
    ready: !!(updDownloaded && semverGt(updDownloaded, current)), readyVersion: updDownloaded,
    auto: !!autoUpdater && !process.env.ADRAZE_NO_UPDATES,
  };
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
