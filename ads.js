/**
 * Google Ads conversion tag (gtag.js): loader + conversion sender.
 *
 * Ported from Circuitousness's ads.js on 2026-12-05, for TANTЯO's first
 * Google Ads campaign on its own domain. Same account, same tag ID, its own
 * conversion action (see GOOGLE_ADS_PLAY_LABEL in config.js).
 *
 * WHAT IT LOADS: Google's conversion tag only. No Google Analytics
 * property, no remarketing/audience list, no ad serving of any kind (the
 * game shows no ads). gtag sets a first-party `_gcl_au` cookie.
 * official-intelligence-web/privacy.html describes exactly this, and the
 * gates below are what keep that description true.
 *
 * ── THE FOUR GATES ──────────────────────────────────────────────────
 * Nothing loads unless all four pass. Each is load-bearing:
 *
 *   1. CONFIGURED. GOOGLE_ADS_ID empty → total no-op, not even a script
 *      element. /rel pushes straight to production, so this file has to
 *      be safe to ship in any configuration.
 *   2. OUR OWN ORIGIN. official-intelligence.art and its subdomains, over
 *      https, only. Keeps the tag out of any embed that hosts these files
 *      (CrazyGames' iframe, itch.io's CDN, in the past) and off localhost
 *      and file:// for free.
 *   3. NOT INSTALLED. An ad click always lands in a browser tab, never in
 *      an installed PWA or the Play TWA shell, so suppressing those costs
 *      zero conversions and keeps advertising code out of the Play build.
 *      ⚠ TANTЯO's manifest says "display": "fullscreen", so an installed
 *      Android app matches `(display-mode: fullscreen)`, NOT `standalone`.
 *      Both are checked, plus iOS's navigator.standalone and the TWA's
 *      android-app:// referrer. (A desktop tab already in F11 fullscreen
 *      at load also reads as installed. That over-blocks, which is the
 *      cheap direction.)
 *   4. NOT EEA/UK/CH. The gate that replaces a consent banner; see below.
 *
 * Plus the ordinary opt-outs: the sticky ?track=false
 * (IS_TRACKING_OPTED_OUT in config.js) and headless browsers. A player who
 * opted out of our own counters has not agreed to be measured by Google.
 *
 * ── ORDERING, THE PART THAT BREAKS SILENTLY ─────────────────────────
 * gtag.js reads the click id (`?gclid=` / `?wbraid=` / `?gbraid=`) out of
 * the address bar when it executes. campaign.js STRIPS those params. gtag.js
 * is async, so on a slow connection it would routinely run after the strip
 * and attribute nothing, with no error anywhere. So the strip WAITS on
 * Ads.whenReady(). Both halves of that contract carry a comment; do not
 * remove one without the other.
 */
const Ads = (() => {
    'use strict';

    const ID    = (typeof GOOGLE_ADS_ID === 'string') ? GOOGLE_ADS_ID.trim() : '';
    const LABEL = (typeof GOOGLE_ADS_PLAY_LABEL === 'string') ? GOOGLE_ADS_PLAY_LABEL.trim() : '';

    // How long the strip may wait on gtag.js before running anyway. A
    // gtag.js that never arrives (offline, blocked by an extension) must not
    // leave the click id in the address bar, where a bookmark or share would
    // re-attribute every later visit to one dead ad click.
    const READY_TIMEOUT_MS = 4000;

    let ready = false;          // gtag.js settled: loaded, failed, or timed out
    let waiters = [];
    const fired = {};           // conversion name → true, once per page load

    // ── Gate 2: our own origin ───────────────────────────────────────
    // Subdomain-anchored so `official-intelligence.art.evil.com` can't
    // match. One tag ID covers the game and the umbrella site, and gtag's
    // default `auto` cookie domain puts _gcl_au on the shared apex.
    function isOwnOrigin() {
        if (typeof location === 'undefined') return false;
        if (location.protocol !== 'https:') return false;
        return /(^|\.)official-intelligence\.art$/i.test(location.hostname || '');
    }

    // ── Gate 3: not an installed app ─────────────────────────────────
    function isInstalled() {
        try {
            if (navigator.standalone === true) return true;              // iOS home screen
            if (typeof document !== 'undefined' &&
                String(document.referrer || '').indexOf('android-app://') === 0) return true;  // Play TWA
            if (!window.matchMedia) return false;
            return window.matchMedia('(display-mode: standalone)').matches ||
                   window.matchMedia('(display-mode: fullscreen)').matches;
        } catch (e) { return false; }
    }

    // ── Gate 4: no advertising cookie in the EEA / UK / Switzerland ──
    // We don't target ads there, so the cheapest correct answer to
    // Google's EU user consent policy is to never set the cookie there,
    // rather than put a consent banner in front of a one-click game.
    //
    // Timezone, not language or IP: no network round trip, readable before
    // first paint, and not fooled by a player who just prefers French. It
    // OVER-blocks (Europe/Moscow and Europe/Istanbul are not EEA), which is
    // the right direction when the cost is a few untracked conversions in
    // markets the campaign doesn't buy. An unreadable timezone blocks too.
    const EEA_TZ_PREFIX = 'Europe/';
    // EEA/EFTA territories outside the Europe/ tree.
    const EEA_TZ_EXTRA = [
        'Atlantic/Azores', 'Atlantic/Madeira', 'Atlantic/Canary',
        'Atlantic/Faroe', 'Atlantic/Reykjavik', 'Atlantic/Jan_Mayen',
        'Arctic/Longyearbyen', 'Indian/Reunion', 'Indian/Mayotte',
        'America/Guadeloupe', 'America/Martinique', 'America/Cayenne',
        'America/Miquelon', 'America/Marigot', 'America/St_Barthelemy',
        'Pacific/Reunion'
    ];
    function isEEA() {
        let tz = null;
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}
        if (!tz) return true;                                  // unreadable → assume yes
        if (tz.indexOf(EEA_TZ_PREFIX) === 0) return true;
        return EEA_TZ_EXTRA.indexOf(tz) !== -1;
    }

    // ── Ordinary opt-outs ────────────────────────────────────────────
    function isOptedOut() {
        if (typeof IS_TRACKING_OPTED_OUT !== 'undefined' && IS_TRACKING_OPTED_OUT) return true;
        try { if (navigator.webdriver) return true; } catch (e) {}
        return false;
    }

    const active = !!ID && isOwnOrigin() && !isInstalled() && !isEEA() && !isOptedOut();

    // ── Load ─────────────────────────────────────────────────────────
    function settle() {
        if (ready) return;
        ready = true;
        const list = waiters;
        waiters = [];
        for (let i = 0; i < list.length; i++) {
            try { list[i](); } catch (e) { /* one waiter must not block the rest */ }
        }
    }

    function load() {
        window.dataLayer = window.dataLayer || [];
        window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
        window.gtag('js', new Date());
        // Conversion measurement only: no ad personalization signals, and
        // no remarketing list is built from this.
        window.gtag('config', ID, { allow_ad_personalization_signals: false });

        const s = document.createElement('script');
        s.async = true;
        s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(ID);
        // settle() on BOTH outcomes: a blocked or failed gtag.js must still
        // release the URL strip waiting behind it.
        s.onload  = settle;
        s.onerror = settle;
        (document.head || document.documentElement).appendChild(s);
        setTimeout(settle, READY_TIMEOUT_MS);
    }

    if (active) {
        load();
    } else {
        // Inactive is the common case (installed app, EEA, opted out).
        // Waiters must still run, immediately, or the URL strip would never
        // happen on any of those loads.
        ready = true;
    }

    // ── Public API ───────────────────────────────────────────────────

    // Run `cb` once gtag.js has settled, or immediately when the tag isn't
    // active. campaign.js holds the click-id strip on this. Never throws,
    // never drops a callback.
    function whenReady(cb) {
        if (typeof cb !== 'function') return;
        if (ready) { try { cb(); } catch (e) {} return; }
        waiters.push(cb);
    }

    // Send one conversion. `name` is a local key, not Google's label (the
    // label lives in config.js so it can be pasted from the Ads UI).
    //
    // ONCE PER PAGE LOAD, per name. The signal being bought is "this click
    // produced someone who plays"; a long session must not outvote ten
    // short ones and teach the bidder to chase outliers.
    function conversion(name) {
        if (!active || !LABEL || fired[name]) return;
        fired[name] = true;
        try {
            window.gtag('event', 'conversion', {
                send_to: ID + '/' + LABEL,
                value: 1.0,
                currency: 'USD',
            });
        } catch (e) { /* fire-and-forget, like every other tracker here */ }
    }

    function isActive() { return active; }

    return { whenReady: whenReady, conversion: conversion, isActive: isActive };
})();

if (typeof window !== 'undefined') window.Ads = Ads;
