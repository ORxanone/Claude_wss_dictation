#!/usr/bin/env node
/*
 * voice-dictate2 — Anthropic-in diktə sistemindən (Claude Code-la eyni endpoint)
 * istənilən yerdə istifadə: qısayol → danış → mətn kursora + clipboard-a.
 *
 * v2 (ayrıca layihə, v1 ilə yan-yana işləyir — adlar fərqlidir):
 *   - System tray ikonu (StatusNotifierItem): sol klik = başlat/dayandır, orta klik = ləğv
 *   - Səssizlik avto-dayandırma (silenceStopMs) + maksimum müddət (maxRecordMs)
 *   - check-endpoint: Claude Code yenilənəndə protokolun dəyişib-dəyişmədiyini yoxlayır
 *   - User-Agent versiyası quraşdırılmış Claude Code-dan avtomatik götürülür
 *   - ydotool socket-i env-dən asılı olmadan tapılır
 *
 * Protokol (Claude Code 2.1.322 bundle-ından çıxarıldı):
 *   wss://api.anthropic.com/api/ws/speech_to_text/voice_stream
 *     ?encoding=linear16&sample_rate=16000&channels=1
 *     &endpointing_ms=300&utterance_end_ms=1000&language=<xx>
 *     &use_conversation_engine=true
 *   Headers: Authorization: Bearer <claude.ai OAuth token>, x-app: cli
 *   Göndərilən: {"type":"KeepAlive"} (open + hər 5s),
 *               binary PCM s16le/16k/mono chunk-lar, {"type":"CloseStream"}
 *   Gələn: {"type":"TranscriptInterim"|"TranscriptText","data":...},
 *          {"type":"TranscriptEndpoint"}, {"type":"TranscriptError",...}
 *
 * Komandalar: start | stop | toggle | cancel | status | test <san> | check-endpoint | listen
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

// ---------- adlar (v1 ilə toqquşmasın) ----------
const APP = 'voice-dictate2';
const DBUS_NAME = 'org.local.VoiceDictate2';
const DBUS_PATH = '/org/local/VoiceDictate2';

const HOME = os.homedir();
const CFG_PATH = path.join(HOME, '.config', APP + '.json');
const CFG_FALLBACK = path.join(HOME, '.config', 'voice-dictate.json'); // v1 konfiqi
const CRED_PATH = path.join(HOME, '.claude', '.credentials.json');
const STATE_PATH = path.join(HOME, '.cache', APP + '.state.json');
const PASTE_LOG = path.join(HOME, '.cache', APP + '-paste.log');
const CLAUDE_VERSIONS = path.join(HOME, '.local', 'share', 'claude', 'versions');

const WS_BASE = 'wss://api.anthropic.com/api/ws/speech_to_text/voice_stream';
// Veb backend (claude.ai, abunəlik tələb etmir — pulsuz hesabla da işləyir):
const WEB_WS_BASE = 'wss://claude.ai/api/ws/speech_to_text/voice_stream';
const WEB_CRED_PATH = path.join(HOME, '.config', APP + '.web.json'); // {sessionKey, organizationUuid}
const WEB_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_SCOPE = 'user:profile user:inference user:sessions:claude_code ' +
  'user:mcp_servers user:file_upload user:plugins';
const KNOWN_GOOD_VERSION = '2.1.323'; // check-endpoint + kilid protokolu bu versiyada yoxlanılıb
const KEEPALIVE_MS = 5000;
const FINALIZE_TIMEOUT_MS = 6000;
const MIN_BYTES = 8000; // ~0.25 saniyə səs

const DEFAULTS = {
  language: 'tr',          // az server tərəfindən dəstəklənmir; tr azərbaycanca yaxşı yazır
  silenceStopMs: 15000,    // bu qədər səssizlikdən sonra avtomatik dayandır (0 = söndür)
  maxRecordMs: 120000,     // maksimum yazma müddəti
  silenceRms: 400,         // bu RMS-dən aşağı = səssizlik (s16, 0..32767)
  tray: true,              // system tray ikonu
  restoreClipboard: true,  // paste-dən sonra əvvəlki clipboard-u qaytar (transcript Super+V-də qalır)
  clientVersion: '',       // boş = Claude Code versiyası avtomatik
  backend: 'anthropic',    // 'anthropic' = Claude Code tokeni (Pro/Max) | 'web' = claude.ai cookie (pulsuz)
};

function cfg() {
  let user = {};
  for (const p of [CFG_PATH, CFG_FALLBACK]) {
    try { user = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch {}
  }
  return { ...DEFAULTS, ...user };
}
function log(...a) { console.log('[' + APP + ']', ...a); }

function notify(summary, body, urgent) {
  try {
    spawn('notify-send', ['-a', APP,
      ...(urgent ? ['-u', 'critical'] : ['-u', 'normal']),
      summary, body || ''], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}

// ---------- Claude Code versiyası ----------
function cmpVer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
function latestClaudeVersion() {
  try {
    const vs = fs.readdirSync(CLAUDE_VERSIONS).filter((v) => /^\d+(\.\d+)*$/.test(v));
    vs.sort(cmpVer);
    return vs[vs.length - 1] || null;
  } catch { return null; }
}
function userAgent() {
  const v = cfg().clientVersion || latestClaudeVersion() || KNOWN_GOOD_VERSION;
  return `claude-cli/${v} (external, cli)`;
}

// ---------- token ----------
// QAYDA: credentials faylının sahibi Claude Code-dur. Biz əsasən yalnız OXUYURUQ.
// Claude Code tokeni bitməsinə 5 dəq qalmış özü yeniləyir; biz yalnız token həqiqətən
// bitirsə (<30s) yeniləyirik və onda Claude Code-un ÖZ kilid protokoluna qoşuluruq
// (Claude Code 2.1.323 bundle-dan, PROJECT_MEMORY §3):
//   1) ~/.claude/.oauth_refresh.lock  2) <realpath ~/.claude>.lock   (proper-lockfile:
//      mkdir ilə alınır, mtime hər 5s yenilənir, 60s-dən köhnə = ölü)
//   3) kilid altında faylı yenidən oxu — token dəyişibsə, başqası yeniləyib → onu işlət
//   4) CAS yazma: fayldakı refreshToken hələ də bizim göndərdiyimizdirsə yaz
//   5) uğursuzluqda HEÇ NƏ silmə/dəyişmə (Claude Code invalid_grant-da tokenləri silir,
//      biz silmirik) — fayldakı tokenə qayıt
// Claude Code yenilənib kilid protokolu bundle-dan itibsə → yeniləmirik (fail-safe).
const REFRESH_IF_EXPIRES_WITHIN_MS = 30000;
const CC_LOCK_STALE_MS = 60000;
const CC_LOCK_UPDATE_MS = 5000;
const CC_LOCK_WAIT_MS = 20000;
const LOCKCHECK_CACHE = path.join(HOME, '.cache', APP + '.lockcheck.json');

function readOauth() {
  let last;
  for (let i = 0; i < 5; i++) { // Claude Code yazarkən oxuya bilərik — bir neçə cəhd
    try {
      const c = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
      const o = c.claudeAiOauth;
      if (!o || !o.accessToken) throw new Error('claude.ai token tapılmadı — Claude Code-da /login et');
      return { file: c, oauth: o };
    } catch (e) {
      last = e;
      if (e.code === 'ENOENT' || /token tapılmadı/.test(e.message)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw last;
}

function expOf(oauth) {
  return typeof oauth.expiresAt === 'number' ? oauth.expiresAt
    : (Date.parse(oauth.expiresAt) || 0);
}

// ---------- Claude Code bundle protokol yoxlaması ----------
// Claude Code yenilənəndə bundle-da bizim asılı olduğumuz sətirlərin hələ də olduğunu yoxlayır.
// group 'stt' = diktə protokolu, 'lock' = token yeniləmə/kilid protokolu.
const PROTOCOL_CHECKS = [
  ['stt', 'WS endpoint yolu', '/api/ws/speech_to_text/voice_stream'],
  ['stt', 'param endpointing_ms', 'endpointing_ms'],
  ['stt', 'param utterance_end_ms', 'utterance_end_ms'],
  ['stt', 'param use_conversation_engine', 'use_conversation_engine'],
  ['stt', 'mesaj KeepAlive', '{"type":"KeepAlive"}'],
  ['stt', 'mesaj CloseStream', '{"type":"CloseStream"}'],
  ['stt', 'mesaj TranscriptText', 'TranscriptText'],
  ['stt', 'mesaj TranscriptInterim', 'TranscriptInterim'],
  ['stt', 'mesaj TranscriptEndpoint', 'TranscriptEndpoint'],
  ['lock', 'OAuth token URL', 'platform.claude.com/v1/oauth/token'],
  ['lock', 'OAuth client_id', OAUTH_CLIENT_ID],
  ['lock', 'refresh grant', 'grant_type:"refresh_token"'],
  ['lock', 'credentials açarı', 'claudeAiOauth'],
  ['lock', 'Claude Code token kilidi', '.oauth_refresh.lock'],
  ['lock', 'kilid parametrləri', 'stale:60000,update:5000'],
];

// Nəticə: { version, ok, missing:[[group,label,needle]...] } və ya null (bundle yoxdur).
// Versiya+ölçü+mtime üzrə keşlənir — 342MB fayl hər versiya üçün yalnız bir dəfə oxunur.
function protocolCheck(version, { force = false } = {}) {
  const v = version || latestClaudeVersion();
  if (!v) return null;
  const file = path.join(CLAUDE_VERSIONS, v);
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `${v}:${st.size}:${st.mtimeMs}`;
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(LOCKCHECK_CACHE, 'utf8')); } catch {}
  if (!force && cache.results && cache.results[key]) return cache.results[key];
  let buf; try { buf = fs.readFileSync(file); } catch { return null; }
  const missing = PROTOCOL_CHECKS.filter(([, , n]) => buf.indexOf(n) === -1);
  const i = buf.indexOf('speech_to_text');
  const context = i === -1 ? '' : buf.subarray(Math.max(0, i - 120), i + 200)
    .toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  buf = null;
  const res = { version: v, ok: missing.length === 0, missing, context };
  cache.results = { [key]: res }; // yalnız son versiyanı saxla
  try { fs.writeFileSync(LOCKCHECK_CACHE, JSON.stringify(cache)); } catch {}
  return res;
}

function ccLockProtocolOk() {
  const r = protocolCheck();
  return !!r && !r.missing.some(([g]) => g === 'lock');
}

function ccLockPaths() {
  const dir = path.join(HOME, '.claude');
  let real = dir; try { real = fs.realpathSync(dir); } catch {}
  return [path.join(dir, '.oauth_refresh.lock'), real + '.lock'];
}

// proper-lockfile ilə uyğun kilid: mkdir; mövcuddursa və mtime 60s-dən köhnədirsə ölü sayılır
async function acquireDirLock(p, deadline) {
  for (;;) {
    try { fs.mkdirSync(p); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > CC_LOCK_STALE_MS) {
          fs.rmSync(p, { recursive: true, force: true }); continue;
        }
      } catch { continue; }
      if (Date.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000));
    }
  }
  const t = setInterval(() => { // sahib canlıdır — mtime-ı təzələ
    try { const now = new Date(); fs.utimesSync(p, now, now); } catch {}
  }, CC_LOCK_UPDATE_MS);
  return () => { clearInterval(t); try { fs.rmdirSync(p); } catch {} };
}

async function withClaudeCodeLock(fn) {
  const [primary, legacy] = ccLockPaths();
  const deadline = Date.now() + CC_LOCK_WAIT_MS;
  const rel1 = await acquireDirLock(primary, deadline);
  if (!rel1) return { busy: true };
  const rel2 = await acquireDirLock(legacy, deadline);
  if (!rel2) { rel1(); return { busy: true }; }
  try { return { value: await fn() }; } finally { rel2(); rel1(); }
}

// failedToken: server 401 verdiyi token (force rejimində)
async function ensureAccessToken(force, failedToken) {
  const first = readOauth().oauth;
  if (force && failedToken && first.accessToken !== failedToken) return first.accessToken;
  if (!force && expOf(first) - Date.now() > REFRESH_IF_EXPIRES_WITHIN_MS) return first.accessToken;
  if (!first.refreshToken) throw new Error('refresh token yoxdur — Claude Code-u aç və ya /login et');

  if (!ccLockProtocolOk()) {
    throw new Error('token bitib; Claude Code-un kilid protokolu tanınmadı — təhlükəsizlik üçün ' +
      'yeniləmirəm. Claude Code-u bir dəfə aç (o özü yeniləyəcək), sonra yenidən cəhd et.');
  }

  const r = await withClaudeCodeLock(async () => {
    const { oauth } = readOauth(); // kilid altında təzə oxu
    if (oauth.accessToken !== first.accessToken) {
      log('token artıq Claude Code tərəfindən yenilənib');
      return oauth.accessToken;
    }
    if (!force && expOf(oauth) - Date.now() > REFRESH_IF_EXPIRES_WITHIN_MS) return oauth.accessToken;
    log('token bitir, Claude Code kilidi altında yenilənir...');
    return doRefresh(oauth);
  });
  if (r.busy) {
    // Claude Code hazırda yeniləyir — bitəndən sonra faylda təzə token olacaq
    const now = readOauth().oauth;
    if (now.accessToken !== first.accessToken) return now.accessToken;
    throw new Error('token yenilənir (Claude Code kilidi məşğuldur) — bir az sonra yenidən cəhd et');
  }
  return r.value;
}

async function doRefresh(oauth) {
  const posted = oauth.refreshToken;
  let j;
  try {
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent() },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: posted,
        client_id: oauth.clientId || OAUTH_CLIENT_ID,
        scope: Array.isArray(oauth.scopes) && oauth.scopes.length ? oauth.scopes.join(' ') : OAUTH_SCOPE,
      }),
    });
    if (!res.ok) {
      let body = ''; try { body = (await res.text()).slice(0, 200); } catch {}
      throw new Error(`HTTP ${res.status} ${body}`);
    }
    j = await res.json();
  } catch (e) {
    // faylda heç nə dəyişmirik — Claude Code özü idarə etsin
    log('token yenilənmədi: ' + e.message);
    throw new Error('token yenilənmədi (' + e.message.slice(0, 80) + '). Claude Code-u aç; ' +
      'lazım olsa /login.');
  }
  const now = Date.now();
  const upd = {
    accessToken: j.access_token,
    refreshToken: j.refresh_token || posted,
    expiresAt: now + (j.expires_in || 3600) * 1000,
  };
  if (j.refresh_token_expires_in) upd.refreshTokenExpiresAt = now + j.refresh_token_expires_in * 1000;
  if (typeof j.scope === 'string' && j.scope) upd.scopes = j.scope.split(/\s+/);

  // CAS: yalnız fayldakı refreshToken hələ də göndərdiyimizdirsə yaz
  const { file: fresh } = readOauth();
  if (fresh.claudeAiOauth.refreshToken !== posted) {
    log('CAS: fayl arada dəyişib, yazmıram');
    return fresh.claudeAiOauth.accessToken;
  }
  fresh.claudeAiOauth = { ...fresh.claudeAiOauth, ...upd };
  let mode = 0o600; try { mode = fs.statSync(CRED_PATH).mode & 0o777; } catch {}
  const tmp = path.join(path.dirname(CRED_PATH), `.${path.basename(CRED_PATH)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(fresh, null, 2), { mode });
  fs.renameSync(tmp, CRED_PATH);
  log('token yeniləndi (Claude Code kilidi altında)');
  return upd.accessToken;
}

// ---------- veb backend (claude.ai cookie) ----------
// Konfiq: ~/.config/voice-dictate2.web.json → {"sessionKey":"sk-ant-sid02-...","organizationUuid":"..."}
// sessionKey hesabın tam açarıdır — fayl 0600 olmalıdır. Repoya düşmür.
function readWebCred() {
  let c;
  try { c = JSON.parse(fs.readFileSync(WEB_CRED_PATH, 'utf8')); }
  catch { throw new Error(`veb konfiqi yoxdur: ${WEB_CRED_PATH} — "voice-dictate2 web-login" işlət`); }
  if (!c.sessionKey) throw new Error('web.json-da sessionKey yoxdur');
  if (!c.organizationUuid) throw new Error('web.json-da organizationUuid yoxdur');
  return c;
}

// Backend-ə görə WS url + başlıqlar. Mesaj protokolu hər iki backend-də eynidir.
function buildConnection(language, backend = cfg().backend) {
  if (backend === 'web') {
    const wc = readWebCred();
    const params = new URLSearchParams({
      encoding: 'linear16', sample_rate: '16000', channels: '1',
      endpointing_ms: '300', utterance_end_ms: '1000', language,
      use_conversation_engine: 'true', stt_provider: 'deepgram-nova3',
      keepalive_ack: 'true', client_platform: 'web_claude_ai',
      organization_uuid: wc.organizationUuid,
    });
    return {
      backend: 'web',
      url: `${WEB_WS_BASE}?${params}`,
      headers: { 'Origin': 'https://claude.ai', 'User-Agent': WEB_UA,
        'Cookie': 'sessionKey=' + wc.sessionKey },
    };
  }
  // default: anthropic (Claude Code tokeni ensureAccessToken ilə asinxron gəlir)
  const params = new URLSearchParams({
    encoding: 'linear16', sample_rate: '16000', channels: '1',
    endpointing_ms: '300', utterance_end_ms: '1000', language,
    use_conversation_engine: 'true',
  });
  return { backend: 'anthropic', url: `${WS_BASE}?${params}` };
}

// ---------- audio yazıcı ----------
function startRecorder() {
  let child = spawn('pw-record', ['--rate', '16000', '--channels', '1',
    '--format', 's16', '--raw', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let failed = false;
  child.once('error', () => {
    if (failed) return;
    failed = true;
    child = spawn('ffmpeg', ['-f', 'pulse', '-i', 'default',
      '-ar', '16000', '-ac', '1', '-f', 's16le', '-'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    child.once('error', () => {});
  });
  return child;
}

// s16le chunk-ın RMS-i
function rms(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) { const s = buf.readInt16LE(i * 2); sum += s * s; }
  return Math.sqrt(sum / n);
}

// ---------- əsas: yaz + transkripsiya ----------
async function recordAndTranscribe(opts, onChunk, allowRetry = true) {
  const c = cfg();
  const language = process.env.VD_LANG || c.language;
  const conn = buildConnection(language);

  const headers = { ...conn.headers };
  let token = null;
  if (conn.backend === 'anthropic') {
    token = await ensureAccessToken();
    Object.assign(headers, {
      'Authorization': `Bearer ${token}`,
      'User-Agent': userAgent(),
      'x-app': 'cli',
      'anthropic-client-platform': 'Linux',
    });
  }

  const ws = new WebSocket(conn.url, { headers, handshakeTimeout: 10000 });

  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
      ws.once('unexpected-response', (req, res) => {
        const e = new Error(`WS rədd edildi: HTTP ${res.statusCode}` +
          (res.headers['cf-mitigated'] ? ' (Cloudflare)' : ''));
        e.statusCode = res.statusCode;
        reject(e);
      });
    });
  } catch (e) {
    if (conn.backend === 'anthropic' && e.statusCode === 401 && allowRetry) {
      // 401 → məcburi token yenilə, bir dəfə cəhd et
      log('401: token yenilənir və yenidən qoşulur...');
      await ensureAccessToken(true, token);
      return recordAndTranscribe(opts, onChunk, false);
    }
    if (conn.backend === 'web' && (e.statusCode === 401 || e.statusCode === 403) && allowRetry) {
      if (await refreshWebCredFromBrowser())
        return recordAndTranscribe(opts, onChunk, false);
      e.message = 'claude.ai sessionKey köhnəlib — brauzerdə claude.ai-a gir və ya ' +
        '"voice-dictate2 web-login --auto" işlət (HTTP ' + e.statusCode + ')';
    }
    throw e;
  }

  ws.send(JSON.stringify({ type: 'KeepAlive' }));
  const ka = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
  }, KEEPALIVE_MS);

  // server mesajları
  let latest = '';
  let finalResolve, finalReject, finalized = false;
  const finalPromise = new Promise((resolve, reject) => {
    finalResolve = resolve; finalReject = reject;
  });
  finalPromise.catch(() => {});
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.type) {
      case 'TranscriptInterim':
      case 'TranscriptText':
        if (msg.data) { latest = msg.data; if (onChunk) onChunk(latest); }
        break;
      case 'TranscriptEndpoint':
        if (finalized) break; finalized = true;
        finalResolve(latest);
        break;
      case 'TranscriptError':
        if (finalized) break; finalized = true;
        finalReject(new Error(msg.description || msg.error_code || 'transkripsiya xətası'));
        break;
      case 'error':
        if (finalized) break; finalized = true;
        finalReject(new Error(msg.message || 'server xətası'));
        break;
    }
  });
  let closeSent = false;
  ws.on('close', (code) => {
    clearInterval(ka);
    if (finalized) return;
    finalized = true;
    // CloseStream-dən sonra normal bağlanma (1000) = server bitirdi; səs yox idisə mətn boşdur
    if (closeSent && code === 1000) finalResolve(latest);
    else finalReject(new Error(`bağlantı gözlənilmədən bağlandı (kod ${code})`));
  });
  ws.on('error', () => {});

  // mikrofon + səssizlik aşkarlama
  const rec = startRecorder();
  let bytes = 0;
  const startedAt = Date.now();
  let lastVoiceAt = startedAt;
  let heardVoice = false;
  rec.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (rms(chunk) >= c.silenceRms) { lastVoiceAt = Date.now(); heardVoice = true; }
    if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
  });
  rec.once('error', () => {});

  const maxMs = opts.seconds ? opts.seconds * 1000 : c.maxRecordMs;
  let watch;
  const how = await new Promise((resolve) => {
    process.once('SIGUSR2', () => resolve('stop'));
    process.once('SIGTERM', () => resolve('cancel'));
    process.once('SIGINT', () => resolve('cancel'));
    watch = setInterval(() => {
      const now = Date.now();
      if (now - startedAt >= maxMs) resolve('timeout');
      else if (!opts.seconds && c.silenceStopMs > 0 && now - lastVoiceAt >= c.silenceStopMs)
        resolve('silence');
    }, 250);
  });
  clearInterval(watch);
  clearInterval(ka);
  try { rec.kill('SIGKILL'); } catch {}

  if (how === 'cancel') {
    try { ws.close(); } catch {}
    return { cancelled: true };
  }
  if (how === 'silence' && !heardVoice && !latest) {
    try { ws.close(); } catch {}
    throw new Error(`${Math.round(c.silenceStopMs / 1000)}s səs eşidilmədi — dayandırıldı`);
  }
  if (bytes < MIN_BYTES) {
    try { ws.close(); } catch {}
    throw new Error('səs yazılmadı (çox qısa və ya mikrofon səssiz)');
  }

  // finalize: CloseStream göndər, son nəticəni gözlə
  if (ws.readyState === WebSocket.OPEN) { closeSent = true; ws.send(JSON.stringify({ type: 'CloseStream' })); }
  let transcript;
  try {
    transcript = await Promise.race([
      finalPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('finalize timeout')), FINALIZE_TIMEOUT_MS)),
    ]);
  } catch (e) {
    if (latest) transcript = latest; // interim-i son nəticə kimi işlət
    else throw e;
  }
  try { ws.close(); } catch {}
  return { cancelled: false, transcript, bytes, how };
}

// ---------- paste ----------
function pasteLog(msg) {
  try { fs.appendFileSync(PASTE_LOG, new Date().toISOString() + ' ' + msg + '\n'); } catch {}
}

// Daemon systemd-də qalxanda WAYLAND_DISPLAY / XDG_RUNTIME_DIR olmaya bilər.
// Hər ikisini, həmçinin ydotool socket-ini özümüz tapırıq.
function sessionEnv() {
  const env = { ...process.env };
  if (!env.XDG_RUNTIME_DIR) {
    const d = `/run/user/${process.getuid()}`;
    if (fs.existsSync(d)) env.XDG_RUNTIME_DIR = d;
  }
  if (!env.WAYLAND_DISPLAY && env.XDG_RUNTIME_DIR) {
    try {
      const sock = fs.readdirSync(env.XDG_RUNTIME_DIR)
        .find((f) => /^wayland-\d+$/.test(f));
      if (sock) env.WAYLAND_DISPLAY = sock;
    } catch {}
  }
  if (!env.YDOTOOL_SOCKET && env.XDG_RUNTIME_DIR) {
    const s = path.join(env.XDG_RUNTIME_DIR, '.ydotool_socket');
    if (fs.existsSync(s)) env.YDOTOOL_SOCKET = s;
  }
  return env;
}

function copyToClipboard(text, env) {
  try {
    const wl = spawn('wl-copy', [], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env });
    wl.once('error', () => {});
    wl.stdin.end(text);
    wl.unref();
    return true;
  } catch { return false; }
}

// Əvvəlki clipboard mətnini oxu (yalnız mətn; şəkil/fayl olarsa null)
function readClipboardText(env) {
  return new Promise((resolve) => {
    const run = (args) => new Promise((res) => {
      let out = Buffer.alloc(0);
      const p = spawn('wl-paste', args, { stdio: ['ignore', 'pipe', 'ignore'], env });
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} res(null); }, 1000);
      p.stdout.on('data', (d) => { out = Buffer.concat([out, d]); });
      p.once('error', () => { clearTimeout(t); res(null); });
      p.once('exit', (code) => { clearTimeout(t); res(code === 0 ? out : null); });
    });
    run(['--list-types']).then((types) => {
      const t = types ? types.toString() : '';
      if (!/^text\/plain/m.test(t) || /^image\//m.test(t)) return resolve(null);
      run(['--no-newline', '--type', 'text/plain;charset=utf-8']).then((b) =>
        resolve(b && b.length && b.length < 1024 * 1024 ? b.toString('utf8') : null));
    });
  });
}

async function pasteText(text) {
  const env = sessionEnv();
  const { restoreClipboard } = cfg();
  const previous = restoreClipboard ? await readClipboardText(env) : null;
  const copied = copyToClipboard(text, env);
  // paste-dən əvvəl wl-copy clipboard-u ələ alsın
  if (copied) await new Promise((r) => setTimeout(r, 200));
  // Ctrl+V (ydotool uinput) — Unicode hərflər (ə, ş, ö...) tam düşür.
  // ydotool `type` US keymap-dan kənar simvolları ATIR, ona görə istifadə olunmur.
  const pasted = await new Promise((resolve) => {
    const y = spawn('ydotool', ['key', '--key-delay', '60', '29:1', '47:1', '47:0', '29:0'],
      { stdio: ['ignore', 'ignore', 'pipe'], env });
    let err = '';
    y.stderr.on('data', (d) => { err += d; });
    // ydotoold cavab verməzsə proses əbədi ilişir — 3s sonra öldür (v1-də olan bug)
    const killer = setTimeout(() => {
      pasteLog('ydotool 3s cavab vermədi — öldürüldü');
      try { y.kill('SIGKILL'); } catch {}
      resolve(false);
    }, 3000);
    const done = (ok) => { clearTimeout(killer); resolve(ok); };
    y.once('error', (e) => { clearTimeout(killer); pasteLog('ydotool spawn xəta: ' + e.message); resolve(false); });
    y.once('exit', (code) => {
      pasteLog(`ydotool key exit=${code}${err ? ' stderr: ' + err.trim() : ''}` +
        ` wayland=${env.WAYLAND_DISPLAY || '-'} socket=${env.YDOTOOL_SOCKET || '-'}`);
      done(code === 0);
    });
  });
  // Bərpa: transcript Klipper tarixçəsində (Super+V) qalır, amma Ctrl+V yenə
  // istifadəçinin əvvəl kopyaladığını verir (2026-11-13 /login kodu çaşqınlığı).
  // Yalnız paste uğurlu olanda — əks halda transcript clipboard-da lazımdır.
  // Hədəf proqram datanı asinxron oxuyur, ona görə bərpadan əvvəl gözlə.
  if (pasted && previous !== null && previous !== text) {
    await new Promise((r) => setTimeout(r, 1000));
    copyToClipboard(previous, env);
    pasteLog('əvvəlki clipboard bərpa olundu');
    return 'paste-restored';
  }
  return pasted ? 'paste' : (copied ? 'clipboard' : false);
}

// ---------- state ----------
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return null; }
}
function stateAlive() {
  const s = readState();
  if (!s) return false;
  try { process.kill(s.pid, 0); return true; } catch { return false; }
}
function clearState() { try { fs.unlinkSync(STATE_PATH); } catch {} }

// ---------- rejimlər ----------
function childMain() {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const c = cfg();
  notify('🎙️ Dinləyir...', 'bitirmək üçün qısayola bir dəfə daha bas' +
    (c.silenceStopMs > 0 ? ` (${Math.round(c.silenceStopMs / 1000)}s səssizlikdə avtomatik dayanır)` : ''));

  recordAndTranscribe({}, null).then(async (r) => {
    clearState();
    if (r.cancelled) { notify('🎙️ Ləğv olundu', ''); return; }
    const text = (r.transcript || '').trim();
    if (!text) { notify('🎙️ Mətn tapılmadı', 'yenidən cəhd et', true); return; }
    const how = await pasteText(text);
    const reason = r.how === 'silence' ? ' · səssizlik — avto-dayandı'
      : r.how === 'timeout' ? ' · maksimum müddət doldu' : '';
    const body = how === 'paste-restored' ? 'kursora yazıldı (Super+V tarixçəsində də var)'
      : how === 'paste' ? 'kursora yazıldı (Ctrl+V) + clipboard'
      : how === 'clipboard' ? 'clipboard-a kopyalandı (ydotool işləmədi — Ctrl+V bas)'
      : 'nə clipboard, nə paste işləmədi';
    notify('🎙️ ' + text.slice(0, 60), body + reason, how === false);
  }).catch((e) => {
    clearState();
    let msg = String(e.message || e);
    // anthropic backend: server/protokol xətası → Claude Code yenilənib protokol dəyişmiş ola bilər
    if (cfg().backend !== 'web' &&
        /WS rədd|HTTP 4\d\d|HTTP 5\d\d|gözlənilmədən bağlandı|transkripsiya xətası|server xətası/.test(msg)) {
      const r = protocolCheck();
      msg += r && !r.ok
        ? `\n⚠️ Claude Code ${r.version}-də protokol dəyişib — voice-dictate2 check-endpoint`
        : '\nYoxla: voice-dictate2 check-endpoint';
    }
    notify('🎙️ Xəta', msg, true);
  });
}

// ---------- fayl transkripsiyası (Dikte provayderi üçün) ----------
// Canlı ölçmə (2026-12-01): server ~4x real vaxt sürətində emal edir; 8x tempdə
// göndərmək təhlükəsizdir, tempsiz göndərilən uzun axın TranscriptError verir.
// 450s-lik bir axın tam işləyib, 4 paralel axın da. Ona görə fayl ≤PIECE_SEC
// hissələrə bölünür (kəsik sərhədin ən sakit 100ms-inə düşür ki, söz bölünməsin)
// və hissələr `streams` qədər paralel axınla göndərilir. Nəticə yalnız mətndir:
// server vaxt nişanı vermir.
const PCM_RATE_BYTES = 32000;      // 16 kHz s16 mono
const PIECE_SEC = 300;
const MIN_PIECE_SEC = 20;
const CUT_SEARCH_SEC = 20;         // kəsik üçün sərhəddən geriyə axtarış
const SEND_SPEEDUP = 8;
const SEND_CHUNK = 3200;           // 100 ms səs

function decodeToPcm(file) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-vn',
      '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    ff.stdout.on('data', (d) => out.push(d));
    ff.stderr.on('data', (d) => { err += d; });
    ff.once('error', (e) => reject(new Error('ffmpeg işə düşmədi: ' + e.message)));
    ff.once('close', (code) => code === 0 ? resolve(Buffer.concat(out))
      : reject(new Error('ffmpeg faylı oxuya bilmədi: ' + err.trim().split('\n').pop())));
  });
}

// [buf, ...]; kəsik sərhəddən əvvəlki ən sakit 100ms-də
// Hissə uzunluğu: səs axınlara bərabər paylanır (canlı diktə də paralel getsin),
// amma MIN_PIECE_SEC..PIECE_SEC aralığında; kəsik axtarışı hissənin yarısını keçmir.
function splitPcm(pcm, streams = 1) {
  const dur = pcm.length / PCM_RATE_BYTES;
  const pieceSec = Math.min(PIECE_SEC, Math.max(MIN_PIECE_SEC, Math.ceil(dur / streams)));
  const searchSec = Math.min(CUT_SEARCH_SEC, pieceSec / 2);
  const piece = pieceSec * PCM_RATE_BYTES, win = SEND_CHUNK;
  const parts = [];
  let start = 0;
  while (pcm.length - start > piece) {
    const limit = start + piece;
    let cut = limit, best = Infinity;
    for (let at = limit - win; at >= limit - searchSec * PCM_RATE_BYTES; at -= win) {
      const level = rms(pcm.subarray(at, at + win));
      if (level < best) { best = level; cut = at + win / 2; }
    }
    cut -= cut % 2;
    parts.push(pcm.subarray(start, cut));
    start = cut;
  }
  if (pcm.length > start) parts.push(pcm.subarray(start));
  return parts;
}

// Claude Code-un x-config-keyterms başlığı: vergüllə, yalnız ASCII, ≤1024 simvol
function keytermsHeader(terms) {
  const seen = new Set(), out = []; let len = 0;
  for (const raw of terms) {
    const k = raw.replace(/,/g, ' ').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();
    if (!k || seen.has(k)) continue;
    const add = k.length + (out.length ? 1 : 0);
    if (len + add > 1024) break;
    seen.add(k); out.push(k); len += add;
  }
  return out.join(',');
}

async function streamPcm(pcm, language, keyterms, backend, allowRetry = true) {
  const conn = buildConnection(language, backend);
  const headers = { ...conn.headers };
  let token = null;
  if (conn.backend === 'anthropic') {
    token = await ensureAccessToken();
    Object.assign(headers, {
      'Authorization': `Bearer ${token}`, 'User-Agent': userAgent(),
      'x-app': 'cli', 'anthropic-client-platform': 'Linux',
    });
  }
  if (keyterms) headers['x-config-keyterms'] = keyterms;
  const ws = new WebSocket(conn.url, { headers, handshakeTimeout: 10000 });
  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
      ws.once('unexpected-response', (req, res) => {
        const e = new Error(`WS rədd edildi: HTTP ${res.statusCode}`);
        e.statusCode = res.statusCode;
        reject(e);
      });
    });
  } catch (e) {
    if (conn.backend === 'anthropic' && e.statusCode === 401 && allowRetry) {
      await ensureAccessToken(true, token);
      return streamPcm(pcm, language, keyterms, backend, false);
    }
    if (conn.backend === 'web' && (e.statusCode === 401 || e.statusCode === 403) && allowRetry) {
      if (await refreshWebCredFromBrowser())
        return streamPcm(pcm, language, keyterms, backend, false);
      e.message = 'claude.ai sessionKey köhnəlib — brauzerdə claude.ai-a gir və ya ' +
        '"voice-dictate2 web-login --auto" işlət (HTTP ' + e.statusCode + ')';
    }
    throw e;
  }

  const finals = []; let latest = '', failure = null, sender = null;
  const ka = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
  }, KEEPALIVE_MS);
  const done = new Promise((resolve) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === 'TranscriptInterim' || m.type === 'TranscriptText') {
        if (m.data) latest = m.data;
      } else if (m.type === 'TranscriptEndpoint') {
        if (latest) finals.push(latest);
        latest = '';
      } else if (m.type === 'TranscriptError' || m.type === 'error') {
        failure = new Error(m.description || m.message || m.error_code || 'transkripsiya xətası');
        try { ws.close(); } catch {}
      }
    });
    ws.on('close', (code) => {
      if (!failure && code !== 1000) failure = new Error(`bağlantı gözlənilmədən bağlandı (kod ${code})`);
      resolve();
    });
    ws.on('error', () => {});
  });
  // server ~4x emal edir; hissə başına bol vaxt, sonra dayandır
  const guard = setTimeout(() => {
    failure = failure || new Error('server vaxtında cavab vermədi');
    try { ws.terminate(); } catch {}
  }, (pcm.length / PCM_RATE_BYTES) * 1000 / 2 + 60000);

  ws.send(JSON.stringify({ type: 'KeepAlive' }));
  let off = 0;
  const tick = () => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (off < pcm.length) {
      ws.send(pcm.subarray(off, off + SEND_CHUNK)); off += SEND_CHUNK;
      sender = setTimeout(tick, 100 / SEND_SPEEDUP);
    } else {
      ws.send(JSON.stringify({ type: 'CloseStream' }));
    }
  };
  tick();
  await done;
  clearTimeout(guard); clearTimeout(sender); clearInterval(ka);
  if (latest) finals.push(latest);
  if (failure) throw failure;
  return finals.join(' ').trim();
}

async function transcribeFile(file, { streams = 1, language, keyterms = [], backend } = {}) {
  const c = cfg();
  let lang = language || c.language;
  if (lang === 'az' || lang === 'auto') lang = 'tr'; // az serverdə rədd olunur; tr azərbaycancanı yazır
  const pcm = await decodeToPcm(file);
  if (pcm.length < MIN_BYTES) return '';
  const parts = splitPcm(pcm, streams);
  const header = keytermsHeader(keyterms);
  const texts = new Array(parts.length);
  let next = 0;
  async function worker() {
    while (next < parts.length) {
      const i = next++;
      try { texts[i] = await streamPcm(parts[i], lang, header, backend); }
      catch (e) { // bir dəfə yenidən cəhd (server bəzən "connection" xətası verir)
        console.error(`hissə ${i + 1}/${parts.length}: ${e.message} — yenidən cəhd`);
        texts[i] = await streamPcm(parts[i], lang, header, backend);
      }
      console.error(`hissə ${i + 1}/${parts.length} hazır`);
    }
  }
  const n = Math.max(1, Math.min(streams, parts.length));
  await Promise.all(Array.from({ length: n }, worker));
  return texts.filter(Boolean).join(' ');
}

// ---------- brauzerdən claude.ai cookie-si (web backend avtomatik) ----------
// Qısayol: `web-login --auto` Chromium ailəsinin (Chrome/Chromium/Brave/Edge) və
// Firefox-un cookie bazalarını gəzir, claude.ai sessionKey-i tapır, şifrəsini
// KWallet/Secret Service açarı ilə açır (PBKDF2+AES-128-CBC, Chromium os_crypt
// v10/v11 sxemi) və web.json-a yazır. Açar/dəyər heç vaxt çap olunmur.
// 401/403-də diktə də özü yenidən oxuyur — brauzerdə təzə giriş varsa sönürsən belə.
const BROWSER_ROOTS = [
  ['chrome', 'google-chrome'], ['chromium', 'chromium'],
  ['brave', 'BraveSoftware/Brave-Browser'], ['edge', 'microsoft-edge'],
];
let kwalletCache = null;

async function walletPasswords(timeoutMs = 8000) {
  if (kwalletCache) return kwalletCache;
  const work = (async () => {
    const out = [];
    try { // Secret Service (GNOME / ksecretd)
      const r = await new Promise((res) => {
        const p = spawn('secret-tool', ['lookup', 'application', 'chromium'],
          { stdio: ['ignore', 'pipe', 'ignore'] });
        let buf = Buffer.alloc(0);
        p.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); });
        p.once('close', (c) => res(c === 0 && buf.length ? buf : null));
        p.once('error', () => res(null));
      });
      if (r) out.push(r);
    } catch {}
    try { // KWallet (KDE)
      const dbus = require('dbus-next');
      const bus = dbus.sessionBus();
      const obj = await bus.getProxyObject('org.kde.kwalletd6', '/modules/kwalletd6');
      const kw = obj.getInterface('org.kde.KWallet');
      const app = APP;
      const handle = await kw.open('kdewallet', 0n, app);
      for (const f of [...new Set(await kw.folderList(handle, app))]) {
        for (const e of await kw.entryList(handle, f, app)) {
          if (/Safe Storage/.test(e)) {
            try { out.push(Buffer.from(await kw.readEntry(handle, f, e, app))); } catch {}
          }
        }
      }
      await kw.close(handle, false, app).catch(() => {});
    } catch {}
    kwalletCache = out;
    return out;
  })();
  return Promise.race([work, new Promise((r) => setTimeout(() => r(kwalletCache || []), timeoutMs))]);
}

function cookieDbPaths() {
  const dbs = [];
  for (const [, root] of BROWSER_ROOTS) {
    const dir = path.join(HOME, '.config', root);
    let profiles = [];
    try { profiles = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
    if (/Brave/.test(root)) profiles = profiles.filter((p) => /Brave-Browser/.test(p) || !p.includes('/'));
    for (const prof of profiles) {
      for (const rel of ['Network/Cookies', 'Cookies']) {
        const p = path.join(dir, prof, rel);
        if (fs.existsSync(p)) { dbs.push({ browser: root, profile: prof, db: p, family: 'chromium' }); break; }
      }
    }
  }
  for (const mozRoot of [path.join(HOME, '.mozilla', 'firefox'),
    path.join(HOME, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox')]) {
    try {
      for (const d of fs.readdirSync(mozRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const p = path.join(mozRoot, d.name, 'cookies.sqlite');
        if (fs.existsSync(p)) dbs.push({ browser: 'firefox', profile: d.name, db: p, family: 'firefox' });
      }
    } catch {}
  }
  return dbs;
}

function queryCookies(dbPath, family, names) {
  const tmp = path.join(os.tmpdir(), `${APP}-cookie-${process.pid}`);
  for (const suffix of ['', '-journal', '-wal']) {
    try { if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, tmp + suffix); } catch {}
  }
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(tmp, { readOnly: true });
    const inClause = names.map((n) => `'${n}'`).join(',');
    const hostCol = family === 'firefox' ? 'host' : 'host_key';
    const table = family === 'firefox' ? 'moz_cookies' : 'cookies';
    const rows = db.prepare(`select name, value, encrypted_value from ${table} ` +
      `where ${hostCol} like '%claude.ai' and name in (${inClause})`).all();
    return rows.map((r) => ({ name: r.name, plain: r.value || '',
      enc: r.encrypted_value && r.encrypted_value.length ? Buffer.from(r.encrypted_value) : null }));
  } catch { return []; }
  finally { for (const suffix of ['', '-journal', '-wal']) { try { fs.unlinkSync(tmp + suffix); } catch {} } }
}

// Chromium os_crypt: 'v10'/'v11' prefiks + AES-128-CBC(PBKDF2(parol)) → 32 bayt hash + dəyər
// validate: açılmış dəyərin düzgün şəklini yoxlayır (yanlış açar səssizcə rədd olunur)
function decryptCookie(enc, passwords, validate) {
  const prefix = enc.subarray(0, 3).toString('latin1');
  const iv = Buffer.alloc(16, 0x20);
  const tryKey = (key) => {
    try {
      const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
      const plain = Buffer.concat([d.update(enc.subarray(3)), d.final()]);
      const v = plain.subarray(32).toString('utf8');
      return validate(v) ? v : null;
    } catch { return null; }
  };
  if (prefix === 'v10' || prefix === 'v11') {
    for (const p of passwords) {
      const v = tryKey(crypto.pbkdf2Sync(p, 'saltysalt', 1, 16, 'sha1'));
      if (v) return v;
    }
    if (prefix === 'v10') return tryKey(crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1'));
    return null;
  }
  const raw = enc.toString('utf8');
  return validate(raw) ? raw : null;
}

async function findWebSession() {
  const passwords = Array.isArray(await walletPasswords()) ? await walletPasswords() : [];
  const seen = new Set();
  const found = [];
  for (const { browser, profile, db, family } of cookieDbPaths()) {
    if (seen.has(db)) continue;
    seen.add(db);
    const validators = {
      sessionKey: (v) => v.startsWith('sk-ant-sid'),
      lastActiveOrg: (v) => /^[0-9a-f-]{36}$/.test(v),
    };
    for (const c of queryCookies(db, family, Object.keys(validators))) {
      const validate = validators[c.name];
      if (!validate) continue;
      const value = c.enc ? decryptCookie(c.enc, passwords, validate)
        : (validate(c.plain) ? c.plain : null);
      if (!value) continue;
      let hit = found.find((f) => f.browser === browser && f.profile === profile);
      if (!hit) { hit = { browser, profile, sessionKey: null, org: null }; found.push(hit); }
      if (c.name === 'sessionKey') hit.sessionKey = value;
      else hit.org = value;
    }
  }
  // "Default" profili üstün (adı qəribə simvollarda olanlar ən sonda — köhnə surətlər)
  const score = (f) => (/[^\w .-]/.test(f.profile) ? 2 : f.profile === 'Default' ? 0 : 1);
  return found.filter((f) => f.sessionKey).sort((a, b) => score(a) - score(b));
}

function writeWebCred(sessionKey, organizationUuid) {
  let old = {};
  try { old = JSON.parse(fs.readFileSync(WEB_CRED_PATH, 'utf8')); } catch {}
  const json = JSON.stringify({ sessionKey, organizationUuid: organizationUuid || old.organizationUuid }, null, 2);
  const tmp = WEB_CRED_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, json, { mode: 0o600 });
  fs.renameSync(tmp, WEB_CRED_PATH);
}

// 401/403-də çağırılır: brauzerdə təzə sessionKey varsa yaz və true qaytar
async function refreshWebCredFromBrowser() {
  try {
    const list = await findWebSession();
    let old = {};
    try { old = JSON.parse(fs.readFileSync(WEB_CRED_PATH, 'utf8')); } catch {}
    const hit = list[0];
    if (!hit || hit.sessionKey === old.sessionKey) return false;
    writeWebCred(hit.sessionKey, hit.org || old.organizationUuid);
    log(`sessionKey brauzerdən təzələndi (${hit.browser}/${hit.profile})`);
    return true;
  } catch (e) { log('brauzer oxuma xətası: ' + e.message); return false; }
}

async function parentMain(cmd, args) {
  switch (cmd) {
    case 'start':
    case 'toggle': {
      if (stateAlive()) {
        if (cmd === 'toggle') {
          try { process.kill(readState().pid, 'SIGUSR2'); } catch {}
          log('yazma dayandırılır...');
        } else notify('🎙️ Artıq yazırsan', '');
        return;
      }
      const child = spawn(process.execPath, [__filename, '_child'], {
        detached: true, stdio: 'ignore', env: process.env,
      });
      child.unref();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (readState()) break;
      }
      log('başladı, pid=' + (readState() || {}).pid);
      break;
    }
    case 'stop': {
      const s = readState();
      if (s) { try { process.kill(s.pid, 'SIGUSR2'); } catch {} }
      else log('aktiv yazma yoxdur');
      break;
    }
    case 'cancel': {
      const s = readState();
      if (s) { try { process.kill(s.pid, 'SIGTERM'); } catch {} }
      break;
    }
    case 'status': {
      console.log(stateAlive() ? 'yazır (pid ' + readState().pid + ')' : 'boşta');
      break;
    }
    case 'backend': {
      // arqumentsiz: cari backend; arqumentlə: dəyiş (anthropic | web)
      const cur = cfg().backend;
      if (!args[0]) { console.log('cari backend: ' + cur); break; }
      const want = args[0];
      if (want !== 'anthropic' && want !== 'web') {
        console.error('backend yalnız "anthropic" və ya "web" ola bilər'); process.exitCode = 1; break;
      }
      if (want === 'web') { try { readWebCred(); } catch (e) {
        console.error('web backend hazır deyil: ' + e.message); process.exitCode = 1; break; } }
      let conf = {}; try { conf = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')); } catch {}
      conf.backend = want;
      fs.writeFileSync(CFG_PATH, JSON.stringify(conf, null, 2));
      console.log(`backend: ${cur} → ${want}. Tətbiq üçün: systemctl --user restart ${APP}`);
      break;
    }
    case 'web-login': {
      if (args[0] === '--auto' || args[0] === '-a') {
        const list = await findWebSession();
        if (!list.length) { console.error('heç bir brauzerdə claude.ai girişi tapılmadı — brauzerdə claude.ai-a daxil ol, sonra yenidən cəhd et'); process.exitCode = 1; break; }
        for (const [i, f] of list.entries())
          console.error(`  [${i}] ${f.browser} / "${f.profile}" — sessionKey var${f.org ? ', organizationUuid var' : ''}`);
        const f = list[0];
        writeWebCred(f.sessionKey, f.org);
        console.log(`yazıldı: ${WEB_CRED_PATH} (0600) — mənbə: ${f.browser} / "${f.profile}"`);
        console.log(`keçmək üçün: voice-dictate2 backend web && systemctl --user restart ${APP}`);
        process.exit(process.exitCode || 0); // asılı KWallet çağırışı çıxışı saxlamasın
      }
      // sessionKey + organizationUuid-i stdin-dən oxu (əmr tarixçəsinə düşməsin), fayla 0600 yaz.
      // TTY: sətir-sətir soruşur. Pipe: iki sətir gözləyir (sessionKey\norganizationUuid).
      let existing = {}; try { existing = JSON.parse(fs.readFileSync(WEB_CRED_PATH, 'utf8')); } catch {}
      let sk, org;
      if (process.stdin.isTTY) {
        const readline = require('readline');
        const ask = (q) => new Promise((res) => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question(q, (a) => { rl.close(); res(a.trim()); });
        });
        console.error('claude.ai → F12 → Application → Cookies: sessionKey və lastActiveOrg dəyərlərini götür.');
        sk = await ask('sessionKey: ');
        org = await ask(`organizationUuid (lastActiveOrg)${existing.organizationUuid ? ' [' + existing.organizationUuid + ']' : ''}: `);
      } else {
        const data = fs.readFileSync(0, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
        sk = data[0]; org = data[1];
      }
      if (!sk || !sk.startsWith('sk-ant-sid')) { console.error('sessionKey "sk-ant-sid..." ilə başlamalıdır'); process.exitCode = 1; break; }
      if (!org && existing.organizationUuid) org = existing.organizationUuid;
      if (!/^[0-9a-f-]{36}$/.test(org || '')) { console.error('organizationUuid UUID formatında olmalıdır'); process.exitCode = 1; break; }
      const tmp = WEB_CRED_PATH + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ sessionKey: sk, organizationUuid: org }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, WEB_CRED_PATH);
      console.log('yazıldı: ' + WEB_CRED_PATH + ' (0600)');
      console.log('web backend-ə keçmək üçün: voice-dictate2 backend web && systemctl --user restart ' + APP);
      break;
    }
    case 'web-check': {
      try {
        readWebCred();
        console.error('veb cookie yoxlanılır (səssiz 2s)...');
        const r = await recordAndTranscribe({ seconds: 2 }, null);
        console.log('web backend OK' + (r.transcript ? ' · "' + r.transcript + '"' : ' (səs yox, qoşulma işlədi)'));
      } catch (e) { console.error('web backend XƏTA: ' + (e.message || e)); process.exitCode = 1; }
      break;
    }
    case 'test': {
      const seconds = parseInt(args[0] || '6', 10);
      console.error(`TEST: ${seconds} san danış... (backend: ${cfg().backend})`);
      try {
        const r = await recordAndTranscribe({ seconds }, (t) => process.stderr.write('\r… ' + t.slice(-70)));
        process.stderr.write('\n');
        if (r.cancelled) { console.log('(ləğv)'); return; }
        console.log('TRANSCRIPT: ' + (r.transcript || '(boş)'));
        copyToClipboard((r.transcript || '').trim(), sessionEnv());
      } catch (e) {
        console.error('XƏTA: ' + (e.message || e));
        process.exitCode = 1;
      }
      break;
    }
    case 'check-endpoint':
      process.exitCode = checkEndpoint(args[0]);
      break;
    case 'transcribe': {
      // voice-dictate2 transcribe <fayl> [--streams N] [--backend anthropic|web] [--lang xx] [--keyterms "a,b"]
      // stdout = yalnız mətn; log/irəliləyiş stderr-ə. Xəta: exit 1 + stderr son sətir.
      console.log = console.error; // ensureAccessToken log-ları stdout-u çirkləndirməsin
      const opt = { streams: 1, keyterms: [] };
      let file = null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--streams') opt.streams = parseInt(args[++i], 10) || 1;
        else if (args[i] === '--lang') opt.language = args[++i];
        else if (args[i] === '--backend') opt.backend = args[++i];
        else if (args[i] === '--keyterms') opt.keyterms = (args[++i] || '').split(/[,\n]/);
        else file = args[i];
      }
      if (opt.backend && opt.backend !== 'anthropic' && opt.backend !== 'web') { console.error('--backend yalnız anthropic və ya web'); process.exitCode = 2; break; }
      if (!file) { console.error(`istifadə: ${APP} transcribe <fayl> [--streams N] [--backend anthropic|web] [--lang xx] [--keyterms "a,b"]`); process.exitCode = 2; break; }
      try {
        process.stdout.write(await transcribeFile(file, opt));
      } catch (e) {
        console.error('XƏTA: ' + (e.message || e));
        process.exitCode = 1;
      }
      break;
    }
    case '_child':
      childMain();
      break;
    case 'listen':
      listenMain();
      break;
    default:
      console.log(`istifadə: ${APP} start|stop|toggle|cancel|status|test [san]|\n` +
        `  backend [anthropic|web]   — backend-i göstər/dəyiş\n` +
        `  web-login                 — claude.ai sessionKey yaz (pulsuz hesab, abunəliksiz)\n` +
        `  web-check                 — veb cookie-ni yoxla\n` +
        `  transcribe <fayl> [--streams N] [--backend anthropic|web] [--lang xx]\n` +
        `  check-endpoint [versiya]  — Claude Code protokolunu yoxla (anthropic backend)\n` +
        `  listen                    — daemon`);
  }
}

// ---------- check-endpoint (CLI) ----------
function checkEndpoint(version) {
  const r = protocolCheck(version, { force: true });
  if (!r) { console.error('Claude Code bundle tapılmadı: ' + CLAUDE_VERSIONS); return 2; }
  console.log(`Claude Code ${r.version}` + (r.version === KNOWN_GOOD_VERSION
    ? ' (yoxlanılmış versiya)' : ` (son yoxlanılmış: ${KNOWN_GOOD_VERSION})`));
  for (const [g, label, needle] of PROTOCOL_CHECKS) {
    const bad = r.missing.some(([, l]) => l === label);
    console.log(`${bad ? '❌' : '✅'} [${g}] ${label.padEnd(30)} ${needle}`);
  }
  if (r.context) console.log('\nKontekst (speech_to_text):\n' + r.context);
  console.log(r.ok ? '\nHər şey yerindədir.' : `\n⚠️  ${r.missing.length} sətir tapılmadı — protokol dəyişmiş ola bilər.\n` +
    '   Həll: PROJECT_MEMORY §2 / §3a-ya bax, bundle-da `grep -aob "speech_to_text"` ilə yeni dəyərləri tap.');
  return r.ok ? 0 : 1;
}

// Daemon: yeni Claude Code versiyası gələndə avtomatik yoxla və bildir (versiya başına bir dəfə)
const NOTIFIED_PATH = path.join(HOME, '.cache', APP + '.notified-version');
function watchClaudeUpdates() {
  const run = () => {
    if (cfg().backend === 'web') return; // web backend Claude Code bundle-ından asılı deyil
    const v = latestClaudeVersion();
    if (!v) return;
    let last = ''; try { last = fs.readFileSync(NOTIFIED_PATH, 'utf8').trim(); } catch {}
    if (last === v) return;
    const r = protocolCheck(v);
    if (!r) return;
    if (r.ok) {
      if (last) notify(`🎙️ Claude Code ${v} yoxlandı ✅`, 'diktə protokolu dəyişməyib');
      log(`Claude Code ${v}: protokol OK`);
    } else {
      const stt = r.missing.filter(([g]) => g === 'stt').map(([, l]) => l);
      const lock = r.missing.filter(([g]) => g === 'lock').map(([, l]) => l);
      notify(`⚠️ Claude Code ${v}: protokol dəyişib`,
        (stt.length ? `Diktə işləməyə bilər (${stt.join(', ')}). ` : '') +
        (lock.length ? 'Token avto-yeniləmə təhlükəsizlik üçün söndürüldü. ' : '') +
        'Ətraflı: voice-dictate2 check-endpoint', true);
      log(`Claude Code ${v}: çatışmır → ${r.missing.map(([, l]) => l).join(', ')}`);
    }
    try { fs.writeFileSync(NOTIFIED_PATH, v); } catch {}
  };
  setTimeout(run, 15000);                 // login-dən bir az sonra
  setInterval(run, 30 * 60 * 1000);       // hər 30 dəq
  try { fs.watch(CLAUDE_VERSIONS, () => setTimeout(run, 60000)); } catch {} // yeni versiya yazılanda
}

// ---------- daemon: DBus + tray ----------
function runHotkeyCommand(which) {
  const cmd = (cfg().hotkeyCommand || {})[which];
  if (!Array.isArray(cmd) || !cmd.length) return false;
  try {
    const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', env: sessionEnv() });
    child.once('error', (e) => notify('🎙️ Qısayol əmri işləmədi', e.message, true));
    child.unref();
  } catch (e) { notify('🎙️ Qısayol əmri işləmədi', e.message, true); }
  return true;
}

function listenMain() {
  const dbus = require('dbus-next');
  const { Interface } = dbus.interface;
  const bus = dbus.sessionBus();

  class VoiceDictateIface extends Interface {
    constructor() { super(DBUS_NAME); }
    // hotkeyCommand: {"toggle":[...], "cancel":[...]} — qısayol başqa proqramı (məs. Dikte)
    // çağırsın. KWin qısayolu girişsiz dərhal işləyir; yoxdursa öz diktəmiz.
    Toggle() { if (!runHotkeyCommand('toggle')) parentMain('toggle').catch(() => {}); }
    Cancel() { if (!runHotkeyCommand('cancel')) parentMain('cancel').catch(() => {}); }
  }
  VoiceDictateIface.configureMembers({
    methods: {
      Toggle: { inSignature: '', outSignature: '' },
      Cancel: { inSignature: '', outSignature: '' },
    },
  });

  bus.requestName(DBUS_NAME, 0).then(() => {
    bus.export(DBUS_PATH, new VoiceDictateIface());
    log('DBus dinləyici hazır (' + DBUS_NAME + ')');
    if (cfg().tray) startTray(bus, dbus).catch((e) => log('tray xətası: ' + e.message));
    watchClaudeUpdates();
  }).catch((e) => {
    console.error('DBus:', e.message);
    process.exit(1);
  });
}

// StatusNotifierItem (KDE Plasma system tray)
async function startTray(bus, dbus) {
  const { Interface, ACCESS_READ } = dbus.interface;
  const { Variant } = dbus;
  const ICON_IDLE = 'audio-input-microphone';
  const ICON_REC = 'media-record';

  let recording = false;
  let since = 0;

  class SNI extends Interface {
    constructor() { super('org.kde.StatusNotifierItem'); }
    get Category() { return 'ApplicationStatus'; }
    get Id() { return APP; }
    get Title() { return 'Voice Dictate v2'; }
    get Status() { return recording ? 'NeedsAttention' : 'Active'; }
    get WindowId() { return 0; }
    get IconName() { return recording ? ICON_REC : ICON_IDLE; }
    get AttentionIconName() { return ICON_REC; }
    get OverlayIconName() { return ''; }
    get IconThemePath() { return ''; }
    get ItemIsMenu() { return false; }
    get Menu() { return '/NO_DBUSMENU'; }
    get ToolTip() {
      const be = cfg().backend === 'web' ? ' · web' : '';
      const sub = recording
        ? `Yazır… ${Math.round((Date.now() - since) / 1000)}s — sol klik: bitir, orta klik: ləğv`
        : 'Boşta — sol klik: başlat' + be;
      return ['', [], 'Voice Dictate v2', sub];
    }
    Activate(x, y) { parentMain('toggle').catch(() => {}); }
    SecondaryActivate(x, y) { parentMain('cancel').catch(() => {}); }
    ContextMenu(x, y) { parentMain('toggle').catch(() => {}); }
    Scroll(delta, orientation) {}
    NewIcon() {}
    NewAttentionIcon() {}
    NewToolTip() {}
    NewStatus(s) { return s; }
  }
  const R = { signature: '', access: ACCESS_READ };
  SNI.configureMembers({
    properties: {
      Category: { ...R, signature: 's' }, Id: { ...R, signature: 's' },
      Title: { ...R, signature: 's' }, Status: { ...R, signature: 's' },
      WindowId: { ...R, signature: 'i' }, IconName: { ...R, signature: 's' },
      AttentionIconName: { ...R, signature: 's' }, OverlayIconName: { ...R, signature: 's' },
      IconThemePath: { ...R, signature: 's' }, ItemIsMenu: { ...R, signature: 'b' },
      Menu: { ...R, signature: 'o' }, ToolTip: { ...R, signature: '(sa(iiay)ss)' },
    },
    methods: {
      Activate: { inSignature: 'ii' },
      SecondaryActivate: { inSignature: 'ii' },
      ContextMenu: { inSignature: 'ii' },
      Scroll: { inSignature: 'is' },
    },
    signals: {
      NewIcon: {}, NewAttentionIcon: {}, NewToolTip: {},
      NewStatus: { signature: 's' },
    },
  });

  const sni = new SNI();
  bus.export('/StatusNotifierItem', sni);

  async function register() {
    try {
      const obj = await bus.getProxyObject('org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher');
      await obj.getInterface('org.kde.StatusNotifierWatcher').RegisterStatusNotifierItem(DBUS_NAME);
      log('tray ikonu qeydiyyatdan keçdi');
      return true;
    } catch (e) {
      log('tray qeydiyyatı alınmadı (' + e.message + '), təkrar cəhd ediləcək');
      return false;
    }
  }

  // Watcher (plasmashell) hələ qalxmayıbsa / restart olarsa yenidən qeydiyyat
  (async () => {
    for (let i = 0; i < 60; i++) {
      if (await register()) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  })();
  try {
    const dobj = await bus.getProxyObject('org.freedesktop.DBus', '/org/freedesktop/DBus');
    dobj.getInterface('org.freedesktop.DBus').on('NameOwnerChanged', (name, oldO, newO) => {
      if (name === 'org.kde.StatusNotifierWatcher' && newO) setTimeout(register, 500);
    });
  } catch {}

  // state faylını izlə → ikonu yenilə
  setInterval(() => {
    const now = stateAlive();
    if (now !== recording) {
      recording = now;
      since = now ? ((readState() || {}).startedAt || Date.now()) : 0;
      sni.NewIcon();
      sni.NewStatus(sni.Status);
      sni.NewToolTip();
    } else if (recording) {
      sni.NewToolTip(); // saniyə sayğacı
    }
  }, 500);
}

const [, , cmd = 'toggle', ...rest] = process.argv;
parentMain(cmd, rest).catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
