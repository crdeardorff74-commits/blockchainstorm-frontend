/**
 * Landing-URL campaign capture (added 2026-12-05, ported from
 * Circuitousness's tracking.js for TANTЯO's Google Ads campaign).
 *
 * `document.referrer` was the only source signal TANTЯO recorded, and a paid
 * click often arrives with none (or a bare host), so paid arrivals were
 * indistinguishable from bookmarks and typed URLs inside "(direct)". The
 * landing query is the one thing that survives the click. Captured ONCE, at
 * load, and sent on BOTH the page-load record and the visit POST (game.js):
 * a paid click that bounces without interacting never becomes a visit row,
 * and for a buy that bounce is the number.
 *
 * Then STRIPPED from the address bar, because a tag left in the URL outlives
 * its campaign: TANTЯO kept receiving `?rdt_cid=` referrers a month after the
 * Reddit ads stopped, since a bookmarked or shared landing URL re-attributes
 * every later visit. For a click id it matters more: each re-capture would
 * report another conversion for one long-dead click. Only these params are
 * removed; ?track and anything else belongs to other code and is kept.
 * Attribution is therefore first touch PER LANDING: the ad click's own load
 * carries the campaign, the player's later organic returns don't.
 *
 * The strip is NOT gated on tracking opt-out: an opted-out browser sends
 * nothing, but still shouldn't carry a live tag around.
 *
 * Must load after ads.js (see the strip below) and before game.js.
 * Payload key names match Circuitousness and `_campaign_fields` /
 * `_click_id_fields` in tantro-back-end/app.py.
 */
const Campaign = (() => {
    'use strict';

    const CAMPAIGN_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign',
                             'utm_content', 'utm_term'];
    // Google Ads auto-tagging appends exactly ONE of these: `gclid`
    // normally, `wbraid` / `gbraid` on iOS traffic where Google withholds
    // the gclid. Which one arrived is stored with the value, because they
    // are separate columns in Google's own conversion-import CSV. Kept even
    // though the tag reports conversions itself: it is the only way to
    // reconcile our numbers against Google's.
    const CLICK_ID_PARAMS = ['gclid', 'wbraid', 'gbraid'];

    const NONE = { source: null, medium: null, name: null, content: null,
                   clickId: null, clickIdType: null };

    const captured = (function () {
        if (typeof location === 'undefined') return NONE;
        let params;
        try { params = new URLSearchParams(location.search || ''); } catch (e) { return NONE; }
        function take(key, cap) {
            const v = params.get(key);
            if (!v) return null;
            // Sliced to the column width the API stores; a longer value is a
            // mistake or a probe, not a campaign name.
            return v.trim().slice(0, cap || 100) || null;
        }
        const out = {
            source:  take('utm_source'),
            medium:  take('utm_medium'),
            name:    take('utm_campaign'),
            content: take('utm_content'),
            clickId: null,
            clickIdType: null,
        };
        // First match wins; auto-tagging only ever sends one.
        for (let i = 0; i < CLICK_ID_PARAMS.length; i++) {
            const v = take(CLICK_ID_PARAMS[i], 200);
            if (v) { out.clickId = v; out.clickIdType = CLICK_ID_PARAMS[i]; break; }
        }
        if (!out.source && !out.medium && !out.name && !out.content && !out.clickId) return NONE;

        function strip() {
            try {
                // Rebuilt from the LIVE URL at strip time, not the snapshot
                // above: the strip is deferred, and other modules (audience.js)
                // remove their own params meanwhile; a stale snapshot would
                // write those back into the address bar.
                const live = new URLSearchParams(location.search || '');
                CAMPAIGN_PARAMS.concat(CLICK_ID_PARAMS).forEach(function (k) { live.delete(k); });
                const q = live.toString();
                history.replaceState(history.state, '',
                    location.pathname + (q ? '?' + q : '') + (location.hash || ''));
            } catch (e) { /* no replaceState (file://, sandbox): capture still stands */ }
        }
        // ⚠ THE STRIP IS DEFERRED BEHIND gtag.js, AND IT FAILS SILENTLY IF
        // THAT IS UNDONE. gtag.js reads the click id from the address bar
        // when it executes, and it loads async, so an immediate strip would
        // routinely beat it on a slow connection: every paid click would
        // still be recorded in OUR database while Google Ads attributed
        // nothing. Ads.whenReady() fires once gtag.js has settled (loaded,
        // failed, or timed out at 4s), or at once when the tag is inactive,
        // so the strip always still happens on this load.
        if (typeof Ads !== 'undefined' && Ads.whenReady) Ads.whenReady(strip);
        else strip();
        return out;
    })();

    /**
     * The fields to merge into a /pageload or /visit body. All null for
     * organic traffic (the server stores NULL, so the admin's campaign
     * tables never grow a blank row).
     */
    function fields() {
        return {
            campaignSource:  captured.source,
            campaignMedium:  captured.medium,
            campaignName:    captured.name,
            campaignContent: captured.content,
            clickId:         captured.clickId,
            clickIdType:     captured.clickIdType,
        };
    }

    return { fields: fields };
})();

if (typeof window !== 'undefined') window.Campaign = Campaign;
