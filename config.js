/**
 * Centralized configuration for TANTЯO
 * All API endpoints, shared utilities, and external URLs in one place.
 * This file must be loaded before all other scripts.
 */
const AppConfig = {
    // Game API (leaderboard, scores, recordings, visits, bug reports, media proxy)
    GAME_API: 'https://blockchainstorm.onrender.com/api',

    // Auth & settings API (login, register, OAuth, settings sync)
    AUTH_API: 'https://official-intelligence-api.onrender.com',

    // Shared static audio host for ALL Official Intelligence games (the
    // oi-music Netlify site — see oi-music/CLAUDE.md at the umbrella root).
    // Direct 200s + CORS + immutable caching on every platform, replacing
    // both the GitHub-releases origin (no CORS; 302s that iOS Safari can't
    // follow in <audio>) and the Render back-end music proxy (which was
    // burning the Render bandwidth allowance).
    MUSIC_HOST: 'https://music.official-intelligence.art'
};

// ── Google Ads conversion tag (added 2026-12-05, ported from Circuitousness) ──
// Read by ads.js. The two values come from DIFFERENT screens in Google Ads:
// the ID is on the tag-install screen (one account, so it is the same ID
// Circuitousness uses); the LABEL is on the conversion ACTION: Goals →
// Conversions → Summary → the TANTЯO action → Tag setup → "Use Google Tag
// Manager", which prints "Conversion label" as a named field. (We don't use
// Tag Manager; that tab is just the one that shows the label as a value.)
//
// The conversion is 60 SECONDS OF PLAY in one page load (user call,
// 2026-12-05): human games only, unpaused, tab visible; see
// PLAY_CONVERSION_MS in analytics.js.
//
// ⚠ With GOOGLE_ADS_PLAY_LABEL empty the tag still loads (that is what
// clears Google's "missing a Google tag" diagnostic) but NO conversion is
// sent, so a Maximize-conversions campaign has nothing to learn from.
// ⚠ Both are opaque strings and a wrong character fails SILENTLY: the event
// sends, Google matches nothing, and the campaign looks like an ad that
// doesn't work. Copy and paste them; never retype.
// ⚠ The same ID is hardcoded in circuitousness-front-end/config.js and
// official-intelligence-web/js/ads.js (separate deploys, no shared config).
const GOOGLE_ADS_ID = 'AW-17791773957';
// Label of the "TANTЯO 60s Play" action (created 2026-12-05, read from its
// event snippet's send_to).
const GOOGLE_ADS_PLAY_LABEL = 'BLTcCMjg-cUdEIXa46NC';

// True on any CrazyGames origin — the published-game host
// (games.crazygames.com) or the per-game dev-portal preview subdomains
// (e.g. tantro.game-files.crazygames.com). Per CrazyGames QA requirements,
// several behaviors key off this:
//   - explicit songs swap to their `_censored` twins or drop (audio.js)
//   - F Word easter-egg songs never queue (audio.js + game.js UFO callback)
//   - custom fullscreen controls suppressed (game.js; CG provides its own)
//   - share surfaces + cross-promo credits links hidden (html.is-crazygames
//     CSS in style.css; no links to playable versions elsewhere)
//   - service worker registration skipped (index.html; PWA install is
//     meaningless in their iframe and the SW reload could flash during QA)
//   - CrazyGames SDK loads and reports lifecycle events (cg-sdk.js)
// Worker-safe: `location` exists in both window and worker scopes.
const IS_CRAZYGAMES = (typeof location !== 'undefined') &&
    /(^|\.)crazygames\.com$/i.test(location.hostname || '');

// Mirror the flag onto <html> so style.css can gate rules on it. The typeof
// guard keeps this file safe in non-DOM scopes.
if (IS_CRAZYGAMES && typeof document !== 'undefined') {
    document.documentElement.classList.add('is-crazygames');
}

// ── Sticky tracking opt-out ──
// Visiting once with ?track=false marks THIS BROWSER as opted out of visit
// tracking and score-email notifications, persisted in localStorage so later
// loads without the query (PWA launch, bookmark, typed URL) stay untracked.
// ?track=true clears the flag and re-enables tracking. Rationale: the flag
// used to be per-page-load only, so the owner's test loads that dropped the
// query kept polluting the admin visit stats.
// Worker-safe: sw.js importScripts this file; localStorage doesn't exist
// there, so the try/catch leaves the flag false (harmless — the worker
// never records visits). Same fallback covers private mode.
const IS_TRACKING_OPTED_OUT = (function () {
    try {
        const param = new URLSearchParams(window.location.search).get('track');
        if (param === 'false') localStorage.setItem('tantro_track_optout', 'true');
        else if (param === 'true') localStorage.removeItem('tantro_track_optout');
        return localStorage.getItem('tantro_track_optout') === 'true';
    } catch (e) {
        return false;
    }
})();

/**
 * Shared fetch wrapper with timeout, auth, and error handling.
 *
 * @param {string} url - The URL to fetch
 * @param {Object} [options] - Standard fetch options plus extras:
 * @param {number} [options.timeout] - Timeout in ms (default: 10000). 0 to disable.
 * @param {boolean} [options.auth] - If true, attach Bearer token from sessionStorage.
 * @param {boolean} [options.silent] - If true, catch and swallow all errors (returns null).
 * @returns {Promise<Response|null>} The fetch Response, or null if silent and failed.
 */
async function apiFetch(url, options = {}) {
    const { timeout = 10000, auth = false, silent = false, ...fetchOptions } = options;

    // Attach auth header if requested
    if (auth) {
        const token = sessionStorage.getItem('oi_token');
        if (token) {
            fetchOptions.headers = {
                ...fetchOptions.headers,
                'Authorization': `Bearer ${token}`
            };
        }
    }

    // Set up timeout via AbortController
    let controller, timeoutId;
    if (timeout > 0) {
        controller = new AbortController();
        // Preserve caller's signal if they passed one (rare, but safe)
        if (fetchOptions.signal) {
            fetchOptions.signal.addEventListener('abort', () => controller.abort());
        }
        fetchOptions.signal = controller.signal;
        timeoutId = setTimeout(() => controller.abort(), timeout);
    }

    try {
        const response = await fetch(url, fetchOptions);
        if (timeoutId) clearTimeout(timeoutId);
        return response;
    } catch (error) {
        if (timeoutId) clearTimeout(timeoutId);
        if (silent) return null;
        throw error;
    }
}

/**
 * Lightweight logger with level control.
 * Set Logger.level to control verbosity:
 *   'debug' - everything (development)
 *   'info'  - info, warn, error (default in production)
 *   'warn'  - warn and error only
 *   'error' - errors only
 *   'off'   - silence all logging
 *
 * Usage: Logger.debug('message'), Logger.info('message'),
 *        Logger.warn('message'), Logger.error('message')
 *
 * Enable debug in browser console: Logger.level = 'debug'
 */
const Logger = {
    /** @type {'debug'|'info'|'warn'|'error'|'off'} */
    level: 'info',

    _levels: { debug: 0, info: 1, warn: 2, error: 3, off: 4 },

    _shouldLog(level) {
        return this._levels[level] >= this._levels[this.level];
    },

    /** Log debug-level messages (hidden in production by default). */
    debug(...args) {
        if (this._shouldLog('debug')) console.log(...args);
    },

    /** Log info-level messages (visible at 'info' and below). */
    info(...args) {
        if (this._shouldLog('info')) console.log(...args);
    },

    /** Log warnings (visible at 'warn' and below). */
    warn(...args) {
        if (this._shouldLog('warn')) console.warn(...args);
    },

    /** Log errors (always visible unless level is 'off'). */
    error(...args) {
        if (this._shouldLog('error')) console.error(...args);
    }
};

/**
 * Global Error Boundary
 * Catches uncaught exceptions and unhandled promise rejections.
 * Logs them via Logger, shows a non-intrusive notification on first
 * occurrence, and (for logged-in users) reports to the bug-report endpoint.
 */
const ErrorBoundary = {
    /** @type {number} Max errors to report per session (prevent flood) */
    MAX_REPORTS: 5,
    /** @type {number} Errors reported so far this session */
    _reportCount: 0,
    /** @type {boolean} Whether the on-screen toast has been shown */
    _toastShown: false,
    /** @type {Set<string>} Dedup: fingerprints we've already reported */
    _seen: new Set(),

    /**
     * Initialize global error listeners. Call once, as early as possible.
     */
    init() {
        window.addEventListener('error', (event) => {
            this._handle({
                message: event.message,
                source: event.filename,
                line: event.lineno,
                col: event.colno,
                stack: event.error && event.error.stack,
                type: 'uncaught_error'
            });
        });

        window.addEventListener('unhandledrejection', (event) => {
            const reason = event.reason;
            const msg = reason instanceof Error ? reason.message : String(reason);
            // Suppress transient SW/cache errors that occur during service worker updates
            if (msg && (/Cache/.test(msg) || /ServiceWorker/.test(msg) || /sw\.js/.test(msg) || /Failed to fetch/.test(msg))) {
                Logger.debug('🛡️ Suppressed SW-related rejection:', msg);
                return;
            }
            this._handle({
                message: msg,
                stack: reason instanceof Error ? reason.stack : undefined,
                type: 'unhandled_rejection'
            });
        });

        Logger.info('🛡️ Error boundary initialized');
    },

    /**
     * Internal handler shared by both listeners.
     * @param {{message:string, source?:string, line?:number, col?:number, stack?:string, type:string}} info
     */
    _handle(info) {
        // Build a short fingerprint so we don't double-report the same error
        const fingerprint = `${info.message}|${info.source || ''}|${info.line || ''}`;
        if (this._seen.has(fingerprint)) return;
        this._seen.add(fingerprint);

        // Always log locally
        Logger.error(`🛡️ [${info.type}] ${info.message}`,
            info.source ? `\n   at ${info.source}:${info.line}:${info.col}` : '',
            info.stack ? `\n${info.stack}` : '');

        // Show a small, non-intrusive toast once per session
        if (!this._toastShown) {
            this._toastShown = true;
            this._showToast();
        }

        // Report to server (fire-and-forget, capped)
        this._report(info);
    },

    /**
     * Show a brief, auto-dismissing toast so the player knows
     * something went wrong (without breaking immersion).
     */
    _showToast() {
        const toast = document.createElement('div');
        toast.textContent = 'A background error occurred — the game should still work.';
        Object.assign(toast.style, {
            position: 'fixed',
            bottom: '12px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(255, 60, 60, 0.85)',
            color: '#fff',
            padding: '8px 18px',
            borderRadius: '6px',
            fontSize: '13px',
            fontFamily: 'Arial, sans-serif',
            zIndex: '99999',
            pointerEvents: 'none',
            opacity: '0',
            transition: 'opacity 0.3s'
        });
        document.body.appendChild(toast);
        // Fade in
        requestAnimationFrame(() => { toast.style.opacity = '1'; });
        // Fade out after 5 s
        setTimeout(() => {
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 400);
        }, 5000);
    },

    /**
     * Fire-and-forget error report to the server.
     * Only for logged-in users; capped at MAX_REPORTS per session.
     * @param {{message:string, source?:string, line?:number, col?:number, stack?:string, type:string}} info
     */
    async _report(info) {
        if (this._reportCount >= this.MAX_REPORTS) return;
        if (!sessionStorage.getItem('oi_token')) return;

        this._reportCount++;
        try {
            await apiFetch(`${AppConfig.GAME_API}/bug-report`, {
                method: 'POST',
                auth: true,
                silent: true,
                timeout: 5000,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: `[Auto] ${info.type}: ${info.message}`.slice(0, 200),
                    description: [
                        `Type: ${info.type}`,
                        info.source ? `Source: ${info.source}:${info.line}:${info.col}` : null,
                        info.stack ? `Stack:\n${info.stack}` : null,
                        `URL: ${window.location.href}`,
                        `UA: ${navigator.userAgent}`
                    ].filter(Boolean).join('\n\n'),
                    category: 'auto_error'
                })
            });
        } catch (_) {
            // Swallow — we must never let error reporting itself cause errors
        }
    }
};

// Initialize immediately (config.js loads before everything else)
ErrorBoundary.init();
