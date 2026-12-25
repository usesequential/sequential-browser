/**
 * sequential.js: the Sequential browser SDK. One tag for analytics AND session replay.
 * Docs: https://www.usesequential.com/docs/sequential
 *
 * THE TAG (spec §5.6.2):
 *   <script async src="https://cdn.usesequential.com/sdk/sequential/v1/sequential.js"
 *           data-key="sq_sequential_…" data-api="https://<ingest host>"></script>
 *   data-key          REQUIRED. The project's `sequential` ingest key.
 *   data-api          REQUIRED. The CDN is not the ingest host, so it cannot be derived from src.
 *   data-opt-out      optional. Start opted out (not stored). Stops replay too, and sends no
 *                     config request until optIn().
 * OPTED OUT (G-12): no id or session value is written, no cookie, no localStorage, no sessionStorage. The ids live in
 * memory and are written on optIn(). optOut() deletes them and keeps one mark, __sq_opt=1 (the choice only), so the
 * opt-out holds across page loads; optIn() deletes it. data-opt-out writes nothing.
 *   data-autocapture="false"  optional. Autocapture is on by default.
 *   data-context-cookie-domain  optional. `Domain=` for the context cookie, for a backend on another subdomain.
 *   data-cookie="off" / data-cookie-domain  optional. No visitor cookie / its `Domain=` (default: the registrable one).
 * THE VISITOR COOKIE `__sq_id_<the key's FNV-1a, 8 hex>`: the anonymous id, per project, shared by the site's subdomains;
 * ends 395 days after the id was made.
 * WITHOUT ATTRIBUTES (a loader that cannot set them, such as a GTM gallery template's injectScript), set before this
 * file loads: window.sequentialConfig = { key: 'sq_sequential_…', api: 'https://<ingest host>', release: '…' }.
 * Read once, only when this file's own tag has no data-key, and only when it is an own property of window holding a
 * plain object with a valid key; otherwise the page's tags decide, as before. api must be an https origin. Only
 * key, api, release, cookie (false: off) and cookieDomain are read.
 * THE CONTEXT COOKIE `__sq_ctx` (BE spec 2026-10-12 backend SDK §4.4): the visitor id and the session id, for the
 * site's own backend. Written while the SDK records, when the value changes or the last write is 15 minutes old.
 * Path=/; SameSite=Lax; Secure on https; Max-Age = the session idle limit; no HttpOnly; no Domain unless the tag
 * sets one. optOut() and reset() clear it.
 * The install snippet's stub queues calls in `window.sequential._q`; they replay in order below.
 *
 * DELIVERY: hand-written ES5, no build step (ruling S7). The /v1/ path floats, so every fix
 * reaches every site; vercel.json serves it with max-age=300, must-revalidate (ruling S16).
 *
 * SOURCE OF TRUTH: this file restates by hand, in the FE repo,
 *   src/lib/sdk/sequential.core.ts         identity, session, batching, transport
 *   src/lib/sdk/sequential.autocapture.ts  redaction, clicks, pageviews, form submits
 * Read the reasons there. src/lib/sdk/sequential.served.test.ts runs THIS file, so a drift
 * fails. The boot, recorder and unload wiring exist only here (spec §5.5, §5.6, BE repo
 * docs/superpowers/specs/2026-09-23-sequential-sdk-design.md). The fully commented copy of this
 * file is at FE commit cac6164; this copy keeps the code byte-for-byte the same.
 *
 * Browser APIs go through `window`/`document` and elements are duck-typed, so the file runs in
 * a test window and across realms. NOTHING HERE MAY THROW INTO THE HOST PAGE, except
 * `capture()`'s reserved-name check (§5.2 / S13).
 */
(function (injectedTag) {
  'use strict';

  function noop() {}

  function logError(message) {
    try {
      if (window.console && window.console.error) window.console.error('[sequential] ' + message);
    } catch (e) {}
  }

  function logWarn(message) {
    try {
      if (window.console && window.console.warn) window.console.warn('[sequential] ' + message);
    } catch (e) {}
  }

  // sequential.core.ts ORIGIN_REFUSED_WARNING, word for word.
  var ORIGIN_REFUSED_WARNING =
    "Events refused: this website is not on the project's allowed websites (origin_not_allowed). This page sends no more events.";

  // ─── the script tag (§5.6.2) ──────────────────────────────────────────────

  // window.sequentialConfig (see the header) is page data, and the recorder loads from its api host. So it is used
  // only when it is an OWN property of window (a polluted Object.prototype or an element named sequentialConfig is
  // not) holding a plain object, and only when its key is valid; otherwise ownTag() goes on to the page's tags. It is
  // returned as a tag-shaped object, so attr()/hasAttr() and every check below them stay the same for both paths.
  var CONFIG_KEY_PATTERN = /^sq_sequential_[A-Za-z0-9]{1,64}$/;
  var CONFIG_API_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/*$/;
  var CONFIG_NAMES = ['key', 'api', 'release', 'cookie', 'cookieDomain'];

  function ownValue(object, name) {
    return Object.prototype.hasOwnProperty.call(object, name) ? object[name] : undefined;
  }

  // Its prototype is null or an Object.prototype (of any realm: one whose own prototype is null).
  function isPlainObject(value) {
    if (!value || typeof value !== 'object') return false;
    var proto = Object.getPrototypeOf(value);
    return proto === null || Object.getPrototypeOf(proto) === null;
  }

  function configString(config, name) {
    var value = ownValue(config, name);
    return typeof value === 'string' ? value.trim() : null;
  }

  function configTag() {
    try {
      var config = ownValue(window, 'sequentialConfig');
      if (!isPlainObject(config)) return null;

      var key = configString(config, 'key');
      if (key === null || !CONFIG_KEY_PATTERN.test(key)) {
        logError(
          key === null
            ? 'window.sequentialConfig has no key; it is not used.'
            : 'window.sequentialConfig.key is not a Sequential ingest key (sq_sequential_…); it is not used.'
        );
        return null;
      }
      var values = { 'data-key': key };
      var api = configString(config, 'api');
      if (api !== null) {
        if (CONFIG_API_PATTERN.test(api)) values['data-api'] = api;
        else
          logError(
            'window.sequentialConfig.api must be an https:// origin, such as https://api.usesequential.com.'
          );
      }
      var release = configString(config, 'release');
      if (release !== null && release !== '') values['data-release'] = release;
      if (ownValue(config, 'cookie') === false) values['data-cookie'] = 'off';
      var cookieDomain = configString(config, 'cookieDomain');
      if (cookieDomain !== null) values['data-cookie-domain'] = cookieDomain;

      var unread = [];
      var names = Object.keys(config);
      for (var i = 0; i < names.length; i++) {
        if (!inList(CONFIG_NAMES, names[i])) unread.push(names[i]);
      }
      if (unread.length) {
        logWarn(
          ('window.sequentialConfig.' + unread.sort().join(', ')).slice(0, 120) +
            ': not read (only key, api, release, cookie and cookieDomain are). To hold events until consent, fire the tag after consent' +
            ' or call sequential.optOut().'
        );
      }

      return {
        getAttribute: function (name) {
          return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : null;
        },
        hasAttribute: function (name) {
          return Object.prototype.hasOwnProperty.call(values, name);
        }
      };
    } catch (e) {
      return null;
    }
  }

  function ownTag() {
    try {
      var current = document.currentScript;
      if (current && current.getAttribute && current.getAttribute('data-key')) return current;

      // Before the page-wide search, which takes ANY script[data-key], another vendor's too.
      var fromConfig = configTag();
      if (fromConfig) return fromConfig;

      var tags = document.querySelectorAll('script[data-key]');
      return tags.length ? tags[tags.length - 1] : null;
    } catch (e) {
      return null;
    }
  }

  function attr(tag, name) {
    try {
      var value = tag && tag.getAttribute ? tag.getAttribute(name) : null;
      return value == null ? null : String(value);
    } catch (e) {
      return null;
    }
  }

  function hasAttr(tag, name) {
    try {
      return !!(tag && tag.hasAttribute && tag.hasAttribute(name));
    } catch (e) {
      return false;
    }
  }

  // Sent once per request, as in sequential.core.ts.
  var SDK_LIB = 'sequential-js';
  var SDK_VERSION = '1.2.6';

  // The backend's build-identity rule (BE src/adapters/release.ts), as in sequential.core.ts.
  var RELEASE_PATTERN = /^[\x20-\x7E]{1,64}$/;
  var RELEASE_PLACEHOLDERS = ['undefined', 'null', 'none', '(null)'];

  function normalizeRelease(value) {
    if (typeof value !== 'string') return undefined;
    var s = value.trim();
    if (!RELEASE_PATTERN.test(s) || inList(RELEASE_PLACEHOLDERS, s.toLowerCase())) return undefined;
    return s;
  }

  var TAG = injectedTag || ownTag(); // injectedTag: from init() of @usesequential/browser; the script tag passes none.
  var KEY = attr(TAG, 'data-key');
  var API_HOST = attr(TAG, 'data-api');
  var AUTOCAPTURE_ENABLED = attr(TAG, 'data-autocapture') !== 'false';
  var DETECT_IDENTITY = attr(TAG, 'data-identity-text') !== 'off';
  var OPT_OUT_ATTRIBUTE = hasAttr(TAG, 'data-opt-out');
  var RELEASE_ATTRIBUTE = attr(TAG, 'data-release');
  var RELEASE = normalizeRelease(RELEASE_ATTRIBUTE);
  var COOKIE_DOMAIN = attr(TAG, 'data-context-cookie-domain');
  // No `;` or space, so the value cannot add a cookie attribute.
  if (COOKIE_DOMAIN !== null && !/^[A-Za-z0-9.-]+$/.test(COOKIE_DOMAIN)) {
    logError('data-context-cookie-domain is not a domain; the context cookie is host-only.');
    COOKIE_DOMAIN = null;
  }
  var ID_COOKIE_ON = attr(TAG, 'data-cookie') !== 'off';
  var ID_COOKIE_DOMAIN = attr(TAG, 'data-cookie-domain');
  if (ID_COOKIE_DOMAIN !== null && !/^[A-Za-z0-9.-]+$/.test(ID_COOKIE_DOMAIN)) {
    logError('data-cookie-domain is not a domain; it is not used.');
    ID_COOKIE_DOMAIN = null;
  }
  if (RELEASE_ATTRIBUTE !== null && RELEASE === undefined) {
    logError('data-release is not a release (1 to 64 printable ASCII characters); events are sent without one.');
  }

  // No key or no API: every method stays present and inert, so a bad tag never throws. Both lines say how to set the
  // values without attributes, for a loader that drops them.
  var DISABLED = false;
  var CONFIG_HELP =
    ' Loaded through Google Tag Manager or another loader that drops data-* attributes? Set window.sequentialConfig' +
    ' = { key, api } before the SDK loads: https://www.usesequential.com/docs/sequential#configure-without-attributes';
  if (!KEY) {
    logError('the script tag has no data-key — no events will be sent.' + CONFIG_HELP);
    DISABLED = true;
  } else if (!API_HOST) {
    logError(
      'the script tag has no data-api — no events will be sent. The CDN origin is not the ' +
        'ingest origin, so it cannot be guessed from this script’s own src.' +
        CONFIG_HELP
    );
    DISABLED = true;
  }

  var API = API_HOST ? String(API_HOST).replace(/\/+$/, '') : '';
  var INGEST_URL = API + '/i/v1/e';

  // ─── storage (§5.4: best-effort, never throws) ────────────────────────────

  var DISTINCT_ID_KEY = '__sq_did';
  var ACCOUNT_ID_KEY = '__sq_aid';
  var ACCOUNT_HASH_KEY = '__sq_ath';
  var SESSION_KEY = '__sq_sid';
  var OPT_OUT_KEY = '__sq_opt';
  var CONTEXT_COOKIE = '__sq_ctx';
  var CONTEXT_COOKIE_MAX = 600;
  // A live session rewrites the cookie when the last write is this old: half its Max-Age (ruling R6).
  var CONTEXT_COOKIE_REFRESH_MS = 15 * 60 * 1000;

  var REPLAY_SID_KEY = '__lx_replay_sid';

  var IDLE_LIMIT_MS = 30 * 60 * 1000;
  var ABSOLUTE_LIMIT_MS = 24 * 60 * 60 * 1000;

  var MAX_BATCH_EVENTS = 25;
  var MAX_BATCH_BYTES = 32 * 1024;
  var FLUSH_INTERVAL_MS = 5000;
  var REQUEST_TIMEOUT_MS = 10000;
  var MAX_SEND_ATTEMPTS = 3;
  var RETRY_BASE_MS = 500;
  // A 429 or a 503 overloaded: pause and hold, as sequential.core.ts holdRateLimited.
  var RATE_LIMIT_DEFAULT_SEC = 60;
  var RATE_LIMIT_MIN_SEC = 1;
  var RATE_LIMIT_MAX_SEC = 300;
  var MAX_HELD_EVENTS = 100;
  var MAX_HELD_BYTES = 128 * 1024;
  var MAX_HOLD_MS = 5 * 60 * 1000;

  var redactor = null;

  var EXCEPTION_MESSAGE_MAX = 256;
  var EXCEPTION_STACK_MAX = 2048;

  var REDACTED_FALLBACK = '[redacted]';

  var ephemeral = false;

  // G-12 (sequential.core.ts storeItem): storage stays off until the stub queue has run and the visitor is not opted
  // out, so a queued optOut() also writes nothing. Meanwhile each write waits in `held` (null removes).
  var storageOn = false;
  var held = {};
  // What optOut() deletes, with every sessionStorage key of the recorder (RECORDER_KEY): every key the SDK writes, except
  // the __sq_opt mark it then sets.
  var STORED_KEYS = [
    ['sessionStorage', '__lx_replay_park'],
    ['localStorage', '__sq_did'],
    ['localStorage', '__sq_aid'],
    ['localStorage', '__sq_ath'],
    ['localStorage', '__sq_ith'],
    ['localStorage', '__sq_clm'],
    ['sessionStorage', '__sq_sid']
  ];
  // The recorder's (BE public/replay: recorder-boot.js, heatmap.js, textfit.js). __lx_replay_park holds the recording of a
  // page left early, which the next page of the session sends: by name too, for a page that replaces sessionStorage.
  var RECORDER_KEY = /^(__lx_|sq_textfit_n:)/;

  // False only when the browser refused the write.
  function storeItem(area, key, value) {
    if (!storageOn) {
      held[area + ':' + key] = [area, key, value];
      return true;
    }
    try {
      if (area === 'cookie') return writeIdCookie(value);
      if (value === null) window[area].removeItem(key);
      else window[area].setItem(key, key === '__sq_ith' ? keepNamed(value) : value);
      return true;
    } catch (e) {
      // Almost full: the mark as 1.2.4 wrote it, without names. It is shorter, and any id beside it is read as a person's.
      return key === '__sq_ith' && /\./.test(value) && storeItem(area, key, value.replace(/^.*\./, '').replace('--', '-'));
    }
  }

  // A new mark goes before the new id. Until then the stored id, if it is a person's UUIDv7, still needs its name in the mark.
  function keepNamed(mark) {
    var id = readDistinctId();
    return id && /\./.test(mark) && UUID_V7.test(id) && hasMark(id) && !names(mark, id) ? fnv(id).toString(16) + ',' + mark : mark;
  }

  function startStorage() {
    storageOn = true;
    var writes = held;
    held = {};
    // The keys wait in the order of their first write. The browser can end between two writes, so the mark goes before a
    // person's id, as in identify(), and every removal last. Unlike here, reset() deletes the mark before the cookie.
    var last = [];
    ['__sq_ith', '__sq_clm'].forEach(function (key) {
      var w = writes['localStorage:' + key];
      if (!w || (w[2] !== null && key === '__sq_clm')) return;
      delete writes['localStorage:' + key];
      if (w[2] === null) last.push(w);
      else storeItem(w[0], w[1], w[2]);
    });
    for (var name in writes) {
      if (!Object.prototype.hasOwnProperty.call(writes, name)) continue;
      var w = writes[name];
      if (!storeItem(w[0], w[1], w[2]) && (w[1] === '__sq_did' || w[1] === '__sq_sid')) ephemeral = true;
    }
    last.forEach(function (w) {
      storeItem(w[0], w[1], w[2]);
    });
  }

  // ─── ids ──────────────────────────────────────────────────────────────────

  function fillRandom(bytes) {
    for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }

  function uuidv7(timestampMs) {
    var bytes = new Uint8Array(16);
    try {
      if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
      else fillRandom(bytes);
    } catch (e) {
      fillRandom(bytes);
    }
    var ts = Math.max(0, Math.floor(timestampMs) || 0);
    bytes[0] = Math.floor(ts / 1099511627776) & 255;
    bytes[1] = Math.floor(ts / 4294967296) & 255;
    bytes[2] = Math.floor(ts / 16777216) & 255;
    bytes[3] = Math.floor(ts / 65536) & 255;
    bytes[4] = Math.floor(ts / 256) & 255;
    bytes[5] = ts & 255;
    bytes[6] = (bytes[6] & 15) | 112;
    bytes[8] = (bytes[8] & 63) | 128;
    var hex = '';
    for (var i = 0; i < 16; i++) {
      var part = bytes[i].toString(16);
      hex += part.length === 1 ? '0' + part : part;
    }
    return (
      hex.slice(0, 8) +
      '-' +
      hex.slice(8, 12) +
      '-' +
      hex.slice(12, 16) +
      '-' +
      hex.slice(16, 20) +
      '-' +
      hex.slice(20)
    );
  }

  // ─── the visitor cookie __sq_id (core.ts writeIdCookie) ──────────────────

  var ID_COOKIE = '__sq_id_' + ('0000000' + fnv(String(KEY)).toString(16)).slice(-8);
  var CLAIM_KEY = '__sq_clm';
  var UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f-]{21}$/;
  var idDomain;

  function idTime(id) {
    return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  }

  function idLeft(id) {
    return idTime(id) + 395 * 864e5 - Date.now();
  }

  function liveId(id) {
    return UUID_V7.test(id) && idLeft(id) > 0 ? id : null;
  }

  function getCookie(name) {
    var m = String(document.cookie).match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m && m[1];
  }

  function setCookie(name, value, age, domain) {
    document.cookie =
      name +
      '=' +
      value +
      '; Path=/; Max-Age=' +
      age +
      '; SameSite=Lax' +
      (domain ? '; Domain=' + domain : '') +
      (window.location.protocol === 'https:' ? '; Secure' : '');
  }

  // null clears it on every parent. Else data-cookie-domain, or the shortest parent the browser keeps it on: never a
  // public suffix (co.uk, vercel.app), which a browser refuses. None on an IP or a single-label host.
  function writeIdCookie(id) {
    var h = String(window.location.hostname).toLowerCase();
    var l = h.split('.');
    var d = [];
    var age = id && Math.floor(idLeft(id) / 1000);
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) && !/^[\d.]+$/.test(h))
      for (var i = l.length - 2; i >= 0; i--) d.push(l.slice(i).join('.'));
    if (id === null) {
      d = d.concat(ID_COOKIE_DOMAIN || []);
      for (i = 0; i < d.length; i++) setCookie(ID_COOKIE, '', 0, d[i]);
    } else if (ID_COOKIE_ON && liveId(id) && getCookie(ID_COOKIE) !== id) {
      if (idDomain === undefined)
        for (idDomain = ID_COOKIE_DOMAIN, i = 0; !idDomain && i < d.length; i++) {
          setCookie(ID_COOKIE, id, age, d[i]);
          if (getCookie(ID_COOKIE) === id) idDomain = d[i];
        }
      if (idDomain) setCookie(ID_COOKIE, id, age, idDomain);
    }
    return true;
  }

  // ─── identity (§5.4) ──────────────────────────────────────────────────────

  var memoryDistinctId = null;

  function readDistinctId() {
    try {
      return window.localStorage.getItem(DISTINCT_ID_KEY);
    } catch (e) {
      ephemeral = true;
      return memoryDistinctId;
    }
  }

  function writeDistinctId(id) {
    memoryDistinctId = id;
    if (!storeItem('localStorage', DISTINCT_ID_KEY, id)) ephemeral = true;
  }

  // A held write first: before the stub queue has run, a repeat identify() or account() must see the first one's hash.
  function readLocal(key, fallback) {
    var waiting = held['localStorage:' + key];
    if (waiting) return waiting[2];
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return fallback;
    }
  }

  function writeLocal(key, value) {
    storeItem('localStorage', key, value);
  }

  // ─── account (sequential.core.ts accountIdOf / accountTraitsOf / accountHash; BE #429 is the contract) ───

  var ACCOUNT_ID_MAX = 200;
  var ACCOUNT_TRAITS_MAX_KEYS = 50;
  var ACCOUNT_TRAIT_KEY_MAX = 100;
  var ACCOUNT_TRAIT_VALUE_MAX = 1000;

  function accountIdOf(value) {
    var s;
    if (typeof value === 'string') s = value;
    else if (typeof value === 'number' && isFinite(value)) s = String(value);
    else return null;
    s = s.replace(/^\s+|\s+$/g, '');
    return s.length > 0 && s.length <= ACCOUNT_ID_MAX ? s : null;
  }

  function accountTraitsOf(value) {
    var out = [];
    if (!value || typeof value !== 'object' || Object.prototype.toString.call(value) === '[object Array]') return out;
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length && out.length < ACCOUNT_TRAITS_MAX_KEYS; i++) {
      var name = keys[i];
      var raw = value[name];
      if (name.length === 0 || name.length > ACCOUNT_TRAIT_KEY_MAX) continue;
      var v;
      if (typeof raw === 'string') v = raw;
      else if ((typeof raw === 'number' && isFinite(raw)) || typeof raw === 'boolean') v = String(raw);
      else continue;
      if (v.length > ACCOUNT_TRAIT_VALUE_MAX) continue;
      out.push({ name: name, value: v });
    }
    return out;
  }

  function accountHash(id, traits) {
    var pairs = [];
    for (var i = 0; i < traits.length; i++) pairs.push([traits[i].name, traits[i].value]);
    return fnv(JSON.stringify([id, pairs])).toString(16);
  }

  // FNV-1a, 32 bits.
  function fnv(text) {
    var h = 0x811c9dc5;
    for (var j = 0; j < text.length; j++) {
      h ^= text.charCodeAt(j);
      h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
    }
    return h;
  }

  // __sq_ith: a hash of the last identify id + traits sent (keys sorted, values as JSON), never the traits themselves.
  function identifyHash(id, props) {
    var keys = Object.keys(props).sort();
    var pairs = [];
    for (var i = 0; i < keys.length; i++) {
      var v = JSON.stringify(props[keys[i]]);
      pairs.push([keys[i], v === undefined ? '' : v]);
    }
    return fnv(JSON.stringify([id, pairs])).toString(16);
  }

  // '<fnv of the id it belongs to>.<hash of the last identify(), or 0>', and '-' at the end when the anonymous id is somebody
  // else's ('--': and its claim was only kept, see keepClaim). It can name two ids, 'a,b.hash' (keepNamed). Up to 1.2.4 it
  // named none: it belongs to the id that is stored.
  var IDENTIFY_HASH_KEY = '__sq_ith';
  var memoryIdentifyHash = null;
  var accountId = null;
  var memoryAccountHash = null;
  try {
    accountId = accountIdOf(readLocal(ACCOUNT_ID_KEY, null));
  } catch (e) {
    accountId = null;
  }

  // '1', or the '2' that a second optOut() writes for a moment
  function isOptOut(value) {
    return value === '1' || value === '2';
  }

  function readOptOut() {
    try {
      return isOptOut(window.localStorage.getItem(OPT_OUT_KEY));
    } catch (e) {
      return false;
    }
  }

  // ─── session (§5.4: 30 min idle OR 24 h absolute, whichever comes first) ───

  var memorySession = null;

  function readSession() {
    var raw;
    try {
      raw = window.sessionStorage.getItem(SESSION_KEY);
    } catch (e) {
      ephemeral = true;
      return memorySession;
    }
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.id === 'string' &&
        typeof parsed.startedAt === 'number' &&
        typeof parsed.lastActivity === 'number'
      ) {
        return { id: parsed.id, startedAt: parsed.startedAt, lastActivity: parsed.lastActivity };
      }
    } catch (e) {}
    return null;
  }

  function writeSession(record) {
    memorySession = record;
    if (!storeItem('sessionStorage', SESSION_KEY, JSON.stringify(record))) ephemeral = true;
    publishReplaySessionId(record.id);
  }

  var publishedSessionId = null;

  // The recorder reads __lx_replay_sid as a PLAIN id once at boot, so publish on every rotation:
  // the next page load then pins the id analytics uses (orig. comment at cac6164).
  function publishReplaySessionId(id) {
    if (!id || id === publishedSessionId) return;
    publishedSessionId = id;
    storeItem('sessionStorage', REPLAY_SID_KEY, id);
  }

  function startNewSession(t) {
    var fresh = { id: uuidv7(t), startedAt: t, lastActivity: t };
    writeSession(fresh);
    return fresh;
  }

  var optedOut = readOptOut() || OPT_OUT_ATTRIBUTE;
  var optOutAt = 0; // when this page was free again after an optOut(); NaN: not yet
  var optOuts = 0; // a batch sent before an optOut() is never sent again, not even after an optIn()
  var markStuck = false; // optIn() could not delete the stored choice: do not read it again on this page
  var optOutQueued = false; // the install stub's queue still holds an optOut(): send nothing before it
  // Tells a recorder that the page loads with its own tag, which cannot see the npm package's `optOut: true`. An earlier
  // optIn() on this page (false) stands, and the hook is not called: an optIn() at once then keeps a running recorder.
  try {
    if (OPT_OUT_ATTRIBUTE && window.__lxReplayOptedOut !== false) window.__lxReplayOptedOut = true;
  } catch (e) {}

  var stopped = false;
  var distinctId;
  var session;

  // idLink: $sq_alias (the cookie's id replaced this host's), or $identify (claims the cookie's id for this host's person).
  var anonId = null;
  // The person anonId is linked to: null for nobody, '' for somebody else than the stored person (__sq_ith ends in '-', or an
  // opt-out has deleted it and kept the claim).
  var anonOwner = null;
  var claimHeld = false; // this page kept the claim although the current person could still send the link again
  var idLink = null;
  var foundMark = null; // a mark beside an anonymous id when the page loads: only the person whom it names may claim the id

  try {
    distinctId = readDistinctId();
    var cookieId = null;
    try {
      cookieId = (ID_COOKIE_ON && liveId(getCookie(ID_COOKIE))) || null;
    } catch (e) {}
    if (!distinctId || (UUID_V7.test(distinctId) && !hasMark(distinctId))) {
      // The newer id wins (UUIDv7s sort by time; a tie breaks alike on every host); the older is linked onto it.
      var own = liveId(distinctId);
      var older = own && cookieId && own !== cookieId && (own < cookieId ? own : cookieId);
      // Not a claimed one: it has a person already, whose visits would go to the next one (a reset() that was cut).
      // Nor when a mark stands beside an anonymous id: the visitor belongs to the person whom the mark names.
      foundMark = readLocal(IDENTIFY_HASH_KEY, null);
      if (foundMark == null && older && String(readLocal(CLAIM_KEY, null)).slice(0, 36) !== older) idLink = ['$sq_alias', { $prev_anon_id: older }];
      anonId = older && older === cookieId ? own : cookieId || own || uuidv7(Date.now());
      // The mark is about the visitor that it was found with, not about one that has replaced it (a reset() on a sibling host).
      // A reset() here that was cut had still to delete it.
      if (older && anonId === own) writeLocal(IDENTIFY_HASH_KEY, null);
      if (older) foundMark = null;
      if (foundMark != null) anonOwner = '';
      if (anonId !== distinctId) writeDistinctId((distinctId = anonId));
    } else {
      // No cookie: the id this host claimed.
      // '--' in the mark: the claim was only kept. The claim itself stays readable for 1.2.3 (1.2.4 wrote the '-' there).
      var claimed = readLocal(CLAIM_KEY, null);
      claimHeld = /--$/.test(readLocal(IDENTIFY_HASH_KEY, null));
      anonId = cookieId || (!claimHeld && liveId(claimed)) || uuidv7(Date.now());
      // '-': somebody else's, never brought back as the id.
      if (claimed === anonId + '-') anonOwner = '';
      else if (claimed === anonId) anonOwner = /[\da-f]$/.test(readLocal(IDENTIFY_HASH_KEY, null)) ? distinctId : '';
      else if (cookieId) idLink = ['$identify', { $anon_distinct_id: cookieId }];
      else anonOwner = distinctId;
    }
    if (anonId !== cookieId) storeItem('cookie', ID_COOKIE, anonId);
    session = readSession();
    if (!session) session = startNewSession(Date.now());
    else publishReplaySessionId(session.id);
  } catch (e) {
    ephemeral = true;
    var bootTime = Date.now();
    anonId = distinctId = uuidv7(bootTime);
    memoryDistinctId = distinctId;
    session = { id: uuidv7(bootTime), startedAt: bootTime, lastActivity: bootTime };
    memorySession = session;
  }

  // ─── the context cookie __sq_ctx (sequential.core.ts syncContextCookie) ───
  // It keeps the anonymous id identify() sent as $anon_distinct_id; after a reload it carries the stored id (core.ts).

  var contextDistinctId = distinctId;
  var contextOn = false;
  var contextWritten = null;
  var contextWrittenAt = 0;

  function writeContextCookie(value) {
    contextWritten = value;
    contextWrittenAt = Date.now();
    try {
      setCookie(CONTEXT_COOKIE, value, value ? IDLE_LIMIT_MS / 1000 : 0, COOKIE_DOMAIN);
    } catch (e) {}
  }

  // Before this page wrote one, a clear is for a cookie an earlier page left: only when it is there.
  function clearContextCookie() {
    if (contextWritten === '' || DISABLED) return;
    if (contextWritten === null && !hasContextCookie()) return;
    writeContextCookie('');
  }

  function hasContextCookie() {
    try {
      return (';' + document.cookie).replace(/\s/g, '').indexOf(';' + CONTEXT_COOKIE + '=') !== -1;
    } catch (e) {
      return true;
    }
  }

  function syncContextCookie() {
    if (!contextOn || optedOut || stopped) return;
    // A stored session that has ended is not current: the next event starts a new one and writes that.
    var t = Date.now();
    if (t - session.lastActivity >= IDLE_LIMIT_MS || t - session.startedAt >= ABSOLUTE_LIMIT_MS) return;
    var value = encodeURIComponent(
      'v1;d=' + encodeURIComponent(contextDistinctId) + ';s=' + encodeURIComponent(session.id)
    );
    if (value.length > CONTEXT_COOKIE_MAX) value = '';
    // The same value again gives the cookie a fresh Max-Age. A clear ('') is never repeated.
    var refresh = value !== '' && t - contextWrittenAt >= CONTEXT_COOKIE_REFRESH_MS;
    if (value !== contextWritten || refresh) writeContextCookie(value);
  }

  function touchSession() {
    var t = Date.now();
    var idleExpired = t - session.lastActivity >= IDLE_LIMIT_MS;
    var absoluteExpired = t - session.startedAt >= ABSOLUTE_LIMIT_MS;
    if (idleExpired || absoluteExpired) {
      session = startNewSession(t);
    } else {
      session = { id: session.id, startedAt: session.startedAt, lastActivity: t };
      writeSession(session);
    }
    syncContextCookie();
    return session.id;
  }

  // ─── transport (§5.5) ─────────────────────────────────────────────────────

  var superProps = {};
  var queue = [];
  var queueBytes = 0;
  var flushTimer = null;
  var pauseTimer = null;
  // Refused batches, oldest first, each kept whole and resent one request each: the backend sees the same ids again and
  // stores a batch that did land once (BE src/ingest/dedup.ts).
  var heldBatches = [];
  // When each held event was first refused, as two parallel arrays (not a WeakMap: this file is ES5), at most
  // 2 x MAX_HELD_EVENTS long: more than can be held at once.
  var refusedEvents = [];
  var refusedAt = [];

  function assign(target, source) {
    if (!source) return target;
    for (var key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) target[key] = source[key];
    }
    return target;
  }

  function byteLength(value) {
    try {
      if (window.TextEncoder) return new window.TextEncoder().encode(value).length;
    } catch (e) {}

    return value.length;
  }

  function timeoutSignal() {
    try {
      if (window.AbortSignal && window.AbortSignal.timeout) {
        return window.AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      }
    } catch (e) {}
    return undefined;
  }

  function scheduleFlushTimer() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      flush();
    }, FLUSH_INTERVAL_MS);
  }

  function clearFlushTimer() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function buildEnvelope(events) {
    try {
      return JSON.stringify({ key: KEY, sent_at: new Date(Date.now()).toISOString(), lib: SDK_LIB, lib_version: SDK_VERSION, events: events });
    } catch (e) {
      return null;
    }
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function canSend() {
    try {
      return typeof window.fetch === 'function';
    } catch (e) {
      return false;
    }
  }

  function postOnce(body) {
    try {
      return window
        .fetch(INGEST_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body,
          signal: timeoutSignal()
        })
        .then(
          function (res) {
            return res;
          },
          function () {
            return null;
          }
        );
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function refusalCode(res) {
    return Promise.resolve()
      .then(function () {
        return res.json();
      })
      .then(
        function (b) {
          return !!b && typeof b.error === 'string' ? b.error : null;
        },
        function () {
          return null;
        }
      );
  }

  function stopSending() {
    stopped = true;
    clearContextCookie();
    queue = [];
    queueBytes = 0;
    heldBatches = [];
    clearFlushTimer();
    if (pauseTimer !== null) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
  }

  // A refusal's JSON body, read ONCE (a fetch Response body can be read only once), or null (sequential.core.ts bodyOf).
  function bodyOf(res) {
    return Promise.resolve()
      .then(function () {
        return res.json();
      })
      .then(
        function (b) {
          return b && typeof b === 'object' ? b : null;
        },
        function () {
          return null;
        }
      );
  }

  function retryAfterSecOf(res, b) {
    var sec = b && typeof b.retry_after_sec === 'number' ? b.retry_after_sec : NaN;
    if (!isFinite(sec)) {
      try {
        var h = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
        if (h != null && /^\s*\d+\s*$/.test(h)) sec = Number(h);
      } catch (e) {}
    }
    if (!isFinite(sec)) sec = RATE_LIMIT_DEFAULT_SEC;
    return Math.min(RATE_LIMIT_MAX_SEC, Math.max(RATE_LIMIT_MIN_SEC, Math.ceil(sec)));
  }

  function sizeOf(e) {
    try {
      return byteLength(JSON.stringify(e));
    } catch (err) {
      return 0;
    }
  }

  // Drop the oldest waiting events (held batches first, then the queue) until what waits fits the caps. Only while paused.
  function trimHeld() {
    var count = queue.length;
    var bytes = queueBytes;
    var i, j;
    for (i = 0; i < heldBatches.length; i++) {
      count += heldBatches[i].length;
      for (j = 0; j < heldBatches[i].length; j++) bytes += sizeOf(heldBatches[i][j]);
    }
    while (count > MAX_HELD_EVENTS || (count > 1 && bytes > MAX_HELD_BYTES)) {
      var dropped;
      if (heldBatches.length > 0) {
        dropped = heldBatches[0].shift();
        if (heldBatches[0].length === 0) heldBatches.shift();
      } else {
        dropped = queue.shift();
        queueBytes -= sizeOf(dropped);
      }
      count--;
      bytes -= sizeOf(dropped);
    }
  }

  function holdRateLimited(events, sec, era) {
    if (stopped || era !== optOuts) return;
    var now = Date.now();
    var keep = [];
    for (var i = 0; i < events.length; i++) {
      var k = refusedEvents.indexOf(events[i]);
      if (k === -1) {
        refusedEvents.push(events[i]);
        refusedAt.push(now);
        keep.push(events[i]);
      } else if (now - refusedAt[k] < MAX_HOLD_MS) {
        keep.push(events[i]);
      }
    }
    while (refusedEvents.length > 2 * MAX_HELD_EVENTS) {
      refusedEvents.shift();
      refusedAt.shift();
    }
    if (keep.length > 0) heldBatches.unshift(keep);
    clearFlushTimer();
    if (pauseTimer !== null) clearTimeout(pauseTimer);
    pauseTimer = setTimeout(function () {
      pauseTimer = null;
      flush();
    }, sec * 1000);
    trimHeld();
  }

  // Read before every send: another copy of the SDK on this page, or another tab while this page was in the Back cache,
  // stores the choice and no storage event comes here.
  function optedOutNow() {
    if (!optedOut && !markStuck && readOptOut()) stopAll();
    return optedOut;
  }

  function attemptSend(body, attempt, events) {
    if (optedOutNow()) return Promise.resolve();
    var era = optOuts;
    function retry() {
      if (attempt >= MAX_SEND_ATTEMPTS) return;
      return sleep(RETRY_BASE_MS * Math.pow(2, attempt - 1)).then(function () {
        if (!stopped && era === optOuts) return attemptSend(body, attempt + 1, events);
      });
    }
    return postOnce(body).then(function (res) {
      if (res) {
        if (res.ok) return;

        if (res.status === 429) {
          return bodyOf(res).then(function (b) {
            holdRateLimited(events, retryAfterSecOf(res, b), era);
          });
        }
        // The backend is shedding load: hold and wait like a 429. Any other 503 keeps the quick retry.
        if (res.status === 503) {
          return bodyOf(res).then(function (b) {
            if (b && b.error === 'overloaded') {
              holdRateLimited(events, retryAfterSecOf(res, b), era);
              return;
            }
            return retry();
          });
        }
        if (res.status === 401) return;
        if (res.status === 402) {
          return refusalCode(res).then(function (code) {
            if (code && code.indexOf('billing_') === 0) stopSending();
          });
        }
        if (res.status === 403) {
          return refusalCode(res).then(function (code) {
            if (code !== 'origin_not_allowed' || stopped) return;
            stopSending();
            logWarn(ORIGIN_REFUSED_WARNING);
          });
        }

        if (res.status < 500) return;
      }
      return retry();
    });
  }

  function sendEvents(events) {
    if (!canSend()) return Promise.resolve();
    var body = buildEnvelope(events);
    if (body === null) return Promise.resolve();
    return attemptSend(body, 1, events)['catch'](noop);
  }

  function flush() {
    try {
      if (optOutQueued || (queue.length === 0 && heldBatches.length === 0)) return Promise.resolve();
      clearFlushTimer();
      // Paused by a 429: the pause's own timer flushes what is held when it ends.
      if (pauseTimer !== null) return Promise.resolve();
      // Held batches first, each as it was refused; a refusal on the way pauses again and keeps the rest held.
      if (heldBatches.length > 0) {
        return sendEvents(heldBatches.shift()).then(function () {
          if (pauseTimer !== null || stopped) return;
          return flush();
        });
      }
      var events = queue;
      queue = [];
      queueBytes = 0;
      return sendEvents(events);
    } catch (e) {
      return Promise.resolve();
    }
  }

  function drain() {
    try {
      if (DISABLED || stopped || optedOutNow()) return null;
      if (queue.length === 0 && heldBatches.length === 0) return null;
      clearFlushTimer();
      // The page is going: what is held goes in the one beacon too, oldest first.
      var events = [];
      for (var i = 0; i < heldBatches.length; i++) events = events.concat(heldBatches[i]);
      events = events.concat(queue);
      heldBatches = [];
      queue = [];
      queueBytes = 0;
      var body = buildEnvelope(events);
      if (body === null) return null;
      return { url: INGEST_URL, body: body };
    } catch (e) {
      return null;
    }
  }

  function captureInternal(name, props, at) {
    try {
      if (optedOut || DISABLED || stopped) return;
      var sessionId = touchSession();

      var eventProps = {};
      var url = currentUrl();
      if (url !== undefined) eventProps.$current_url = url;
      // Before super properties and the call's props, so register({ $release }) still wins.
      if (RELEASE !== undefined) eventProps.$release = RELEASE;
      eventProps = assign(assign(eventProps, superProps), props);

      if (ephemeral) eventProps.$ephemeral_id = true;

      // `at`: a dead click is known 2.5 s after it happened, and is dated at the click.
      var now = typeof at === 'number' ? at : Date.now();
      var outgoing = {
        event: name,
        uuid: uuidv7(now),
        ts: new Date(now).toISOString(),
        distinct_id: distinctId,
        session_id: sessionId,
        props: eventProps
      };
      if (accountId !== null) outgoing.account_id = accountId;

      var size;
      try {
        // Queued as it is now: the page may change its objects before the batch goes.
        size = JSON.stringify(outgoing);
        outgoing = JSON.parse(size);
        size = byteLength(size);
      } catch (e) {
        return;
      }

      queue.push(outgoing);
      queueBytes += size;
      if (pauseTimer !== null) trimHeld();

      if (queue.length >= MAX_BATCH_EVENTS || queueBytes >= MAX_BATCH_BYTES) {
        clearFlushTimer();
        flush();
      } else {
        scheduleFlushTimer();
      }
    } catch (e) {}
  }

  // ─── the public surface (§5.1, §5.2) ──────────────────────────────────────

  function capture(event, props) {
    if (typeof event === 'string' && event.charAt(0) === '$') {
      throw new Error(
        'Sequential: "' +
          event +
          '" is a reserved event name — event names starting with "$" are reserved for ' +
          "Sequential's own events. Choose a different name for your own event."
      );
    }
    captureInternal(event, props);
  }

  // ─── identity text (spec #475 §6, as sequential.core.ts) ───
  var idWords = [];
  var idEmails = [];

  function idTokens(text) {
    var s = String(text);
    return (s.normalize ? s.normalize('NFKC') : s).toLowerCase().split(/[\s!-\/:-@[-`{-~]+/);
  }

  function learnIdentity(id, props) {
    if (id !== distinctId) idWords = idEmails = [];
    if (id.indexOf('@') > 0) idEmails.push(id.toLowerCase());
    for (var k in props) {
      var v = props[k];
      if (typeof v == 'string') {
        if (/e-?mail/i.test(k)) idEmails.push(v.toLowerCase());
        else if (/^\$?name$|(first|last|full|display|nick|given|family)[_-]?name$|surname$/i.test(k)) idWords = idWords.concat(idTokens(v));
      }
    }
  }

  function namesPerson(text) {
    var w = idTokens(text);
    for (var i = 0; i < idEmails.length; i++) if (String(text).toLowerCase().indexOf(idEmails[i]) >= 0) return true;
    for (i = 0; i < w.length; i++) if (w[i].length > 2 && inList(idWords, w[i])) return true;
  }

  // Account UI (the element or its 3 nearest ancestors):
  // as in sequential.autocapture.ts.
  // `profile` alone is not
  // account UI
  // (2026-10-26).
  var ACCOUNT_WORD = /(\b|_)(avatar|account|user[-_]?menu|profile[-_](menu|dropdown|button|avatar)|(my|user)[-_]profile)(\b|_)/;
  var ACCOUNT_LABEL = /^(account|user|profile)$|\b(my|your|open) (account|profile)\b|\b(user|account|profile)( navigation)? (menu|dropdown|options)\b/;
  function inAccountUi(node) {
    for (var i = 0; node && node.getAttribute && i++ < 4; node = node.parentNode) {
      if (ACCOUNT_WORD.test((node.getAttribute('class') + ' ' + node.id + ' ' + node.getAttribute('data-testid')).toLowerCase())) return true;
      var label = String(node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').replace(/^ | $/g, '').toLowerCase();
      if (label && ACCOUNT_LABEL.test(label)) return true;
    }
  }

  learnIdentity(String(distinctId));

  function sendIdLink() {
    try {
      if (!idLink || optedOut || DISABLED) return;
      captureInternal(idLink[0], idLink[1]);
      if (idLink[0] === '$identify') {
        writeLocal(CLAIM_KEY, anonId);
        anonOwner = distinctId;
      }
      idLink = null;
    } catch (e) {}
  }

  // A mark of another id does not count: the browser can end between the mark and the id, also beside an id that another tab
  // stored. Only for a page load: identify() heeds every mark, which then is another tab's person.
  function hasMark(id) {
    var mark = readLocal(IDENTIFY_HASH_KEY, null);
    return mark != null && (mark.indexOf('.') < 0 || names(mark, id));
  }

  function names(mark, id) {
    return mark.split('.')[0].split(',').indexOf(fnv(id).toString(16)) >= 0;
  }

  function writeMark(hash, held) {
    writeLocal(IDENTIFY_HASH_KEY, fnv(distinctId).toString(16) + '.' + hash + (held ? (claimHeld ? '--' : '-') : ''));
  }

  function writeIdentifyHash(hash) {
    memoryIdentifyHash = hash;
    var others = anonOwner !== null && anonOwner !== distinctId;
    if (others && readLocal(CLAIM_KEY, null) !== anonId) claimHeld = true;
    writeMark(hash, others);
  }

  function identify(newDistinctId, props) {
    try {
      if (optedOut || DISABLED) return;
      if (typeof newDistinctId !== 'string' || newDistinctId.length === 0) return;
      learnIdentity(newDistinctId, props);
      var previous = distinctId;
      var hasTraits = props !== undefined && props !== null && typeof props === 'object' && Object.keys(props).length > 0;
      // __sq_ith is written on every identify, with no traits too: a stored one says the stored id is a person's.
      var hash = identifyHash(newDistinctId, hasTraits ? props : {});
      var stored = readLocal(IDENTIFY_HASH_KEY, memoryIdentifyHash);
      if (stored) stored = stored.replace(/^.*\.|-+$/g, '');
      // '0' (forgetStorage) is for the next page only: this one knows whose its id is.
      if (stored === '0') stored = null;
      if (previous === newDistinctId) {
        // Same person again (a reload): changed traits still go out; the same traits, or none, send nothing. None
        // keeps the stored hash, and writes one only where there is none (an id identified before ith was always set).
        if (hasTraits ? hash === stored : stored !== null && stored !== undefined) return;
        // Another tab has called reset(): the stored id is a new visitor, and the mark says that it is not this person's.
        if (readLocal(DISTINCT_ID_KEY, distinctId) === distinctId) writeIdentifyHash(hash);
        else writeMark((memoryIdentifyHash = hash), true);
        if (hasTraits) captureInternal('$identify', assign({}, props));
        return;
      }
      // A found mark with '-' names somebody who came after the visitor's own person.
      var claims =
        previous === anonId &&
        (foundMark ? names(foundMark, newDistinctId) && !/-$/.test(foundMark) : stored === null || stored === undefined);
      distinctId = newDistinctId;

      var merged = assign({}, props);
      // Only this page's own anonymous id is claimed. Any other previous id is a person's, also when the mark (__sq_ith)
      // is gone: an optOut() deletes it, and so does another tab.
      if (claims) {
        contextDistinctId = previous;
        merged.$anon_distinct_id = previous;
        anonOwner = newDistinctId;
      } else {
        // Another person on this browser (no reset): the previous id is a person, not an anonymous visitor, so it is
        // no claim. Sent as one, it moved that person's history to this one (the People duplicate, 2026-10-23).
        contextDistinctId = newDistinctId;
      }
      writeIdentifyHash(hash); // before the claim: it says whose visitor this is if the browser ends here
      if (claims) writeLocal(CLAIM_KEY, previous);
      // The claim is held before the id changes and let go after it: the browser can end in between, and a page that finds
      // no claim links the anonymous id to the person it finds.
      var holds = anonOwner !== newDistinctId;
      if (holds) keepClaim();
      writeDistinctId(newDistinctId); // after its mark, as in forgetStorage
      captureInternal('$identify', merged);
      if (!holds) keepClaim();
    } catch (e) {}
  }

  // After an optOut() the claim is gone and the next page links anonId to the person it finds: right for its owner, whose
  // link the opt-out may have dropped, and wrong for anybody else. Not when another tab has replaced the cookie.
  function keepClaim() {
    try {
      if (anonOwner === null || getCookie(ID_COOKIE) !== anonId) return;
    } catch (e) {
      return; // cookies throw: identify() goes on
    }
    if (anonOwner !== distinctId && readLocal(CLAIM_KEY, null) !== anonId) {
      claimHeld = true;
      writeLocal(CLAIM_KEY, anonId);
    } else if (anonOwner === distinctId && claimHeld) {
      claimHeld = false;
      writeLocal(CLAIM_KEY, null);
    }
  }

  // $account on an id change (empty traits too) or on traits that differ from the last sent (__sq_ath).
  function account(rawId, rawTraits) {
    try {
      if (optedOut || DISABLED) return;
      var id = accountIdOf(rawId);
      if (id === null) {
        logError('account() needs an id of 1 to ' + ACCOUNT_ID_MAX + ' characters (a string or a number); the call was ignored.');
        return;
      }
      var traits = rawTraits === undefined ? [] : accountTraitsOf(rawTraits);
      var hash = accountHash(id, traits);
      var changed = id !== accountId;
      var lastHash = readLocal(ACCOUNT_HASH_KEY, memoryAccountHash);
      accountId = id;
      writeLocal(ACCOUNT_ID_KEY, id);
      if (!changed && (rawTraits === undefined || hash === lastHash)) return;
      memoryAccountHash = hash;
      writeLocal(ACCOUNT_HASH_KEY, hash);
      var props = {};
      for (var i = 0; i < traits.length; i++) props[traits[i].name] = traits[i].value;
      captureInternal('$account', { account_props: props });
    } catch (e) {}
  }

  function register(props) {
    try {
      superProps = assign(assign({}, superProps), props);
    } catch (e) {}
  }

  function unregister(propKey) {
    try {
      var next = assign({}, superProps);
      delete next[propKey];
      superProps = next;
    } catch (e) {}
  }

  function reset() {
    try {
      superProps = {};
      memoryDistinctId = null;
      idWords = idEmails = [];
      accountId = null;
      memoryAccountHash = null;
      memoryIdentifyHash = null;
      writeLocal(ACCOUNT_ID_KEY, null);
      writeLocal(ACCOUNT_HASH_KEY, null);
      // The newer id wins on a sibling host, and on the next page if the browser ends below. So if the clock went back and the
      // cookie's id is ahead of it by less than a day, the new one is later than that id, by a random time. The time is a share of
      // what is left of the day (up to a minute), so many calls in a row do not get over it.
      var now = Date.now();
      try {
        var seen = idTime(String(getCookie(ID_COOKIE)));
        if (seen > now && seen < now + 864e5) now = seen + 1 + (Math.random() * (now + 864e5 - seen)) / 1440;
      } catch (e) {}
      anonId = distinctId = uuidv7(now);
      writeDistinctId(distinctId);
      // If the browser ends below, the next page must not link the visitor of the cookie (another tab's) to the new one: it
      // counts as claimed.
      try {
        var last = getCookie(ID_COOKIE);
        if (readLocal(IDENTIFY_HASH_KEY, null) !== null && readLocal(CLAIM_KEY, null) !== last) writeLocal(CLAIM_KEY, last);
      } catch (e) {}
      writeLocal(IDENTIFY_HASH_KEY, null); // before the cookie: beside the new id and its cookie it would look like a claim
      storeItem('cookie', ID_COOKIE, anonId);
      writeLocal(CLAIM_KEY, null);
      idLink = anonOwner = foundMark = null;
      claimHeld = false;
      session = startNewSession(Date.now());
      clearContextCookie();
      contextDistinctId = distinctId;
      syncContextCookie();
    } catch (e) {}
  }

  function optOut() {
    stopAll(true);
  }

  // optOut() without the write: for a choice that another tab or copy stored. That tab can have opted in again, which a
  // browser may show here only later, so writing it back would opt the visitor out again.
  function stopAll(store) {
    try {
      optedOut = true;
      optOuts++;
      markStuck = false;
      // C1: the recorder stops first (BE recorder-boot.js): the hook stops a running one and drops what it holds. The page
      // flag reaches one still loading, and stands in for a storage write that failed.
      try {
        window.__lxReplayOptOut();
      } catch (e) {}
      try {
        window.__lxReplayOptedOut = true;
      } catch (e) {}
      // The one key an opted-out visitor keeps: the choice, with no id (G-12). Before the ids go: the browser can end between
      // two writes, and the next page then finishes this.
      try {
        if (store) {
          // Another value first, so that the write is always a change. '2' is an opt-out too (readOptOut).
          if (readOptOut()) window.localStorage.setItem(OPT_OUT_KEY, '2');
          window.localStorage.setItem(OPT_OUT_KEY, '1');
          optOutAt = NaN; // until the page is free again
          setTimeout(function () {
            optOutAt = Date.now();
          }, 0);
        }
      } catch (e) {}
      flushOpenSignals(); // an open rage burst or dead click ends unsent

      queue = [];
      queueBytes = 0;
      heldBatches = [];
      dropEarlyErrors();
      clearFlushTimer();
      clearContextCookie();
      try {
        writeIdCookie(null);
      } catch (e) {}
      forgetStorage();
    } catch (e) {}
  }

  // G-12: delete the ids the SDK stored and write none while opted out. They wait for optIn(), so they hold for this page.
  function forgetStorage() {
    storageOn = false;
    held = {};
    for (var i = 0; i < STORED_KEYS.length; i++) {
      try {
        window[STORED_KEYS[i][0]].removeItem(STORED_KEYS[i][1]);
      } catch (e) {}
    }
    try {
      var tab = window.sessionStorage;
      var names = []; // all of them first: a removal can change the order of key()
      for (var j = 0; j < tab.length; j++) names.push(tab.key(j));
      names.forEach(function (name) {
        if (RECORDER_KEY.test(name)) tab.removeItem(name);
      });
    } catch (e) {}
    claimHeld = anonOwner !== null && anonOwner !== distinctId;
    if (claimHeld) writeLocal(CLAIM_KEY, anonId);
    // The id stays a person's: without a mark the next page takes a UUIDv7 for an anonymous id. So the mark is written
    // first: the browser can end between two writes.
    if (distinctId !== anonId) writeMark('0', claimHeld);
    writeDistinctId(distinctId);
    storeItem('cookie', ID_COOKIE, anonId);
    writeSession(session);
    if (publishedSessionId) storeItem('sessionStorage', REPLAY_SID_KEY, publishedSessionId);
    if (accountId !== null) writeLocal(ACCOUNT_ID_KEY, accountId);
  }

  // The errors the install stub kept for the recorder: an optIn() before it boots sends none from before.
  function dropEarlyErrors() {
    try {
      window.__sq_err.e = [];
    } catch (e) {}
  }

  function optIn() {
    try {
      // Reads the stored choice first: a page back from the Back cache may not know of it. Then what this page captured, the
      // clicks still being measured and the errors the install stub kept are from the opt-out, and end unsent.
      if (optedOutNow()) {
        flushOpenSignals();
        dropEarlyErrors();
      }
      optedOut = false;
      if (!DISABLED) startStorage();
      try {
        window.localStorage.removeItem(OPT_OUT_KEY);
      } catch (e) {}
      markStuck = readOptOut();
      sendIdLink();
      // A recorder that boots from here records; one this page load already stopped stays stopped (fail closed).
      window.__lxReplayOptedOut = false;

      bootSequence();
      syncContextCookie();
    } catch (e) {}
  }

  // Another tab's optOut() (__sq_opt is set) opts this tab out at once;
  // it writes back none of the ids that tab deleted.
  // Another tab's optIn() or localStorage.clear()
  // does not opt this tab in:
  // that waits for the next page load.
  // An optIn() there in the same moment as an optOut() here: which was first is not known, so the opt-out is stored again.
  try {
    window.addEventListener('storage', function (e) {
      if (!e || e.key !== OPT_OUT_KEY) return;
      try {
        if (isOptOut(e.newValue)) {
          if (!optedOut) stopAll();
        } else if (optedOut && !e.newValue && !(Math.abs(Date.now() - optOutAt) >= 50)) window.localStorage.setItem(OPT_OUT_KEY, '1');
      } catch (err) {}
    });
  } catch (e) {}

  function captureException(error, props) {
    try {
      if (optedOut || DISABLED) return;
      var isErrorLike = !!error && typeof error === 'object' && typeof error.message === 'string';
      var message = isErrorLike ? error.message : String(error);
      var stack = isErrorLike && typeof error.stack === 'string' ? error.stack : undefined;
      var merged = assign({}, props);
      merged.$exception_message = redactor
        ? redactor.boundedRedact(message, EXCEPTION_MESSAGE_MAX)
        : REDACTED_FALLBACK;
      merged.$exception_stack =
        redactor && stack !== undefined ? redactor.boundedRedact(stack, EXCEPTION_STACK_MAX) : undefined;
      captureInternal('$exception', merged);
    } catch (e) {}
  }

  // ─── redaction (restated from sequential.autocapture.ts) ──────────────────

  function cap(s, max) {
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function luhn(digits) {
    if (!/^[0-9]+$/.test(digits)) return false;
    var sum = 0;
    var alt = false;
    for (var i = digits.length - 1; i >= 0; i--) {
      var n = digits.charCodeAt(i) - 48;
      if (alt) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alt = !alt;
    }
    return sum % 10 === 0;
  }

  var TOKEN_CHAR = /[A-Za-z0-9._%+~/=@-]/;
  var CARD_RUN_CHAR = /[0-9 -]/;
  var DIGIT_CHAR = /[0-9]/;

  var CARD_SCAN_MAX = 25;

  function createRedactor(rules) {
    var REDACTED = (rules && rules.redacted) || '[redacted]';
    var list = (rules && rules.value_patterns) || [];
    var patterns = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];

      if (p.luhn_group && (!p.luhn_strip || p.flags !== 'g')) {
        throw new Error('sequential: rule "' + p.source + '" has luhn_group without luhn_strip or flags g');
      }
      patterns.push({
        re: new RegExp(p.source, p.flags),
        keepGroup: p.keep_group,
        prefixGroup: p.prefix_group,
        luhnGroup: p.luhn_group,
        luhnStrip: p.luhn_strip ? new RegExp(p.luhn_strip, 'g') : null,
        luhn15: p.luhn_strip ? new RegExp('^(?:(?:' + p.luhn_strip + ')*[0-9]){15}') : null,
        reAt: p.luhn_group ? new RegExp('^(?:' + p.source + ')') : null,
        sepWhole: p.luhn_strip ? new RegExp('^(?:' + p.luhn_strip + ')$') : null
      });
    }

    // The card rule, as BE devtools-redact.ts replaceLuhnGated (same vectors): every window is tried, none consumed, and the
    // one after a %XX escape too; each range that passes Luhn (or its first 15 digits) becomes its whole digit run, REDACTED.
    function replaceLuhnGated(s, p) {
      var re = p.re, r = [], m, w, at, i, out = '', last = 0;
      function consider(at, run) {
        var d = run.replace(p.luhnStrip, '');
        if (luhn(d)) r.push([at, at + run.length]);
        else if (d.length > 15 && luhn(d.slice(0, 15))) r.push([at, at + p.luhn15.exec(run)[0].length]);
      }
      re.lastIndex = 0;
      while ((m = re.exec(s))) {
        w = m[p.luhnGroup] || '';
        consider(m.index + m[0].length - w.length, w);
        if (/^%[0-9A-Fa-f]{2}$/.test(s.substr(m.index, 3))) {
          at = m.index + 3;
          w = p.reAt.exec(' ' + s.substr(at, 80));
          if (w && w[0].length - (w[p.luhnGroup] || '').length === 1) consider(at, w[p.luhnGroup] || '');
        }
        re.lastIndex = m.index + 1;
      }
      r.sort(function (a, b) { return a[0] - b[0]; });
      for (i = 0; i < r.length; i++) {
        if (r[i][0] < last) continue;
        w = widenToRun(s, r[i][0], r[i][1], p.sepWhole);
        out += s.slice(last, Math.max(w[0], last)) + REDACTED;
        last = w[1];
      }
      return out + s.slice(last);
    }

    // [a, b) widened to its whole separated digit run (digits, and single separators with a digit on each side): never split.
    function widenToRun(s, a, b, sw) {
      var k, j, D = function (i) { return /[0-9]/.test(s.charAt(i)); };
      for (;;) {
        if (D(a - 1)) { a--; continue; }
        for (k = 0, j = 1; j < 4 && !k; j++) if (a - j > 0 && sw.test(s.substr(a - j, j)) && D(a - j - 1)) k = j;
        if (!k) break;
        a -= k;
      }
      for (;;) {
        if (D(b)) { b++; continue; }
        for (k = 0, j = 1; j < 4 && !k; j++) if (sw.test(s.substr(b, j)) && D(b + j)) k = j;
        if (!k) break;
        b += k;
      }
      return [a, b];
    }

    function replaceWith(p) {
      return function (match) {
        var rest = Array.prototype.slice.call(arguments, 1);
        function group(n) {
          return n ? String(rest[n - 1] == null ? '' : rest[n - 1]) : '';
        }
        if (p.prefixGroup) return group(p.prefixGroup) + REDACTED;
        if (p.keepGroup) return group(p.keepGroup) + ' ' + REDACTED;
        return REDACTED;
      };
    }

    function redactText(input) {
      var s = String(input);
      for (var i = 0; i < patterns.length; i++) {
        if (patterns[i].luhnGroup) { s = replaceLuhnGated(s, patterns[i]); continue; }
        patterns[i].re.lastIndex = 0;
        s = s.replace(patterns[i].re, replaceWith(patterns[i]));
      }
      return s;
    }

    function boundedRedact(input, max) {
      var s = String(input);
      var stripped = false;
      if (s.length > max * 2) {
        var sliced = s.slice(0, max * 2);
        var j = sliced.length;
        var tailIsCardRun = true;
        while (j > 0 && TOKEN_CHAR.test(sliced.charAt(j - 1))) {
          if (!CARD_RUN_CHAR.test(sliced.charAt(j - 1))) tailIsCardRun = false;
          j--;
        }
        var runEnd = tailIsCardRun ? sliced.length : j;
        var k = j;
        var sawDigit = false;
        while (k > 0 && k > runEnd - CARD_SCAN_MAX && CARD_RUN_CHAR.test(sliced.charAt(k - 1))) {
          if (DIGIT_CHAR.test(sliced.charAt(k - 1))) sawDigit = true;
          k--;
        }
        if (sawDigit) j = k;
        s = sliced.slice(0, j);
        stripped = j < sliced.length;
      }
      var out = redactText(s);
      if (stripped) out = out ? out + ' ' + REDACTED : REDACTED;
      return cap(out, max);
    }

    return { redactText: redactText, boundedRedact: boundedRedact };
  }

  // ─── autocapture (§5.3) ───────────────────────────────────────────────────

  var INTERACTIVE_SELECTOR = 'a, button, input[type="submit"], [role="button"], [data-sq]';
  var CLICK_TEXT_MAX = 128;

  var EL_DATA_MAX_ATTRS = 12;
  var EL_DATA_VALUE_MAX = 128;

  var EL_ID_MAX = 128;
  // An id is sent only as a token (letters, digits, '_', '-'; at most 128): an id holding text (a name, an order number,
  // spaces) or a generated ':r1:' counts as no id, here and in every selector (design gate/mgr/ux-detection-2026-11-18/
  // click-id-shape.md; the ingest gate holds old copies to the same rule).
  function idToken(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : '';
  }
  var EL_SELECTOR_MAX = 256;

  var URL_MAX = 512;

  var TEXT_OPAQUE_TAGS = ['textarea', 'select'];

  function isEditable(el) {
    try {
      if (!el || !el.getAttribute) return false;
      var value = el.getAttribute('contenteditable');
      return value !== null && String(value).toLowerCase() !== 'false';
    } catch (e) {
      return false;
    }
  }

  var TEXT_SCAN_MAX = CLICK_TEXT_MAX * 4;

  function inList(list, value) {
    for (var i = 0; i < list.length; i++) if (list[i] === value) return true;
    return false;
  }

  var NEVER_READ_INPUT_TYPES = ['password', 'email', 'tel'];

  var LABEL_INPUT_TYPES = ['submit', 'button', 'reset'];

  function tagNameOf(el) {
    return el && el.tagName ? String(el.tagName).toLowerCase() : '';
  }

  function matchesSelector(el, selector) {
    try {
      var fn = el.matches || el.msMatchesSelector || el.webkitMatchesSelector;
      return fn ? fn.call(el, selector) : false;
    } catch (e) {
      return false;
    }
  }

  function closestMatching(el, selector) {
    try {
      if (el.closest) return el.closest(selector);
    } catch (e) {}
    var node = el;
    while (node && node.nodeType === 1) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  function isMasked(el) {
    return !!closestMatching(el, '[data-sq-mask], [data-sq-private]');
  }

  // D1 is a message the person SEES: display:none, visibility hidden, aria-busy (still loading), or visually hidden
  // (absolute/fixed and <= 1px wide or high: .sr-only) is unseen; up: the ancestors too. A loading skeleton is no message.
  function unseen(el, up) {
    for (; el && el.nodeType === 1; el = up ? el.parentNode : null) {
      var s = window.getComputedStyle(el);
      if (s.display == 'none' || /hid|col/.test(s.visibility) || el.getAttribute('aria-busy') == 'true' || (/^(abs|fix)/.test(s.position) && (parseFloat(s.width) <= 1 || parseFloat(s.height) <= 1))) return 1;
    }
  }

  // skip (the message detector's MSG_TYPED): also leave out what matches it, what the browser says is editable, or unseen.
  function subtreeText(el, skip) {
    var out = '';
    function visit(node) {
      for (var child = node.firstChild; child !== null; child = child.nextSibling) {
        if (out.length >= TEXT_SCAN_MAX) return;
        if (child.nodeType === 3) {
          out += child.nodeValue == null ? '' : child.nodeValue;
          continue;
        }
        if (child.nodeType !== 1) continue;
        if (inList(TEXT_OPAQUE_TAGS, tagNameOf(child))) continue;
        if (isEditable(child)) continue;
        if (child.hasAttribute && (child.hasAttribute('data-sq-mask') || child.hasAttribute('data-sq-private'))) continue;
        if (skip && (child.isContentEditable === true || matchesSelector(child, skip) || unseen(child))) continue;
        visit(child);
      }
    }
    visit(el);
    return out;
  }

  function rawClickText(el) {
    if (isEditable(el)) return undefined;
    var tag = tagNameOf(el);
    if (tag === 'input') {
      var type = String(el.type || '').toLowerCase();
      if (inList(NEVER_READ_INPUT_TYPES, type)) return undefined;
      if (inList(LABEL_INPUT_TYPES, type)) return String(el.value || '').trim() || undefined;
      return undefined;
    }
    if (inList(TEXT_OPAQUE_TAGS, tag)) return undefined;
    var text = subtreeText(el).trim();
    return text || undefined;
  }

  // sequential.autocapture.ts hashRouteOf: only a #/ or #!/ route is kept, cut before ? & #; too long → dropped.
  function hashRouteOf(fragment) {
    if (!/^#!?\//.test(fragment)) return '';
    var end = fragment.slice(1).search(/[?&#]/);
    var route = end >= 0 ? fragment.slice(0, end + 1) : fragment;
    return route.length > URL_MAX ? '' : route;
  }

  function safeUrl(raw, rdct) {
    var s = String(raw);
    var hash = s.indexOf('#');
    var route = '';
    if (hash >= 0) {
      route = hashRouteOf(s.slice(hash));
      s = s.slice(0, hash);
    }
    // userinfo runs to the authority's LAST '@' (an '@' in the user or password); never past '/', '?' or '#'
    s = s.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/, '$1');
    return rdct.boundedRedact(s + route, URL_MAX);
  }

  // $el_href (owner 2026-10-26): a scheme other than http(s) sends the scheme only, another origin its origin only; the
  // page's own origin keeps the path, never query, fragment or userinfo. Ingest re-scrubs it and is the authority (BE
  // src/adapters/link-target-scrub.ts): id-like segments barred, the origin only under mask_attributes strict.
  function linkTarget(raw) {
    var page, target;
    try {
      page = new URL(String(window.location.href));
      target = new URL(String(raw), page.href);
    } catch (e) {
      return undefined;
    }
    if (!/^https?:$/.test(target.protocol)) return target.protocol;
    if (target.origin !== page.origin) return target.origin;
    return target.origin + target.pathname;
  }

  function currentUrl() {
    if (!redactor) return undefined;
    try {
      return safeUrl(String(window.location.href), redactor);
    } catch (e) {
      return undefined;
    }
  }

  function stableSelector(el, noIds) {
    var parts = [];
    var node = el;
    var root = document.documentElement;
    while (node && node !== root && node.nodeType === 1) {
      if (!noIds && idToken(node.id)) {
        parts.unshift('#' + node.id);
        break;
      }
      var parent = node.parentNode;
      if (!parent || parent.nodeType !== 1) {
        parts.unshift(tagNameOf(node));
        break;
      }
      var children = parent.children || [];
      var sameTag = 0;
      var index = 0;
      for (var i = 0; i < children.length; i++) {
        if (children[i].tagName === node.tagName) {
          sameTag++;
          if (children[i] === node) index = sameTag;
        }
      }
      parts.unshift(sameTag > 1 ? tagNameOf(node) + ':nth-of-type(' + index + ')' : tagNameOf(node));
      node = parent;
    }
    return parts.join(' > ') || tagNameOf(el);
  }

  function dataAttrs(el, rdct) {
    var out;
    var count = 0;
    try {
      var attrs = el.attributes;
      if (!attrs) return undefined;
      for (var i = 0; i < attrs.length; i++) {
        var name = attrs[i].name;
        if (name.indexOf('data-') !== 0) continue;
        var key = name.slice(5).replace(/-([a-z0-9])/g, function (_m, c) {
          return c.toUpperCase();
        });
        if (key === 'sqMask') continue;
        if (count >= EL_DATA_MAX_ATTRS) break;
        if (!out) out = {};

        out[key] = rdct.boundedRedact(String(attrs[i].value), EL_DATA_VALUE_MAX);
        count++;
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  var autocaptureStarted = false;
  var MSG_SEL = '[role=alert], [role=status], [aria-live=assertive], [aria-live=polite], [aria-invalid=true]';
  var MSG_STYLED = /(^|[-_\s])(error|danger|invalid|alert|warning)([-_\s]|$)/i;
  // An error word in a class (err, errorText, fieldError, is-invalid), and what only looks like one (no-error, error-free).
  var MSG_ERR = /(^|[^a-z])([Ee]rr(or)?s?(msg|message|text|list)?|[Ii]nvalid|[Dd]anger|[Ff]ail(ed|ure)?)(?![a-z])|[a-z](Err(or)?s?|Invalid)(?![a-z])/;
  var MSG_NO_ERR = /(no|without)[-_]err\w*|err\w*[-_]free/gi;
  var MSG_INNER = MSG_SEL + ', [class*=err i], [class*=invalid i], [class*=danger i], [class*=fail i]';
  var MSG_FIELD = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]):not([type=range]), select, textarea, [role=combobox], [role=textbox]';
  // Wording that is a refusal by itself, without an error class: a short text right by a field.
  var MSG_PLAIN = /^(already_exists|required|invalid_format)$/;
  // What a person presses is never the message, whatever its class (a failed row of a list).
  var MSG_PRESSED = 'button, a, option, [role=option], [role=button], [role=tab]';
  var MSG_NO_TEXT = ', label, legend, li, nav, td, th, h1, h2, h3, ' + MSG_PRESSED;
  var MSG_CLASSES = /^(sign_in_again|already_exists|required|invalid_format|not_allowed|not_found|network|try_again|limit_reached|payment)$/;
  // A control, or anything inside an editable region: what the visitor types, never read as a message.
  var MSG_TYPED = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role=textbox], [role=searchbox], [role=combobox], .ace_editor, .monaco-editor, .CodeMirror';
  var uiMessages = null;
  // Set by startAutocapture: sends an open rage burst before the unload path drains the queue.
  var flushOpenSignals = noop;

  function installRedactor(rules) {
    try {
      redactor = createRedactor(rules);
      return true;
    } catch (e) {
      logError('the redaction rules could not be compiled — autocapture stays off.');
      redactor = null;
      return false;
    }
  }

  function pageKey(href) {
    try {
      var u = new URL(href);
      return u.pathname + u.search + (/^#!?\//.test(u.hash) ? u.hash : '');
    } catch (e) {
      return String(href);
    }
  }

  // sequential.autocapture.ts pathKey: the page without its query (pathname + hash route). A replaceState that keeps
  // it is not a pageview (2026-10-22): a player's ?t= or a list's ?sort= rewritten in place is the same page.
  function pathKey(href) {
    try {
      var u = new URL(href);
      return u.pathname + hashRouteOf(u.hash);
    } catch (e) {
      return String(href);
    }
  }

  function loadTypeOf() {
    try {
      var type = window.performance.getEntriesByType('navigation')[0].type;
      return inList(['navigate', 'reload', 'back_forward', 'prerender'], type) ? type : 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }

  var RAGE_MS = 1000;
  var RAGE_RADIUS_PX = 30;
  var RAGE_MIN_CLICKS = 3;
  var DEAD_WAIT_MS = 2500;
  var BUTTON_INPUT_TYPES = ['submit', 'button', 'image', 'reset'];

  function isButtonLikeInput(el) {
    return tagNameOf(el) === 'input' && inList(BUTTON_INPUT_TYPES, String(el.getAttribute('type') || 'text').toLowerCase());
  }

  // Fast clicks are normal here (a caret, a stepper, a toggle), or the page opted out.
  function rageExcluded(el) {
    if (closestMatching(el, 'textarea, select, [data-sq-no-rage]')) return true;
    var editable = closestMatching(el, '[contenteditable]');
    if (editable && editable.getAttribute('contenteditable') !== 'false') return true;
    var input = closestMatching(el, 'input');
    return !!input && !isButtonLikeInput(input);
  }

  // The effect happens outside the page, or the control changes state with no DOM mutation.
  function deadExcluded(matched, target) {
    if (closestMatching(target, 'label')) return true;
    if (tagNameOf(matched) === 'input' && !isButtonLikeInput(matched)) return true;
    if (tagNameOf(matched) !== 'a') return false;
    if (matched.hasAttribute('download')) return true;
    if (String(matched.getAttribute('target') || '').toLowerCase() === '_blank') return true;
    return /^(mailto|tel|sms):/i.test(String(matched.getAttribute('href') || '').replace(/^\s+/, ''));
  }

  // sequential.autocapture.ts STATE_ATTRIBUTES: a changed state attribute on the clicked element is a response.
  var STATE_ATTRIBUTES = ['aria-checked', 'aria-pressed', 'aria-expanded', 'aria-selected', 'open', 'checked', 'value'];

  function stateChanged(r) {
    if (r.type !== 'attributes' || !r.attributeName || !inList(STATE_ATTRIBUTES, r.attributeName)) return false;
    return r.target.getAttribute(r.attributeName) !== r.oldValue;
  }

  // As sequential.autocapture.ts isPlainClick and isPlainPointer.
  function isPlainClick(ev) {
    return ev.button === 0 && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey;
  }

  function isPlainPointer(ev) {
    return isPlainClick(ev) && ev.isPrimary !== false;
  }

  // Monotonic where there is one, so a step of the wall clock cannot freeze the $click cap's window.
  function now() {
    var p = window.performance;
    return p && p.now ? p.now() : Date.now();
  }

  function startAutocapture(attachUrl) {
    if (autocaptureStarted || !redactor) return;
    autocaptureStarted = true;

    function capturePageview(url, nav, pop) {
      var href = url || String(window.location.href);
      var pathname;
      try {
        pathname = url ? new URL(url, href).pathname : String(window.location.pathname);
      } catch (e) {
        pathname = String(window.location.pathname);
      }
      var referrer = document.referrer || undefined;
      captureInternal('$pageview', {
        $current_url: safeUrl(href, redactor),
        $pathname: safeUrl(pathname, redactor),
        $referrer: referrer !== undefined ? safeUrl(referrer, redactor) : undefined,
        $nav: nav,
        $load_type: nav === 'load' ? loadTypeOf() : undefined,
        $nav_user: pop && typeof pop.user === 'boolean' ? pop.user : undefined,
        $nav_dir: pop && pop.dir
      });
      if (msgRules) {
        msgView = 0;
        msgCapped = false;
        msgSeen = {};
        clearTimeout(msgScanTimer);
        msgScanTimer = setTimeout(function () {
          try {
            msgBudget = 300;
            msgExamined = typeof WeakMap === 'function' ? new WeakMap() : null;
            var list = document.querySelectorAll(MSG_SEL);
            for (var i = 0; i < list.length && msgBudget > 0; i++) msgFound(list[i], nav === 'load' ? 'load' : 'route');
            msgFlush(true);
          } catch (e) {}
        }, 1500);
      }
    }

    // One page key for every trigger, as sequential.autocapture.ts pageKey.
    var lastPageKey = null;
    var lastPathKey = null;
    var navigationApi = false;

    function checkPage(nav) {
      try {
        var pop = pendingPop && (nav === 'pop' || inPopstate()) ? pendingPop : undefined;
        popKind = pendingPop = undefined;
        var key = pageKey(String(window.location.href));
        if (key === lastPageKey) return;
        // A query-only replaceState moves both keys without a pageview (sequential.autocapture.ts checkPage).
        var path = pathKey(String(window.location.href));
        var queryOnlyReplace = nav === 'replace' && path === lastPathKey;
        lastPageKey = key;
        lastPathKey = path;
        if (queryOnlyReplace) return;
        capturePageview(undefined, nav, pop);
      } catch (e) {}
    }

    // A traversal the page's router answers with replaceState: as sequential.autocapture.ts inPopstate (F1).
    var popPending = false;
    var popKind, pendingPop, traversing;
    function onPopCapture() {
      try {
        popPending = true;
        setTimeout(function () {
          popPending = false;
        }, 0);
      } catch (e) {}
    }
    function inPopstate() {
      if (popPending) return true;
      try {
        var ev = window.event;
        return !!ev && ev.type === 'popstate';
      } catch (e) {
        return false;
      }
    }
    function hookNav(kind) {
      return inPopstate() ? (navigationApi && popKind || 'unknown') : kind;
    }

    function onPopState() {
      checkPage(navigationApi && popKind || 'unknown');
      popPending = false;
    }

    // $click's props; $rageclick and $deadclick send the same, so the detector groups all three.
    function elementProps(matched) {
      var masked = isMasked(matched);
      var raw = masked ? undefined : rawClickText(matched);
      var identity = DETECT_IDENTITY && raw !== undefined && (inAccountUi(matched) || namesPerson(raw));
      var noIds = closestMatching(matched, '[data-sq-private]') || (DETECT_IDENTITY && namesPerson(stableSelector(matched)));
      var selector = stableSelector(matched, noIds);
      // $el_label (aria-label) and $el_href (linkTarget) follow $el_text's rules (owner 2026-10-26, soc2): none when masked,
      // in account UI, or naming the identified person; the label redacted and capped like the text.
      var label = masked ? '' : String(matched.getAttribute('aria-label') || '').replace(/\s+/g, ' ').replace(/^ | $/g, '');
      var anchor = masked ? null : closestMatching(matched, 'a[href]');
      var href = anchor ? linkTarget(anchor.getAttribute('href')) : undefined;
      var labelOrHrefIdentity = DETECT_IDENTITY && (label || href) &&
        (identity || inAccountUi(matched) || (label && namesPerson(label)) || (href && namesPerson(href)));
      return {
        $el_tag_name: tagNameOf(matched),
        $el_selector: cap(selector, EL_SELECTOR_MAX),
        $el_id: !noIds && idToken(matched.id) || undefined,
        $el_data: masked || identity ? undefined : dataAttrs(matched, redactor),
        $el_text: raw !== undefined && !identity ? redactor.boundedRedact(raw, CLICK_TEXT_MAX) : undefined,
        $el_label: label && !labelOrHrefIdentity ? redactor.boundedRedact(label, CLICK_TEXT_MAX) : undefined,
        $el_href: href && !labelOrHrefIdentity ? redactor.boundedRedact(href, URL_MAX) : undefined
      };
    }

    // At most 5 $click per element per second (sequential.autocapture.ts CLICK_CAP): capAt is the window's start, caps
    // each element's count in it; the clicks past 5 are counted there, not sent.
    var caps = {};
    var capAt = 0;
    // The last trusted pointerup, touchend or keydown and its target, null once a click used it (sequential.autocapture.ts
    // GESTURE_MS).
    var gestureAt = -1e9;
    var gestureEl = null;

    function onGesture(ev) {
      if (ev.isTrusted) {
        gestureAt = now();
        gestureEl = ev.target && ev.target.nodeType === 1 ? ev.target : null;
        if (ev.key === 'Enter') openMsg('submit');
      }
    }

    function onClick(ev) {
      try {
        var target = ev && ev.target;
        if (!target || target.nodeType !== 1) return;
        // A script's click (isTrusted false) counts only when it forwards the person's gesture: on its target or an
        // ancestor, within 1 s, once (sequential.autocapture.ts untrusted).
        if (ev.isTrusted === false && !(gestureEl && now() - gestureAt < 1000 && target.contains(gestureEl))) return;
        gestureEl = null;
        openMsg('click');
        msgButton = msgRules && closestMatching(target, 'button, input');
        if (msgButton && !/^(submit|image)$/.test(msgButton.type)) msgButton = null;
        var matched = closestMatching(target, INTERACTIVE_SELECTOR);
        if (!matched) return;
        var props = elementProps(matched);
        var t = now();
        if (t - capAt >= 1000) {
          caps = {};
          capAt = t;
        }
        if ((caps[props.$el_selector] = (caps[props.$el_selector] || 0) + 1) <= 5) captureInternal('$click', props);
        if (isPlainClick(ev) && !deadExcluded(matched, target)) openDead(matched);
      } catch (e) {}
    }

    // ── rage and dead clicks: as in sequential.autocapture.ts (BE spec 2026-10-08, BE #432) ──
    // One MutationObserver, only while a burst or a dead window is open; none: neither signal runs.
    var Observer = window.MutationObserver;
    var rage = null;
    var dead = null;
    var observer = null;

    function syncObserver() {
      try {
        if ((rage || dead || now() < msgUntil) && !observer && Observer) {
          observer = new Observer(onMutations);
          observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
        } else if (!rage && !dead && now() >= msgUntil && observer) {
          observer.disconnect();
          observer = null;
        }
      } catch (e) {}
    }

    function hasSelection() {
      try {
        var sel = window.getSelection ? window.getSelection() : null;
        return !!sel && String(sel) !== '';
      } catch (e) {
        return false;
      }
    }

    // For rage, the clicked element's own attributes and a focus on it are not a response (own).
    function effect(own) {
      if (dead) {
        clearTimeout(dead.timer);
        dead = null;
      }
      if (rage && !own) rage.responded = true;
      syncObserver();
    }

    function onMutations(records) {
      var own = true;
      if (msgRules && now() < msgUntil) {
        try {
          for (var j = 0, looked = 0; j < records.length && looked < 100 && msgBudget > 0; j++) {
            var r = records[j];
            // Something that moves all the time (a loading animation) must not use up the budget before the refusal comes:
            // its style is looked at twice (hidden, then shown), no more.
            if (msgMoved && r.attributeName === 'style') {
              var times = (msgMoved.get(r.target) || 0) + 1;
              msgMoved.set(r.target, times);
              if (times > 2) continue;
            }
            looked++;
            var plain = msgPlain(r);
            // aria-invalid written again with the same value is nothing new.
            if (r.attributeName !== 'aria-invalid' || r.oldValue !== 'true') msgFound(plain || (r.target.nodeType === 1 ? r.target : r.target.parentNode), msgAfter, plain, r);
            if (/^(class|style|hidden)$/.test(r.attributeName) && r.target !== document.body && r.target !== document.documentElement) msgInside(r.target, 1);
            for (var k = 0; k < r.addedNodes.length; k++) {
              var n = r.addedNodes[k];
              if (n.nodeType !== 1) continue;
              msgFound(n, msgAfter);
              if (k < 20) msgInside(n);
            }
          }
        } catch (e) {}
        msgFlush();
      }
      if (!rage && !dead) return syncObserver();
      for (var i = 0; i < records.length; i++) {
        if (records[i].type !== 'attributes' || !rage || records[i].target !== rage.el || stateChanged(records[i])) own = false;
      }
      effect(own);
    }

    function onPointerDown(ev) {
      try {
        var target = ev && ev.target;
        if (!Observer || !target || target.nodeType !== 1 || !isPlainPointer(ev) || rageExcluded(target)) return;
        var t = Date.now();
        var dx = rage ? ev.clientX - rage.x : 0;
        var dy = rage ? ev.clientY - rage.y : 0;
        if (rage && t - rage.last <= RAGE_MS && Math.sqrt(dx * dx + dy * dy) <= RAGE_RADIUS_PX) {
          clearTimeout(rage.timer);
          rage.times.push(t);
          rage.last = t;
          rage.timer = setTimeout(endRage, RAGE_MS);
        } else {
          if (rage) endRage();
          rage = {
            first: t,
            last: t,
            x: ev.clientX,
            y: ev.clientY,
            times: [t],
            el: closestMatching(target, INTERACTIVE_SELECTOR) || target,
            href: String(window.location.href),
            responded: false,
            timer: setTimeout(endRage, RAGE_MS)
          };
        }
        syncObserver();
      } catch (e) {}
    }

    // The burst ended (1 s with no click near it): one $rageclick, dated at its first click.
    function endRage() {
      try {
        var r = rage;
        if (!r) return;
        clearTimeout(r.timer);
        rage = null;
        syncObserver();
        // Rage: RAGE_MIN_CLICKS of the burst's clicks fall within one RAGE_MS span.
        var fast = false;
        for (var i = RAGE_MIN_CLICKS - 1; i < r.times.length; i++) {
          if (r.times[i] - r.times[i - RAGE_MIN_CLICKS + 1] <= RAGE_MS) fast = true;
        }
        if (!fast || r.responded || String(window.location.href) !== r.href || hasSelection()) return;
        var props = elementProps(r.el);
        props.$click_count = r.times.length;
        captureInternal('$rageclick', props, r.first);
      } catch (e) {}
    }

    // A disabled control sends no click, only pointer events: its dead window opens here.
    function onPointerUp(ev) {
      try {
        var target = ev && ev.target;
        if (!target || target.nodeType !== 1 || !isPlainPointer(ev)) return;
        var disabled = closestMatching(target, ':disabled');
        if (disabled) openDead(closestMatching(target, INTERACTIVE_SELECTOR) || disabled);
      } catch (e) {}
    }

    function openDead(el) {
      if (!Observer || document.visibilityState === 'hidden') return;
      // A new click means the person did something: the old window ends with no event.
      if (dead) clearTimeout(dead.timer);
      dead = { at: Date.now(), el: el, href: String(window.location.href), selected: !closestMatching(el, '[data-sq-private]') && selectedState(el), timer: setTimeout(endDead, DEAD_WAIT_MS) };
      syncObserver();
    }

    function endDead() {
      try {
        var d = dead;
        dead = null;
        syncObserver();
        if (!d || String(window.location.href) !== d.href) return;
        var props = elementProps(d.el);
        props.$wait_ms = DEAD_WAIT_MS; if (d.selected) props.$el_state = 'selected';
        captureInternal('$deadclick', props, d.at);
      } catch (e) {}
    }

    function onFocusIn(ev) {
      try {
        var el = dead ? dead.el : rage ? rage.el : null;
        var node = ev && ev.target;
        if (!el || !node) return;
        // Chromium focuses the button or link it clicks: only focus moving AWAY is an effect.
        if (!(el === node || el.contains(node) || (node.contains && node.contains(el)))) effect(false);
      } catch (e) {}
    }

    function onSelectionChange() {
      // A click on text fires selectionchange with an EMPTY selection: that is not an effect.
      if ((dead || rage) && hasSelection()) effect(false);
    }

    // ── on-screen messages: $ui_message (D1). Rule zero: the text is matched here against the project's patterns (from the
    // config, off without them) and only the CLASS is sent; no text, no part of it, no hash of it.
    var msgRules = null;
    try {
      if (uiMessages && uiMessages.patterns) {
        msgRules = [];
        for (var pi = 0; pi < uiMessages.patterns.length && pi < 50; pi++) {
          try {
            msgRules.push([String(uiMessages.patterns[pi][0]), new RegExp(String(uiMessages.patterns[pi][1]).slice(0, 300), 'i')]);
          } catch (e) {}
        }
      }
    } catch (e) {}
    var msgUntil = 0;
    var msgAfter;
    var msgSeen = {};
    var msgView = 0;
    var msgTimes = [];
    var msgCapped = false;
    var msgBudget = 0;
    var msgExamined = null;
    var msgScanTimer;
    var msgOpened = -1e9; // when the person's last action began: Enter, the click it makes and the submit are one
    var msgError = null; // the refusal found, not sent yet
    var msgErrorSent = false; // one action, one refusal
    var msgButton = null;
    var msgShown = typeof WeakMap === 'function' ? new WeakMap() : null;
    var msgMany = false; // more messages on the page than were looked at
    var msgMoved = null; // how often an element's style changed in this window

    // 3 s after a click, a submit or an Enter, what appears is read.
    function openMsg(after) {
      if (!msgRules) return;
      if (now() - msgOpened > 300) {
        msgErrorSent = false;
        try {
          msgBefore();
        } catch (e) {}
      }
      msgOpened = now();
      msgUntil = msgOpened + 3000;
      msgAfter = after;
      msgBudget = 300;
      msgExamined = typeof WeakMap === 'function' ? new WeakMap() : null;
      msgMoved = msgExamined && new WeakMap();
      syncObserver();
      setTimeout(syncObserver, 3001);
    }

    // The click selector's rules (an id only as a token: idToken).
    function msgNear(el, noIds) {
      var sel = stableSelector(el, noIds);
      return DETECT_IDENTITY && namesPerson(sel) ? stableSelector(el, true) : sel;
    }

    function msgIsError(el) {
      return MSG_ERR.test(String(el.getAttribute('class') || '').replace(MSG_NO_ERR, ''));
    }

    // A field among the nearest siblings of el or of its two nearest ancestors. No layout is read.
    function msgByField(el) {
      for (var up = 0; el && el.nodeType === 1 && el !== document.body && up < 3; up++, el = el.parentNode) {
        for (var dir = 0; dir < 2; dir++) {
          for (var s = el, k = 0; k < 4 && (s = dir ? s.nextElementSibling : s.previousElementSibling); k++) {
            if (matchesSelector(s, MSG_FIELD) || s.querySelector(MSG_FIELD)) return true;
          }
        }
      }
      return false;
    }

    // The element of a record that filled an empty place, or that added one element holding only text, when its words are a
    // refusal and it stands right by a field.
    function msgPlain(r) {
      var n = r.addedNodes[0];
      if (!n || r.addedNodes.length > 1 || r.removedNodes.length) return;
      var el = n.nodeType === 3 ? r.target : n;
      if (el.nodeType !== 1 || el.childElementCount || isMasked(el) || closestMatching(el, MSG_TYPED + MSG_NO_TEXT)) return;
      var text = (el.textContent || '').slice(0, 121);
      if (!text || text.length > 120 || !msgByField(el)) return;
      for (var i = 0; i < msgRules.length; i++) if (msgRules[i][1].test(text)) return MSG_PLAIN.test(msgRules[i][0]) ? el : undefined;
    }

    // What is inside a part that was added, or (shown) that a class or style change may have made visible: there, only what
    // was hidden before.
    function msgInside(n, shown) {
      var inner = n.querySelectorAll(MSG_INNER);
      for (var i = 0; i < inner.length && i < 20 && msgBudget > 0; i++) {
        if (!shown || !msgStood(inner[i])) msgFound(inner[i], msgAfter);
      }
    }

    // Whether el stood on the page, seen, before this change. One that is hidden now is noted as hidden: shown again (the
    // second try), it counts. Past the 50 that msgBefore looks at, nothing is known: it counts.
    function msgStood(el) {
      if (!msgShown) return false;
      var was = msgShown.get(el);
      if (was && msgBudget-- > 0 && unseen(el, 1)) msgShown.set(el, false);
      return was === undefined ? !msgMany : was;
    }

    // What stands on the page when an action begins, and whether it is seen: a class or a style that changes later on an
    // error that was already there (a focus, an open menu) is no new refusal. At most 50 are looked at.
    function msgBefore() {
      if (!msgShown) return;
      var list = document.querySelectorAll(MSG_INNER);
      msgMany = list.length > 300;
      for (var i = 0, n = 0; i < list.length && i < 300; i++) {
        if (!matchesSelector(list[i], MSG_SEL) && !msgIsError(list[i])) continue;
        if (n++ >= 50) {
          msgMany = true;
          return;
        }
        msgShown.set(list[i], !unseen(list[i], 1));
      }
    }

    function msgStyled(cls) {
      return MSG_STYLED.test(cls) || MSG_ERR.test(cls.replace(MSG_NO_ERR, ''));
    }

    function msgProps(kind, tone, cl, near, after, len) {
      return {
        $msg_kind: kind,
        $msg_tone: tone,
        $msg_class: cl,
        $msg_near: cap(near, EL_SELECTOR_MAX),
        $msg_after: after,
        $msg_len: len <= 40 ? 'short' : len <= 160 ? 'medium' : 'long'
      };
    }

    // The same kind, place and class within 10 s.
    function msgRecent(props) {
      var key = props.$msg_kind + ' ' + props.$msg_near + ' ' + props.$msg_class;
      if (msgSeen[key] > now() - 10000) return true;
      msgSeen[key] = now();
    }

    // One action, one refusal: the first batch of changes that holds one is sent, by its best-known class.
    function msgRefused(props) {
      if (!msgError || msgError.$msg_class === 'other') msgError = props;
    }

    // Also for the scan after a load or a route change: while an action's window is open, its refusal is the only one.
    function msgFlush(scan) {
      var props = msgError;
      msgError = null;
      if (!props || (msgErrorSent && now() < msgUntil)) return;
      if (!scan) msgErrorSent = true; // an old error that the scan finds does not take the place of the action's own
      msgSend(props);
    }

    // 10 per page view, 30 per minute; past either, one 'capped'.
    function msgSend(props) {
      var t = now();
      while (msgTimes.length && msgTimes[0] <= t - 60000) msgTimes.shift();
      if (msgView >= 10 || msgTimes.length >= 30) {
        if (msgCapped) return;
        msgCapped = true;
        props.$msg_class = 'capped';
      }
      msgView++;
      msgTimes.push(t);
      captureInternal('$ui_message', props);
    }

    // The browser's own refusal: a field it marks as invalid when the person used the submit button (or Enter, which clicks it).
    function onInvalid(ev) {
      try {
        var f = ev.target;
        if (!msgRules || now() - msgOpened > 100 || !f.form || f.form.noValidate || !msgButton || msgButton.form !== f.form || isMasked(f)) return;
        msgRefused(msgProps('field_error', 'error', f.validity && f.validity.valueMissing ? 'required' : 'invalid_format', msgNear(f.form), msgAfter, 0));
        msgFlush();
      } catch (e) {}
    }

    function msgFound(el, after, plain, r) {
      try {
        if (!msgRules || !el || el.nodeType !== 1 || msgBudget-- <= 0) return;
        var m = closestMatching(el, MSG_SEL) || (plain ? el : null);
        if (!m && msgStyled(el.getAttribute('class') || '') && !closestMatching(el, MSG_PRESSED) && (closestMatching(el, 'form') || (msgIsError(el) && msgByField(el)))) m = el;
        if (!m || isMasked(m) || m.isContentEditable || document.designMode === 'on') return;
        var cls = String(m.getAttribute('class') || '');
        // A changed class, style or other attribute: only what was hidden before, or what the class marks only now.
        var name = r && r.attributeName;
        if (name && !/^(aria-invalid|aria-live|role)$/.test(name) && !(name === 'class' && m === el && msgStyled(cls) && !msgStyled(r.oldValue || '')) && msgStood(m)) return;
        var role = m.getAttribute('role');
        var live = m.getAttribute('aria-live');
        var invalid = m.getAttribute('aria-invalid') === 'true';
        // A control is never the message (its own text is what was typed); one marked invalid points to its message.
        if (!invalid && closestMatching(m, MSG_TYPED)) return;
        var kind = invalid ? 'field_error' : role === 'alert' || live === 'assertive' ? 'alert' : role === 'status' || live === 'polite' ? 'status' : 'field_error';
        var shown = invalid ? document.getElementById((m.getAttribute('aria-errormessage') || m.getAttribute('aria-describedby') || '').split(' ')[0]) : m;
        // Marked invalid just now, with no message of its own: the fact alone.
        if (invalid && !shown && name === 'aria-invalid' && !unseen(m, 1)) {
          msgRefused(msgProps(kind, 'error', 'other', msgNear(closestMatching(m, 'form') || m, !closestMatching(m, 'form')), after, 0));
        }
        if (!shown || isMasked(shown) || shown.isContentEditable || closestMatching(shown, MSG_TYPED) || shown.querySelector('[data-sq-mask], [data-sq-private]')) return;
        // The bounded walk of click text: no textarea/select content, no editable or masked part; cut before any rewrite.
        var text = subtreeText(shown, MSG_TYPED).slice(0, 500).replace(/\s+/g, ' ').replace(/^ | $/g, '').toLowerCase();
        // Read again only when its text changed ("Saving…" → "Network error" in one window is two messages).
        if (!text || (msgExamined && msgExamined.get(m) === text)) return;
        if (msgExamined) msgExamined.set(m, text);
        // Only now, for a candidate with new text: is the region itself seen (its ancestors' styles, once per new text)?
        var hidden = unseen(shown, 1);
        if (msgShown) msgShown.set(m, !hidden);
        if (hidden) {
          if (msgExamined) msgExamined.delete(m); // read again when it is shown
          return;
        }
        var cl = 'other';
        var t0 = now();
        for (var i = 0; i < msgRules.length; i++) {
          if (msgRules[i][1].test(text)) {
            cl = msgRules[i][0];
            break;
          }
        }
        // A pattern this slow on this page: no detector for the rest of the page.
        if (now() - t0 > 5) msgRules = null;
        if (!MSG_CLASSES.test(cl)) cl = 'other';
        // An alert is an error only with a sign of one, a class word or a known refusal: many pages announce good news as an alert.
        var tone = msgIsError(m) || (kind !== 'field_error' && /error|danger|invalid/i.test(cls.replace(MSG_NO_ERR, '')))
          ? 'error'
          : /warn/i.test(cls)
            ? 'warning'
            : /success/i.test(cls)
              ? 'success'
              : invalid || plain || (kind !== 'status' && cl !== 'other' && (cl !== 'payment' || /declin|fail|expired|insufficient|n't|not /.test(text)))
                ? 'error'
                : 'info';
        var near = closestMatching(m, 'form') || (invalid ? m : closestMatching(m, 'dialog, section, main') || m);
        var props = msgProps(kind, tone, cl, msgNear(near, near === m), after, text.length);
        if (tone === 'error') return msgRefused(props);
        if (!msgRecent(props)) msgSend(props);
      } catch (e) {}
    }

    function onScroll() {
      if (dead || rage) effect(false);
    }

    // The page goes away: an open dead window ends with no event (leaving IS an effect), but an
    // open rage burst is sent now (its 1 s timer would never fire). sendOnUnload calls this
    // BEFORE it drains the queue, so the burst rides in the same beacon, whatever the order of
    // the listeners.
    function onLeave() {
      try {
        if (dead) clearTimeout(dead.timer);
        dead = null;
        endRage();
      } catch (e) {}
    }
    flushOpenSignals = onLeave;

    function onSubmit(ev) {
      try {
        var target = ev && ev.target;
        if (!target || tagNameOf(target) !== 'form') return;
        openMsg('submit');

        captureInternal('$form_submit', {
          $form_selector: cap(stableSelector(target), EL_SELECTOR_MAX),
          form: idToken(target.id) || undefined
        });
      } catch (e) {}
    }

    document.addEventListener('click', onClick, true);
    document.addEventListener('submit', onSubmit, true);
    if (msgRules) document.addEventListener('invalid', onInvalid, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    // Window capture: the first stop of every event, so the gesture is marked before a page handler that clicks (#1173).
    window.addEventListener('pointerup', onGesture, true);
    window.addEventListener('touchend', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('selectionchange', onSelectionChange, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('popstate', onPopCapture, true);
    window.addEventListener('popstate', onPopState);
    try {
      var navigation = window.navigation;
      if (navigation && typeof navigation.addEventListener === 'function') {
        navigation.addEventListener('navigate', function (ev) {
          // Keep the last non-replace label when a router replaces the history entry.
          var type = ev.navigationType;
          if (type !== 'traverse') {
            if (type !== 'replace') popKind = type === 'push' ? type : 'unknown';
            if (!traversing) pendingPop = undefined;
            return;
          }
          popKind = 'pop';
          traversing = true;
          setTimeout(function () {
            traversing = false;
          }, 0);
          pendingPop = undefined;
          try {
            if ('WebKitPoint' in window || !window.CSS.supports('-webkit-app-region', 'drag')) return;
            pendingPop = { user: undefined, dir: '' };
            var to = ev.destination.index, from = navigation.currentEntry.index;
            if (typeof to == 'number' && typeof from == 'number' && to >= 0 && from >= 0 && to != from) {
              pendingPop.dir = to < from ? 'back' : 'forward';
              pendingPop.user = ev.userInitiated;
            }
          } catch (e) {}
        });
        navigationApi = true;
      }
    } catch (e) {}

    try {
      var history = window.history;
      var originalPush = history.pushState;
      var originalReplace = history.replaceState;
      if (typeof originalPush === 'function') {
        history.pushState = function () {
          var result = originalPush.apply(history, arguments);
          checkPage(hookNav('push'));
          return result;
        };
      }
      if (typeof originalReplace === 'function') {
        history.replaceState = function () {
          var result = originalReplace.apply(history, arguments);
          checkPage(hookNav('replace'));
          return result;
        };
      }
    } catch (e) {}

    lastPageKey = pageKey(attachUrl || String(window.location.href));
    lastPathKey = pathKey(attachUrl || String(window.location.href));
    capturePageview(attachUrl, 'load');
  }

  // ─── the recorder (§5.6, S6) ──────────────────────────────────────────────

  function bootRecorder(config) {
    try {
      // C1: an opted-out visitor is never recorded. recorder-boot.js reads __sq_opt as well; this skips loading it.
      if (optedOut || DISABLED) return;
      var replay = config && config.replay;
      // S6: no replay block, not enabled, or no key: load nothing.
      if (!replay || !replay.enabled || !replay.key) return;
      // The recorder tag is on the page as well: do not load it twice.
      if (window.__lxReplayStarted) return;
      // Publish before the tag goes in: the recorder reads the id once, as it boots.
      publishReplaySessionId(session.id);
      var script = document.createElement('script');
      script.src = API + '/rec/recorder.js/' + encodeURIComponent(replay.key);
      script.async = true;
      var mount = document.head || document.documentElement;
      if (mount) mount.appendChild(script);
    } catch (e) {}
  }

  // ─── the unload path (§5.5) ───────────────────────────────────────────────

  function sendOnUnload() {
    try {
      flushOpenSignals();
      var envelope = drain();
      if (!envelope) return;
      var nav = window.navigator;
      if (nav && nav.sendBeacon) {
        var accepted = false;
        try {
          accepted = nav.sendBeacon(envelope.url, envelope.body);
        } catch (e) {
          accepted = false;
        }

        // A refused beacon falls back to fetch keepalive; it is never dropped.
        if (accepted) return;
      }
      try {
        window.fetch(envelope.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: envelope.body,
          keepalive: true
        })['catch'](noop);
      } catch (e) {}
    } catch (e) {}
  }

  // ─── boot ─────────────────────────────────────────────────────────────────

  function loadConfig() {
    try {
      if (!canSend()) return Promise.reject(new Error('fetch unavailable'));
      return window
        .fetch(API + '/i/v1/config/' + encodeURIComponent(KEY), { method: 'GET' })
        .then(function (res) {
          if (!res || !res.ok) throw new Error('config ' + (res ? res.status : 'unavailable'));
          return res.json();
        });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  var api = {
    capture: capture,
    identify: identify,
    account: account,
    register: register,
    unregister: unregister,
    reset: reset,
    optOut: optOut,
    optIn: optIn,
    captureException: captureException,
    flush: flush
  };

  var bootStarted = false; // before the queue: its optIn() starts the page

  // Replay the stub queue in order; an unknown method or a throwing call is skipped.
  var pending = null;
  try {
    var stub = window.sequential;
    if (stub) {
      if (stub._q && stub._q.length) pending = stub._q;
      else if (Object.prototype.toString.call(stub) === '[object Array]' && stub.length) {
        pending = stub;
      }
    }
  } catch (e) {}

  window.sequential = api;

  // Opted out by another tab: this tab's sessionStorage can still hold a session and a recording from before it.
  // An id still stored: the browser ended inside that optOut(), after the choice. So this page finishes it, cookies too.
  // Not on every load: a sibling host that is not opted out shares the visitor cookie.
  if (readOptOut()) {
    try {
      // The browser ended inside an optOut(): the recorder knows only '1'.
      if (window.localStorage.getItem(OPT_OUT_KEY) === '2') window.localStorage.setItem(OPT_OUT_KEY, '1');
    } catch (e) {}
    readDistinctId() ? stopAll() : forgetStorage();
  }

  sendIdLink(); // before the queue's identify()

  if (pending) {
    var lastOptOut = -1;
    for (var o = 0; o < pending.length; o++) {
      try {
        if (pending[o][0] === 'optOut') lastOptOut = o;
      } catch (e) {}
    }
    for (var q = 0; q < pending.length; q++) {
      try {
        optOutQueued = q < lastOptOut;
        var call = pending[q];
        var method = call && call[0];
        var fn = method && Object.prototype.hasOwnProperty.call(api, method) ? api[method] : null;
        if (typeof fn === 'function') fn.apply(api, call[1] || []);
      } catch (e) {}
    }
  }

  // The queue has run: a visitor who is not opted out gets the ids stored.
  if (!optedOut && !DISABLED) startStorage();

  // Runs once, and again from optIn(). An opted-out visitor sends NO config request (C1).
  // S17: autocapture waits for the config, because the redaction rules ride on it.
  function bootSequence() {
    if (bootStarted || DISABLED || optOutQueued || optedOutNow()) return;
    bootStarted = true;

    var era = optOuts;
    var attachUrl = null;
    try {
      attachUrl = String(window.location.href);
    } catch (e) {}

    try {
      loadConfig().then(
        function (config) {
          try {
            // Opted out while the request was in flight.
            if (optedOutNow()) {
              bootStarted = false; // a later optIn() starts the page
              return;
            }
            contextOn = true;
            syncContextCookie();
            if (config && config.redaction) installRedactor(config.redaction);

            uiMessages = config && config.ui_messages;
            if (AUTOCAPTURE_ENABLED) startAutocapture(era === optOuts ? attachUrl : null);
            bootRecorder(config);
          } catch (e) {}
        },
        function () {
          // Config failed: autocapture and replay stay off for this page (fail closed).
        }
      );
    } catch (e) {}
  }

  // F7: already selected when clicked (ARIA, or a class like is-active); only 'selected' is sent ($deadclick)
  function selectedState(el) {
    var v = el.getAttribute('aria-current');
    return ['pressed', 'checked', 'selected'].some(function (a) { return /^\s*true\s*$/i.test(el.getAttribute('aria-' + a)); }) ||
      (v !== null && !/^\s*(false)?\s*$/i.test(v)) ||
      String(el.getAttribute('class') || '').toLowerCase().split(/\s+/).some(function (t) {
        t = t.split(/--|__|[-_]/);
        return /^(active|selected|checked|current|on)$/.test(t[t.length - 1]) && !t.some(function (x) { return /^(not|un|non|no)$/.test(x); });
      });
  }

  if (!DISABLED) {
    try {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') sendOnUnload();
      });
      window.addEventListener('pagehide', sendOnUnload);
    } catch (e) {}

    bootSequence();
  }
})();
