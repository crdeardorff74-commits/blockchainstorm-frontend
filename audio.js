// Audio System Module for TANTЯO
// Handles all sound effects, music, and audio context management

const AudioSystem = (function() {

    // === AUDIO DEBUG LOGGER (collects in memory, no on-screen display) ===
    const _dbgLines = [];
    function _dbg(msg) {
        Logger.debug('🔊DBG: ' + msg);
        _dbgLines.push(new Date().toLocaleTimeString() + ' ' + msg);
        if (_dbgLines.length > 100) _dbgLines.shift();
    }
    function _getDbgLog() {
        return _dbgLines.join('\n');
    }

    // Initialize Web Audio API
    let audioContext;
    try {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        _dbg('audioContext created, state=' + audioContext.state);
        audioContext.addEventListener('statechange', () => _dbg('audioContext statechange → ' + audioContext.state));
    } catch (err) {
        Logger.error('🛡️ Failed to create AudioContext:', err);
        // Create a stub so the rest of the module doesn't crash
        audioContext = {
            state: 'closed',
            resume: () => Promise.resolve(),
            createGain: () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} }),
            createBufferSource: () => ({ connect: () => {}, start: () => {}, stop: () => {} }),
            destination: {},
            addEventListener: () => {}
        };
    }

    // Guard: block music playback until user has interacted.
    // iPad Safari auto-fires change events that call startMusic before any tap.
    let userHasInteracted = false;
    function markUserInteraction() {
        if (!userHasInteracted) {
            userHasInteracted = true;
            _dbg('userHasInteracted = true');
        }
    }
    // Listen for first interaction
    ['touchend', 'click', 'keydown'].forEach(evt => {
        document.addEventListener(evt, markUserInteraction, { once: false, capture: true });
    });

    // iPad detection - iPad Safari can't follow GitHub's 302 redirect chain
    // in Audio elements (error code 4) or fetch (CORS). Route through proxy.
    const _isIOSAudio = navigator.userAgent.includes('iPad') || navigator.userAgent.includes('iPhone') || 
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (_isIOSAudio) _dbg('iOS detected — gesture-blessing workaround active');

// Music system state
let musicPlaying = false;
let musicInterval = null;
let bassOscillator = null;
let lfoOscillator = null;
let kickScheduler = null;

// Menu music state
let menuMusicPlaying = false;
let menuOscillators = [];
let menuMusicElement = null; // MP3 element for menu music
let blessedMenuAudio = null; // Reusable Audio element "blessed" by user gesture (iPad Safari)
let hasPlayedGame = false; // Track if a game has been completed
let gameInProgress = false; // Track if a game is currently running
let fullSongPlayedOnMenu = false; // Track if a full song has completed on main menu

// Music volume controls
let musicVolume = parseFloat(localStorage.getItem('tantro_musicVolume')) || 0.5;
let musicMuted = localStorage.getItem('tantro_musicMuted') === 'true';
let sfxVolume = parseFloat(localStorage.getItem('tantro_sfxVolume')) || 0.7;
let sfxMuted = localStorage.getItem('tantro_sfxMuted') === 'true';

// Platform-forced mute (the CrazyGames container mute button, wired from
// cg-sdk.js). A volume-0 override that outranks the in-game toggles without
// ever touching the player's saved settings — deliberately NOT persisted.
let externalMuted = false;
// "Instrumental Only" music setting (Settings popup toggle). Limits queue
// picks to songs flagged `instrumental` on the OI admin songs page.
// Persisted like the mute/volume prefs above; game.js wires the checkbox
// to setInstrumentalOnly below.
let instrumentalOnly = localStorage.getItem('tantro_instrumentalOnly') === 'true';

// MP3 gameplay music - multiple tracks, served from the shared music host
// (AppConfig.MUSIC_HOST). Direct 200s + CORS on every platform, so the old
// iOS-only Render proxy route is no longer needed.
const MUSIC_BASE_URL = AppConfig.MUSIC_HOST + '/Music/';

// MP3 sound effects — same host, namespaced per game under /SFX/<slug>/.
// (The old back-end proxy existed because GitHub releases sent no CORS
// headers for fetch()+decode and 302-redirected, which iOS couldn't follow.)
const SFX_BASE_URL = AppConfig.MUSIC_HOST + '/SFX/tantro/';

// Sound effect MP3s
const soundEffectFiles = {
    strike: SFX_BASE_URL + 'Strike.mp3',
    lineClear: SFX_BASE_URL + 'LineClear.mp3',
    tsunami: SFX_BASE_URL + 'Tsunami.mp3',
    banjo: SFX_BASE_URL + 'Banjo.mp3'
};

// Per-effect volume levels (0.0 to 1.0)
const soundEffectVolumes = {
    strike: 0.7,
    lineClear: 0.7,
    tsunami: 0.4,  // Quieter for tsunami
    banjo: 0.8     // UFO delivery sound
};

// Decoded AudioBuffers for sound effects (played through Web Audio API)
// Web Audio API bypasses iPad Safari's Audio element autoplay restrictions entirely.
// Once audioContext is resumed (on first user gesture), all buffer playback works.
let soundEffectBuffers = {};
let soundEffectsFetching = false;

// Fetch and decode MP3 sound effects into AudioBuffers
function initSoundEffects() {
    if (soundEffectsFetching) return;
    soundEffectsFetching = true;

    Object.keys(soundEffectFiles).forEach(id => {
        fetch(soundEffectFiles[id])
            .then(response => {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.arrayBuffer();
            })
            .then(arrayBuffer => audioContext.decodeAudioData(arrayBuffer))
            .then(audioBuffer => {
                soundEffectBuffers[id] = audioBuffer;
                _dbg('SFX decoded: ' + id + ' (' + audioBuffer.duration.toFixed(1) + 's)');
            })
            .catch(e => {
                Logger.warn('🔊 SFX load failed for ' + id + ': ' + e.message);
            });
    });
    Logger.info('🔊 Loading sound effects via Web Audio API:', Object.keys(soundEffectFiles));
}

// Play an MP3 sound effect via Web Audio API (works on iPad without user gesture)
function playMP3SoundEffect(effectId, soundToggle) {
    if (!soundToggle || !soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;

    const buffer = soundEffectBuffers[effectId];
    if (buffer) {
        const source = audioContext.createBufferSource();
        const gainNode = audioContext.createGain();
        source.buffer = buffer;
        gainNode.gain.value = (soundEffectVolumes[effectId] || 0.7) * sfxVolume;
        source.connect(gainNode);
        gainNode.connect(audioContext.destination);
        source.start(audioContext.currentTime);
    } else {
        _dbg('SFX buffer not ready for: ' + effectId);
    }
}

// Play banjo sound effect while pausing music, resume when done (UFO easter egg)
function playBanjoWithMusicPause(soundToggle, onComplete = null) {
    if (!soundToggle || !soundToggle.checked) {
        if (onComplete) onComplete();
        return;
    }
    if (sfxMuted || externalMuted) {
        if (onComplete) onComplete();
        return;
    }
    
    const banjoBuffer = soundEffectBuffers['banjo'];
    if (!banjoBuffer) {
        if (onComplete) onComplete();
        return;
    }

    // Directly pause the current music track
    const wasPaused = musicPaused;
    let pausedAudioElement = null;

    if (!wasPaused) {
        // First try the tracked current playing track
        if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
            pausedAudioElement = gameplayMusicElements[currentPlayingTrack];
            pausedAudioElement.pause();
            musicPaused = true;
            Logger.debug('🎵 Paused gameplay music for banjo:', currentPlayingTrack);
        } else {
            // Fallback: find and pause any playing gameplay music element
            for (const [trackId, audio] of Object.entries(gameplayMusicElements)) {
                if (audio && !audio.paused) {
                    pausedAudioElement = audio;
                    pausedAudioElement.pause();
                    musicPaused = true;
                    Logger.debug('🎵 Paused playing audio (fallback) for banjo:', trackId);
                    break;
                }
            }
        }

        // Also check menu music
        if (!pausedAudioElement && menuMusicElement && !menuMusicElement.paused) {
            pausedAudioElement = menuMusicElement;
            pausedAudioElement.pause();
            musicPaused = true;
            Logger.debug('🎵 Paused menu music for banjo');
        }
    }

    // Play banjo via Web Audio API (works on iPad without user gesture)
    const source = audioContext.createBufferSource();
    const gainNode = audioContext.createGain();
    source.buffer = banjoBuffer;
    gainNode.gain.value = (soundEffectVolumes['banjo'] || 0.8) * sfxVolume;
    source.connect(gainNode);
    gainNode.connect(audioContext.destination);

    // Track whether banjo completed (ended or failed) to prevent double-firing
    let banjoCompleted = false;

    function completeBanjo(src) {
        if (banjoCompleted) return;
        banjoCompleted = true;

        if (onComplete) {
            musicPaused = false;
            onComplete();
            Logger.debug('🎵 Banjo finished (' + src + '), running callback');
        } else if (!wasPaused && pausedAudioElement) {
            pausedAudioElement.play().catch(e => Logger.debug('Music resume prevented:', e));
            musicPaused = false;
            Logger.debug('🎵 Music resumed after banjo (' + src + ')');
        }
    }

    source.onended = () => completeBanjo('ended');

    // Safety timeout in case buffer playback doesn't fire onended
    setTimeout(() => completeBanjo('timeout'), Math.ceil(banjoBuffer.duration * 1000) + 500);

    source.start(audioContext.currentTime);
    Logger.debug('🪕 Banjo playing via Web Audio API, music paused');
}

// Initialize sound effects on load (fetch + decode into AudioBuffers)
initSoundEffects();

// ============================================================
// Song library
// ------------------------------------------------------------
// Songs are managed via the OI admin page and fetched from the
// OI API at startup. On every load we:
//   1. Populate the lists from localStorage cache (instant) or
//      from a tiny hardcoded BOOTSTRAP if there's no cache.
//   2. Kick off a background fetch against the OI API.
//   3. When the fetch returns, overwrite the lists + cache and
//      refresh the shuffle queues so any new songs are reachable.
//
// The cache + bootstrap exist so first paint never blocks on a
// cold Render server. The hardcoded BOOTSTRAP is intentionally
// small — a brand-new visitor with a cold API still has music,
// and on their next visit the full cached library takes over.
// ============================================================

const SONG_CACHE_KEY = 'tantro_songLibrary_v1';

// Minimal hardcoded fallback. Refreshed manually whenever the
// "first impression" lineup changes — most edits happen via the
// admin page and never touch this block.
const BOOTSTRAP_LISTS = {
    gameplay: [
        { key: 'disclosure',                     label: 'Disclosure',                      filename: 'Disclosure.mp3' },
        { key: 'bumblestep',                     label: 'Bumblestep',                      filename: 'Bumblestep.mp3' },
        { key: 'i_love_that_for_me',             label: 'I Love That for Me',              filename: 'I.Love.That.for.Me.mp3' },
        { key: 'tantro_fever',                   label: 'TANTЯO Fever',                    filename: 'TANT.O.Fever.mp3' },
        { key: 'vibe_code',                      label: 'Vibe Code',                       filename: 'Vibe.Code.mp3' },
        { key: 'tantro_on_my_hands',             label: 'TANTЯO on My Hands',              filename: 'TANT.O.on.My.Hands.mp3' },
        { key: 'flag_tom_as_spam_abuse',         label: 'Flag Tom as Spam/Abuse',          filename: 'Flag.Tom.as.Spam_Abuse.mp3' },
        { key: 'some_type_of_way',               label: 'Some Type of Way',                filename: 'Some.Type.of.Way.mp3' },
        { key: 'blobs_get_me_high',              label: 'Blobs (Get Me High)',             filename: 'Blobs.Get.Me.High.mp3' },
        { key: 'you_say_tornado',                label: 'You Say Tornado',                 filename: 'You.Say.Tornado.mp3' }
    ],
    credits: [
        { key: 'dead_weight',  label: 'Dead Weight in the Machine', filename: 'Dead.Weight.in.the.Machine.mp3', position: 0 },
        { key: 'cascade_void', label: 'Cascade into the Void',      filename: 'Cascade.into.the.Void.mp3',      position: 1 }
    ],
    menu_only: [
        { key: 'cascade_void_intro', label: 'TANTЯO (Intro)', filename: 'TANT.O.mp3', position: 0 }
    ],
    // album_intro keys must also exist as gameplay songs above.
    album_intro: [
        { key: 'disclosure',                     position: 0 },
        { key: 'bumblestep',                     position: 1 },
        { key: 'i_love_that_for_me',             position: 2 },
        { key: 'tantro_fever',                   position: 3 },
        { key: 'vibe_code',                      position: 4 },
        { key: 'tantro_on_my_hands',             position: 5 },
        { key: 'flag_tom_as_spam_abuse',         position: 6 },
        { key: 'some_type_of_way',               position: 7 },
        { key: 'blobs_get_me_high',              position: 8 },
        { key: 'you_say_tornado',                position: 9 }
    ]
};

// Live song lists. Populated below from cache or bootstrap before
// initShuffleQueues runs; later refreshed by the API.
let gameplaySongs = [];
let creditsSongs = [];
let menuOnlySongs = [];
let ALBUM_PLAYLIST_ORDER = [];

function _rowToSong(row) {
    return { id: row.key, name: row.label, file: MUSIC_BASE_URL + row.filename,
             instrumental: !!row.instrumental,
             // 2 = timed lyrics: the now-playing box shows the sung line (lyrics-line.js).
             lyrics: row.lyrics | 0 };
}

function loadSongsFromData(data) {
    const lists = (data && data.lists) || {};

    // Gameplay & credits: API returns them in (position-then-label) order
    // already, but we sort defensively so changes to API ordering don't break.
    const sortByPosThenLabel = (a, b) => {
        const ap = (a.position === null || a.position === undefined) ? Infinity : a.position;
        const bp = (b.position === null || b.position === undefined) ? Infinity : b.position;
        if (ap !== bp) return ap - bp;
        return (a.label || '').localeCompare(b.label || '');
    };

    // Family-strict platforms (CrazyGames requires PEGI 12): songs the admin
    // flagged `explicit` don't reach any playlist — but a censored twin can
    // stand in. Convention (same as Circuitousness): a row whose key is
    // `<base>_censored` is the clean re-cut of the song keyed `<base>`.
    // Twins never play as their own list entries anywhere; they exist only
    // to substitute. Applying this here — the single funnel for cache,
    // bootstrap, AND fresh API data — means every consumer (queues, album
    // order) only ever sees final pools.
    //   family-strict origin: explicit row → replaced by its twin (twin's
    //     label/filename, ORIGINAL's position so ordering is preserved);
    //     no twin → dropped.
    //   other origins: explicit row plays as-is; the twin is hidden.
    //   orphan `_censored` row (its base key isn't in any list): treated as
    //     a normal song — the admin evidently only published the clean cut.
    // A twin mistakenly flagged explicit itself is never substituted (that
    // would defeat the point) — its base row just drops.
    const familyStrict = (typeof IS_CRAZYGAMES !== 'undefined' && IS_CRAZYGAMES);
    const CENSORED_SUFFIX = '_censored';
    const isCensoredKey = (k) => typeof k === 'string'
        && k.length > CENSORED_SUFFIX.length && k.endsWith(CENSORED_SUFFIX);
    const rawGameplay = lists.gameplay  || [];
    const rawCredits  = lists.credits   || [];
    const rawMenuOnly = lists.menu_only || [];
    // Twin lookup spans the UNION of the lists, so a twin attached to any
    // one list covers its base song in all of them.
    const allRows  = [].concat(rawGameplay, rawCredits, rawMenuOnly);
    const baseKeys = new Set();
    const twinByKey = {};
    for (const r of allRows) {
        if (!r || typeof r.key !== 'string') continue;
        if (isCensoredKey(r.key)) twinByKey[r.key] = r;
        else baseKeys.add(r.key);
    }
    const substitutedKeys = {}; // base key → twin key (for album-order remap)
    const clean = (rows) => {
        const out = [];
        for (const r of rows) {
            if (!r) continue;
            // Twin of a published base song: never a standalone entry.
            if (isCensoredKey(r.key)
                && baseKeys.has(r.key.slice(0, -CENSORED_SUFFIX.length))) continue;
            if (familyStrict && r.explicit) {
                const twin = twinByKey[r.key + CENSORED_SUFFIX];
                if (twin && !twin.explicit) {
                    substitutedKeys[r.key] = twin.key;
                    out.push({
                        key:          twin.key,
                        label:        twin.label,
                        filename:     twin.filename,
                        position:     r.position,
                        instrumental: !!twin.instrumental,
                        lyrics:       twin.lyrics | 0
                    });
                }
                continue;
            }
            out.push(r);
        }
        return out;
    };

    gameplaySongs = clean(rawGameplay).sort(sortByPosThenLabel).map(_rowToSong);
    creditsSongs  = clean(rawCredits).sort(sortByPosThenLabel).map(_rowToSong);
    menuOnlySongs = clean(rawMenuOnly).sort(sortByPosThenLabel).map(_rowToSong);

    // Album intro: only positioned entries, sorted by position. On
    // family-strict origins, remap substituted keys to their twins and drop
    // keys whose songs were removed, so the sequence never references a
    // missing song.
    const gameplayKeySet = new Set(gameplaySongs.map(s => s.id));
    ALBUM_PLAYLIST_ORDER = (lists.album_intro || [])
        .filter(r => r.position !== null && r.position !== undefined)
        .slice()
        .sort((a, b) => a.position - b.position)
        .map(r => substitutedKeys[r.key] || r.key)
        .filter(k => !familyStrict || gameplayKeySet.has(k));
}

function loadCachedSongs() {
    try {
        const raw = localStorage.getItem(SONG_CACHE_KEY);
        if (!raw) return false;
        const data = JSON.parse(raw);
        if (!data || !data.lists) return false;
        loadSongsFromData(data);
        return true;
    } catch (e) {
        Logger.warn('🎵 Failed to load cached song library:', e);
        return false;
    }
}

function cacheSongs(data) {
    try {
        localStorage.setItem(SONG_CACHE_KEY, JSON.stringify(data));
    } catch (e) {
        Logger.warn('🎵 Failed to cache song library:', e);
    }
}

async function fetchSongsFromAPI() {
    try {
        const res = await apiFetch(`${AppConfig.AUTH_API}/api/songs?game=tantro`, {
            timeout: 15000,
            silent: true
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        if (!data || !data.lists) return null;
        // Reject obviously-empty responses (would wipe out the playable
        // library on a bad deploy). At minimum we expect SOME gameplay songs.
        const gp = data.lists.gameplay || [];
        if (!gp.length) {
            Logger.warn('🎵 Song API returned empty gameplay list; ignoring');
            return null;
        }
        return data;
    } catch (e) {
        Logger.warn('🎵 Song API fetch error:', e);
        return null;
    }
}

// Tracks whether the live song library can be trusted to be complete.
// True after a successful cache hit or API refresh; false while the
// initial BOOTSTRAP is in use. Consumers like initShuffleQueues use this
// to decide whether to validate saved queues against the library.
let songLibraryAuthoritative = false;

// Synchronous boot: cache → bootstrap. Runs immediately so the
// existing initShuffleQueues() call further down sees populated arrays.
if (loadCachedSongs()) {
    songLibraryAuthoritative = true;
    Logger.info('🎵 Loaded song library from cache (gameplay=' + gameplaySongs.length + ', credits=' + creditsSongs.length + ')');
} else {
    loadSongsFromData({ lists: BOOTSTRAP_LISTS });
    Logger.info('🎵 Using bootstrap song list (no cache yet — full library will arrive from API)');
}

// (gameplaySongs/creditsSongs/menuOnlySongs/ALBUM_PLAYLIST_ORDER are now populated)
// Original inline song arrays were replaced by the library loader above; see
// admin/songs/ on the OI website to manage entries.



// F Word songs - special easter egg songs delivered by UFO at 42 lines.
// Explicit by nature, so on family-strict CrazyGames origins the list stays
// empty — the UFO/menu easter eggs then never queue one (insertFWordSong
// no-ops on an empty list).
const F_WORD_BASE_URL = AppConfig.MUSIC_HOST + '/Music-F-Word/';
const fWordSongs = [];
if (!(typeof IS_CRAZYGAMES !== 'undefined' && IS_CRAZYGAMES)) {
    for (let i = 1; i <= 20; i++) {
        fWordSongs.push({
            id: `f_word_${i}`,
            name: `F Word (${i})`,
            file: F_WORD_BASE_URL + `F.Word.${i}.mp3`
        });
    }
}

// Override for next song (used by UFO easter egg)
let nextSongOverride = null;

// All songs combined for audio element initialization
let allSongs = [];
function rebuildAllSongs() {
    allSongs = [...gameplaySongs, ...creditsSongs, ...menuOnlySongs, ...fWordSongs];
}
rebuildAllSongs();


let gameplayMusicElements = {};
let currentPlayingTrack = null;
let blessedGameplayAudio = null; // Reusable Audio element "blessed" by user gesture (iPad Safari)

// Persistent shuffle queues - saved to localStorage, persist across sessions
let gameplayShuffleQueue = [];
let creditsShuffleQueue = [];
let combinedShuffleQueue = [];
let fWordShuffleQueue = [];
let albumPlaylist = []; // Ordered album playlist for first-time players
let yesAndIntroSong = null; // Mandatory first song for first 3 visits ("Yes, And..." variants)
let lastPlayedGameplaySong = null;
let lastPlayedCreditsSong = null;

// localStorage keys for queue persistence
const GAMEPLAY_QUEUE_KEY = 'tantro_gameplayQueue';
const FWORD_QUEUE_KEY = 'tantro_fwordQueue';
const PURGED_SONGS_KEY = 'tantro_purgedSongs';
const ALBUM_QUEUE_KEY = 'tantro_albumPlaylist';
const ALBUM_ORDER_FINGERPRINT_KEY = 'tantro_albumPlaylistOrderFingerprint';

// Tiny stable fingerprint of an ordered key list — used to detect when an
// admin edits the album_intro list so we can reconcile the saved
// in-progress albumPlaylist with the new order.
function albumOrderFingerprint(orderArr) {
    return (orderArr || []).join('|');
}

// Reconcile a saved in-progress album playlist with an edited album_intro
// order. Admin edits NO LONGER restart the playlist (policy dropped
// 2026-07-26 — every list tweak was resetting the whole player base to
// song 1). Songs the player already heard stay heard, brand-new songs
// queue at their curated position, deleted songs drop, and reorders apply
// only to the unplayed remainder. The old fingerprint doubles as the
// record of which songs were curated back then — in-old-list but
// not-in-saved ⇒ played — so no new storage schema is needed. A
// null/corrupt saved playlist errs toward "played": this path must never
// force a re-listen.
function reconcileAlbumPlaylist(saved, oldFingerprint) {
    const savedArr = Array.isArray(saved) ? saved : [];
    const oldCurated = new Set((oldFingerprint || '').split('|').filter(id => id));
    const savedIds = new Set(savedArr);
    // Curated part: current order, keeping songs still unplayed plus songs
    // the old list never contained (i.e. newly added).
    const curatedRemainder = ALBUM_PLAYLIST_ORDER.filter(id =>
        savedIds.has(id) || !oldCurated.has(id)
    );
    // Tail: the player's in-progress shuffled remainder (never-curated
    // entries), minus anything now promoted into the curated list.
    const currentCurated = new Set(ALBUM_PLAYLIST_ORDER);
    const tail = savedArr.filter(id =>
        !currentCurated.has(id) && !oldCurated.has(id)
    );
    return [...curatedRemainder, ...tail];
}
const VISIT_COUNT_KEY = 'tantro_visitCount'; // Tracks how many times the player has visited (for intro songs)

// "Yes, And..." intro songs — mandatory first song for the player's first 3 visits
// const YES_AND_INTRO_SONGS = ['yes_and', 'yes_and_polka', 'yes_and_techno'];

// All "Yes, And..." song IDs — excluded from shuffle queues (only appear as intro songs)
// const YES_AND_FAMILY = ['yes_and', 'yes_and_polka', 'yes_and_reggae', 'yes_and_redux', 'yes_and_techno'];

// Replay mode - play specific tracks in order instead of shuffle
let replayModeActive = false;
let replayTrackList = [];       // Array of {trackId, trackName} from recording
let replayTrackIndex = 0;       // Current position in replay track list

// Track recently played song families (base names before parentheses)
// This prevents variants of the same song from playing too close together
let recentlyPlayedFamilies = []; // Stores last 4 song families
const MIN_FAMILY_SEPARATION = 4; // At least 4 other songs between same-family songs

// Track song history for skip backwards functionality
let songHistory = []; // Songs played in order (most recent at end)
let forwardHistory = []; // Songs to return to when skipping forward after going back
const MAX_SONG_HISTORY = 20;

// Callback for when song changes (so game.js can update display)
let onSongChangeCallback = null;

// Callback for when pause state changes (so game.js can update button)
let onPauseStateChangeCallback = null;

function setOnSongChangeCallback(callback) {
    onSongChangeCallback = callback;
}

function setOnPauseStateChangeCallback(callback) {
    onPauseStateChangeCallback = callback;
}

// Notify listeners that pause state changed
function notifyPauseStateChange() {
    if (onPauseStateChangeCallback) {
        onPauseStateChangeCallback(musicPaused);
    }
}

// Notify listeners that song changed
function notifySongChange() {
    if (onSongChangeCallback) {
        onSongChangeCallback(getCurrentSongInfo());
    }
    // Update media session metadata for lock screens and media controls
    updateMediaSessionMetadata();
    updateMediaSessionState();
    
    // Record music track change for replay
    if (window.GameRecorder && window.GameRecorder.isActive()) {
        const songInfo = getCurrentSongInfo();
        if (songInfo) {
            window.GameRecorder.recordMusicTrack(songInfo.id, songInfo.name);
        }
    }
}

// Get current song information
function getCurrentSongInfo() {
    if (!currentPlayingTrack) {
        return null;
    }
    
    const song = allSongs.find(s => s.id === currentPlayingTrack);
    const audio = gameplayMusicElements[currentPlayingTrack];
    
    if (!song || !audio) {
        return null;
    }
    
    // Strip the parenthesized number from F Word songs for display
    // "F Word (3)" -> "F Word"
    let displayName = song.name;
    if (currentPlayingTrack.startsWith('f_word_')) {
        displayName = 'F Word';
    }
    
    return {
        id: currentPlayingTrack,
        name: displayName,
        duration: audio.duration || 0,
        currentTime: audio.currentTime || 0,
        file: song.file,
        lyrics: song.lyrics | 0
    };
}

// Skip to next song (only works in shuffle mode)
// Insert the next F Word song from the shuffle queue (UFO easter egg)
function insertFWordSong() {
    // Family-strict origins keep fWordSongs empty — nothing to queue.
    if (fWordSongs.length === 0) return null;
    // Get next song from F Word queue (refills when empty)
    if (fWordShuffleQueue.length === 0) {
        fWordShuffleQueue = shuffleArray(fWordSongs.map(s => s.id));
        Logger.debug('🛸 Refilled F Word queue:', fWordShuffleQueue.length, 'songs');
    }
    
    const songId = fWordShuffleQueue.pop();
    const selectedSong = fWordSongs.find(s => s.id === songId);
    
    // Save updated queue to storage
    saveQueuesToStorage();
    
    nextSongOverride = selectedSong;
    Logger.debug('🛸 F Word song queued:', selectedSong.name, '| Queue remaining:', fWordShuffleQueue.length);
    return selectedSong;
}

// Insert a specific F Word song by ID (for replay - doesn't affect queue)
function insertFWordSongById(songId) {
    const selectedSong = fWordSongs.find(s => s.id === songId);
    if (selectedSong) {
        nextSongOverride = selectedSong;
        Logger.debug('🛸 F Word song queued (replay):', selectedSong.name);
        return selectedSong;
    }
    // Fallback to queue if not found
    return insertFWordSong();
}

function skipToNextSong() {
    if (!musicPlaying || !isPlaylistMode()) {
        Logger.info('🎵 Skip next: Not in playlist mode or not playing');
        return false;
    }

    // Stop current track
    if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
        const audio = gameplayMusicElements[currentPlayingTrack];
        audio.pause();
        audio.currentTime = 0;
    }
    
    // Add current song to history before switching
    if (currentPlayingTrack) {
        songHistory.push(currentPlayingTrack);
        if (songHistory.length > MAX_SONG_HISTORY) {
            songHistory.shift();
        }
    }
    
    // Check if we have songs in forward history (user went back, now going forward)
    if (forwardHistory.length > 0) {
        const nextSongId = forwardHistory.pop();
        let audio = gameplayMusicElements[nextSongId];
        const song = allSongs.find(s => s.id === nextSongId);
        
        if (!audio && song) {
            audio = new Audio();
            audio.volume = (musicMuted || externalMuted) ? 0 : musicVolume;
            audio.addEventListener('ended', onSongEnded);
            gameplayMusicElements[nextSongId] = audio;
        }
        
        if (audio && song) {
            musicPlaying = true;
            currentPlayingTrack = nextSongId;
            audio.loop = false;
            audio.src = song.file;
            audio.currentTime = 0;
            audio.play().catch(e => Logger.debug('Music autoplay prevented:', e));
            Logger.info('🎵 Returned forward to:', song.name);
            notifySongChange();
            return true;
        }
    }
    
    // Clear forward history when proceeding to new songs
    forwardHistory = [];
    
    musicPlaying = false;
    currentPlayingTrack = null;
    
    // Start next track
    if (currentMusicSelectElement) {
        startMusic(null, currentMusicSelectElement);
    }
    
    Logger.info('🎵 Skipped to next song');
    return true;
}

// Skip to previous song (only works in shuffle mode)
function skipToPreviousSong() {
    if (!musicPlaying || !isPlaylistMode()) {
        Logger.info('🎵 Skip prev: Not in playlist mode or not playing');
        return false;
    }
    
    if (songHistory.length === 0) {
        Logger.info('🎵 Skip prev: No song history');
        return false;
    }
    
    // Stop current track and save to forward history
    if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
        const audio = gameplayMusicElements[currentPlayingTrack];
        audio.pause();
        audio.currentTime = 0;
        
        // Save current song to forward history so we can return to it
        forwardHistory.push(currentPlayingTrack);
    }
    
    // Get previous song from history
    const prevSongId = songHistory.pop();
    
    musicPlaying = false;
    currentPlayingTrack = null;
    
    // Play the previous song directly
    let audio = gameplayMusicElements[prevSongId];
    const song = allSongs.find(s => s.id === prevSongId);
    
    if (!audio && song) {
        audio = new Audio();
        audio.volume = (musicMuted || externalMuted) ? 0 : musicVolume;
        audio.addEventListener('ended', onSongEnded);
        gameplayMusicElements[prevSongId] = audio;
    }
    
    if (audio && song) {
        musicPlaying = true;
        currentPlayingTrack = prevSongId;
        audio.loop = false;
        audio.src = song.file;
        audio.currentTime = 0;
        audio.play().catch(e => Logger.debug('Music autoplay prevented:', e));
        Logger.info('🎵 Skipped back to:', song.name);
        notifySongChange();
    }
    
    return true;
}

// Check if there's a previous song in history
function hasPreviousSong() {
    return songHistory.length > 0 && isPlaylistMode() && musicPlaying;
}

// Track if music is paused (vs stopped)
let musicPaused = false;

// Pause current music (gameplay or menu)
function pauseCurrentMusic() {
    if (musicPaused) return;
    
    // Pause gameplay music if playing
    if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
        const audio = gameplayMusicElements[currentPlayingTrack];
        audio.pause();
        musicPaused = true;
        updateMediaSessionState();
        notifyPauseStateChange();
        Logger.debug('🎵 Music paused');
        return true;
    }
    
    // Pause menu music if playing
    if (menuMusicElement && menuMusicPlaying) {
        menuMusicElement.pause();
        musicPaused = true;
        updateMediaSessionState();
        notifyPauseStateChange();
        Logger.debug('🎵 Menu music paused');
        return true;
    }
    
    return false;
}

// Resume paused music
function resumeCurrentMusic() {
    if (!musicPaused) return;
    
    // Resume gameplay music if it was playing
    if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
        const audio = gameplayMusicElements[currentPlayingTrack];
        audio.play().catch(e => Logger.debug('Music resume prevented:', e));
        musicPaused = false;
        updateMediaSessionState();
        notifyPauseStateChange();
        Logger.debug('🎵 Music resumed');
        return true;
    }
    
    // Resume menu music if it was playing
    if (menuMusicElement && menuMusicPlaying) {
        menuMusicElement.play().catch(e => Logger.debug('Menu music resume prevented:', e));
        musicPaused = false;
        updateMediaSessionState();
        notifyPauseStateChange();
        Logger.debug('🎵 Menu music resumed');
        return true;
    }
    
    return false;
}

// Toggle music pause state
function toggleMusicPause() {
    if (musicPaused) {
        resumeCurrentMusic();
        return false; // Now playing
    } else {
        pauseCurrentMusic();
        return true; // Now paused
    }
}

// Check if music is currently paused
function isMusicPaused() {
    return musicPaused;
}

// Media Session API for hardware media controls (earbuds, keyboards, etc.)
function setupMediaSession() {
    if (!('mediaSession' in navigator)) {
        Logger.info('🎵 Media Session API not supported');
        return;
    }
    
    // Set up action handlers for media controls
    navigator.mediaSession.setActionHandler('play', () => {
        if (musicPaused) {
            resumeCurrentMusic();
            updateMediaSessionState();
        }
    });
    
    navigator.mediaSession.setActionHandler('pause', () => {
        if (!musicPaused) {
            pauseCurrentMusic();
            updateMediaSessionState();
        }
    });
    
    // Some devices send 'playpause' toggle instead of separate play/pause
    try {
        navigator.mediaSession.setActionHandler('playpause', () => {
            toggleMusicPause();
            updateMediaSessionState();
        });
    } catch (e) {
        // playpause not supported on all browsers
    }
    
    // Skip controls
    try {
        navigator.mediaSession.setActionHandler('nexttrack', () => {
            skipToNextSong();
        });
    } catch (e) {
        // nexttrack not supported
    }
    
    try {
        navigator.mediaSession.setActionHandler('previoustrack', () => {
            skipToPreviousSong();
        });
    } catch (e) {
        // previoustrack not supported
    }
    
    // Handle seek requests from iOS Control Center / lock screen
    try {
        navigator.mediaSession.setActionHandler('seekto', (details) => {
            const audio = currentPlayingTrack && gameplayMusicElements[currentPlayingTrack];
            const menuAudio = menuMusicElement;
            const target = audio || menuAudio;
            if (target && details.seekTime != null) {
                target.currentTime = details.seekTime;
            }
        });
    } catch (e) {
        // seekto not supported
    }
    
    Logger.info('🎵 Media Session API initialized - earbud/media key controls enabled');
}

// Update Media Session metadata with current song info
function updateMediaSessionMetadata() {
    if (!('mediaSession' in navigator)) return;
    
    const songInfo = getCurrentSongInfo();
    if (songInfo) {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: songInfo.name,
            artist: 'TANTЯO',
            album: 'Game Soundtrack'
        });
    }
}

// Update Media Session playback state
function updateMediaSessionState() {
    if (!('mediaSession' in navigator)) return;
    
    if (musicPaused) {
        navigator.mediaSession.playbackState = 'paused';
    } else if (musicPlaying || menuMusicPlaying) {
        navigator.mediaSession.playbackState = 'playing';
    } else {
        navigator.mediaSession.playbackState = 'none';
    }
}

// Initialize Media Session on load
setupMediaSession();

// Extract the "family" (base name) of a song - the part before any parentheses
// e.g., "The Pit (Techno Mix)" -> "The Pit"
// e.g., "Cascade into the Void (Nervous Mix)" -> "Cascade into the Void"
// e.g., "Falling Blocks Reactor" -> "Falling Blocks Reactor"
function getSongFamily(songName) {
    const parenIndex = songName.indexOf('(');
    if (parenIndex > 0) {
        return songName.substring(0, parenIndex).trim();
    }
    return songName;
}

// Get the song name from an id
function getSongNameById(songId, songList) {
    const song = songList.find(s => s.id === songId);
    return song ? song.name : songId;
}

// Fisher-Yates shuffle helper
function shuffleArray(array) {
    const shuffled = [...array];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
}

// Helper: get gameplay song IDs for shuffle queues
function getShuffleableGameplaySongIds() {
    // const yesAndSet = new Set(YES_AND_FAMILY);
    // return gameplaySongs.map(s => s.id).filter(id => !yesAndSet.has(id));
    return gameplaySongs.map(s => s.id);
}

// Initialize shuffle queues at load time - load from localStorage or create new
function initShuffleQueues() {
    // Determine mandatory "Yes, And..." intro song based on visit count
    // const visitCount = parseInt(localStorage.getItem(VISIT_COUNT_KEY) || '0', 10);
    // if (visitCount < YES_AND_INTRO_SONGS.length) {
    //     const introId = YES_AND_INTRO_SONGS[visitCount];
    //     if (!isSongPurged(introId) && allSongs.some(s => s.id === introId)) {
    //         yesAndIntroSong = introId;
    //         Logger.debug('🎵 Visit #' + (visitCount + 1) + ': mandatory intro song "' + introId + '"');
    //     }
    // }

    // Try to load gameplay queue from localStorage
    const savedGameplayQueue = localStorage.getItem(GAMEPLAY_QUEUE_KEY);
    if (savedGameplayQueue && savedGameplayQueue.includes('regae') || savedGameplayQueue && savedGameplayQueue.includes('Regae')) {
        // v3.62: song IDs were renamed to fix "regae" → "reggae" typo; invalidate stale queues
        Logger.debug('🎵 Detected stale song IDs (regae typo), regenerating playlist');
        gameplayShuffleQueue = shuffleArray(getShuffleableGameplaySongIds());
    } else if (savedGameplayQueue) {
        try {
            gameplayShuffleQueue = JSON.parse(savedGameplayQueue);
            // Validate against the library — but only when the library is authoritative.
            // While running from the BOOTSTRAP (small fallback), keep the saved queue
            // intact; patchShuffleQueuesAfterLibraryRefresh() will reconcile it once
            // the full library arrives from the API.
            if (songLibraryAuthoritative) {
                gameplayShuffleQueue = gameplayShuffleQueue.filter(id =>
                    gameplaySongs.some(s => s.id === id)
                );
            }
            Logger.debug('🎵 Loaded gameplay queue from storage:', gameplayShuffleQueue.length, 'songs remaining');
        } catch (e) {
            Logger.warn('🎵 Failed to parse saved gameplay queue, creating new');
            gameplayShuffleQueue = shuffleArray(getShuffleableGameplaySongIds());
        }
    } else {
        // First-ever player: build full playlist with album order first, then remaining songs shuffled
        const excludeFromAlbum = new Set([...ALBUM_PLAYLIST_ORDER]);
        const remainingSongs = shuffleArray(getShuffleableGameplaySongIds().filter(id => !excludeFromAlbum.has(id)));
        albumPlaylist = [...ALBUM_PLAYLIST_ORDER, ...remainingSongs];
        gameplayShuffleQueue = shuffleArray(getShuffleableGameplaySongIds());
        Logger.debug('🎵 Created full album playlist for first-time player (' + ALBUM_PLAYLIST_ORDER.length + ' ordered + ' + remainingSongs.length + ' shuffled = ' + albumPlaylist.length + ' total)');
    }

    // Try to load album playlist from localStorage (returning player mid-album).
    // If the SOURCE order (ALBUM_PLAYLIST_ORDER) has changed since we last
    // saved the playlist, reconcile the saved one with the new order so the
    // edit takes effect without restarting the player's progress. Only
    // applies when the library is authoritative — while running on
    // BOOTSTRAP we can't trust the comparison.
    const savedAlbumPlaylist = localStorage.getItem(ALBUM_QUEUE_KEY);
    if (savedAlbumPlaylist) {
        let saved = null;
        try {
            const parsed = JSON.parse(savedAlbumPlaylist);
            if (Array.isArray(parsed)) saved = parsed;
        } catch (e) {}
        const currentFingerprint = albumOrderFingerprint(ALBUM_PLAYLIST_ORDER);
        const savedFingerprint = localStorage.getItem(ALBUM_ORDER_FINGERPRINT_KEY) || '';
        if (songLibraryAuthoritative && savedFingerprint && savedFingerprint !== currentFingerprint) {
            Logger.info('🎵 Album order changed since last visit — reconciling album playlist');
            albumPlaylist = reconcileAlbumPlaylist(saved, savedFingerprint);
        } else if (saved) {
            albumPlaylist = saved;
        } else {
            Logger.warn('🎵 Failed to parse saved album playlist, clearing');
            albumPlaylist = [];
        }
        if (songLibraryAuthoritative) {
            albumPlaylist = albumPlaylist.filter(id => allSongs.some(s => s.id === id));
        }
        if (albumPlaylist.length > 0) {
            Logger.debug('🎵 Loaded album playlist from storage:', albumPlaylist.length, 'songs remaining');
        }
    }

    // Try to load F Word queue from localStorage
    const savedFWordQueue = localStorage.getItem(FWORD_QUEUE_KEY);
    if (savedFWordQueue) {
        try {
            fWordShuffleQueue = JSON.parse(savedFWordQueue);
            // Validate that saved IDs are still valid songs
            fWordShuffleQueue = fWordShuffleQueue.filter(id => 
                fWordSongs.some(s => s.id === id)
            );
            Logger.debug('🛸 Loaded F Word queue from storage:', fWordShuffleQueue.length, 'songs remaining');
        } catch (e) {
            Logger.warn('🛸 Failed to parse saved F Word queue, creating new');
            fWordShuffleQueue = shuffleArray(fWordSongs.map(s => s.id));
        }
    } else {
        fWordShuffleQueue = shuffleArray(fWordSongs.map(s => s.id));
        Logger.debug('🛸 Created new F Word shuffle queue');
    }
    
    // Credits queue plays in the fixed order defined by creditsSongs
    // (reversed here because getNextFromQueue pops from the end)
    creditsShuffleQueue = creditsSongs.map(s => s.id).reverse();

    // Combined queue for "Game Playlist + End Credits" mode
    combinedShuffleQueue = shuffleArray([...gameplaySongs, ...creditsSongs].map(s => s.id));
    
    // Save initial queues
    saveQueuesToStorage();
    
    Logger.debug('🎵 Gameplay queue:', gameplayShuffleQueue.length, 'songs');
    Logger.debug('🛸 F Word queue:', fWordShuffleQueue.length, 'songs');
}

// Save queues to localStorage
function saveQueuesToStorage() {
    try {
        localStorage.setItem(GAMEPLAY_QUEUE_KEY, JSON.stringify(gameplayShuffleQueue));
        localStorage.setItem(FWORD_QUEUE_KEY, JSON.stringify(fWordShuffleQueue));
        localStorage.setItem(ALBUM_QUEUE_KEY, JSON.stringify(albumPlaylist));
        // Persist the album_intro order the current albumPlaylist was built
        // from, so on the next visit we can detect admin reorders.
        localStorage.setItem(ALBUM_ORDER_FINGERPRINT_KEY, albumOrderFingerprint(ALBUM_PLAYLIST_ORDER));
    } catch (e) {
        Logger.warn('🎵 Failed to save queues to storage:', e);
    }
}

// ============================================
// SONG PURGE SYSTEM
// ============================================
// Purged songs are stored as {songId: expirationTimestamp} where null = indefinite

// Load purged songs from localStorage
function loadPurgedSongs() {
    try {
        const saved = localStorage.getItem(PURGED_SONGS_KEY);
        if (saved) {
            return JSON.parse(saved);
        }
    } catch (e) {
        Logger.warn('🎵 Failed to load purged songs:', e);
    }
    return {};
}

// Save purged songs to localStorage
function savePurgedSongs(purgedSongs) {
    try {
        localStorage.setItem(PURGED_SONGS_KEY, JSON.stringify(purgedSongs));
    } catch (e) {
        Logger.warn('🎵 Failed to save purged songs:', e);
    }
}

// Check if a song is currently purged
function isSongPurged(songId) {
    const purgedSongs = loadPurgedSongs();
    if (!purgedSongs[songId]) return false;
    
    const expiration = purgedSongs[songId];
    // null means indefinite purge
    if (expiration === null) return true;
    
    // Check if expired
    if (Date.now() > expiration) {
        // Expired - remove from purge list
        delete purgedSongs[songId];
        savePurgedSongs(purgedSongs);
        Logger.debug('🎵 Purge expired for:', songId);
        return false;
    }
    
    return true;
}

// Purge a song with optional duration
// duration: milliseconds, or null for indefinite
function purgeSong(songId, duration) {
    const purgedSongs = loadPurgedSongs();
    const expiration = duration ? Date.now() + duration : null;
    purgedSongs[songId] = expiration;
    savePurgedSongs(purgedSongs);
    
    // Also remove from the current queue so it won't play next
    const index = gameplayShuffleQueue.indexOf(songId);
    if (index > -1) {
        gameplayShuffleQueue.splice(index, 1);
        saveQueuesToStorage();
    }
    
    const song = allSongs.find(s => s.id === songId);
    const songName = song ? song.name : songId;
    if (duration === null) {
        Logger.debug('🚫 Purged indefinitely:', songName);
    } else {
        const days = Math.round(duration / (24 * 60 * 60 * 1000));
        Logger.debug(`🚫 Purged for ${days} days:`, songName);
    }
}

// Get all currently purged songs (with expiration info)
function getPurgedSongs() {
    const purgedSongs = loadPurgedSongs();
    const result = [];
    const now = Date.now();
    let changed = false;
    
    for (const [songId, expiration] of Object.entries(purgedSongs)) {
        // Skip expired purges
        if (expiration !== null && now > expiration) {
            delete purgedSongs[songId];
            changed = true;
            continue;
        }
        
        const song = allSongs.find(s => s.id === songId);
        result.push({
            songId,
            songName: song ? song.name : songId,
            expiration,
            isIndefinite: expiration === null
        });
    }
    
    if (changed) {
        savePurgedSongs(purgedSongs);
    }
    
    return result;
}

// Clear all purged songs
function clearAllPurgedSongs() {
    savePurgedSongs({});
    Logger.debug('🎵 Cleared all purged songs');
}

// Skip to next song with purge support
// purgeType: 'none', 'short' (1 week), 'long' (3 days), 'indefinite'
function skipToNextSongWithPurge(purgeType = 'none') {
    if (!musicPlaying || !isPlaylistMode()) {
        Logger.info('🎵 Skip next: Not in playlist mode or not playing');
        return { skipped: false };
    }
    
    const skippedSongId = currentPlayingTrack;
    const skippedSong = skippedSongId ? allSongs.find(s => s.id === skippedSongId) : null;
    let purgeInfo = null;
    
    // Handle purge based on type
    if (skippedSongId && purgeType !== 'none') {
        const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
        const ONE_WEEK = 7 * 24 * 60 * 60 * 1000;
        
        switch (purgeType) {
            case 'short':
                // Skipped before 30 seconds - purge for 1 week
                purgeSong(skippedSongId, ONE_WEEK);
                purgeInfo = { duration: 'week', songName: skippedSong?.name };
                break;
            case 'long':
                // Skipped after 30 seconds - purge for 3 days
                purgeSong(skippedSongId, THREE_DAYS);
                purgeInfo = { duration: '3days', songName: skippedSong?.name };
                break;
            case 'indefinite':
                // Hold skip - purge indefinitely
                purgeSong(skippedSongId, null);
                purgeInfo = { duration: 'indefinite', songName: skippedSong?.name };
                break;
        }
    }
    
    // Now do the regular skip
    skipToNextSong();
    
    return { skipped: true, purgeInfo };
}

// Reset shuffle queue (for replay consistency)
function resetShuffleQueue() {
    gameplayShuffleQueue = shuffleArray(getShuffleableGameplaySongIds());
    lastPlayedGameplaySong = null;
    saveQueuesToStorage();
    Logger.debug('🎵 Reset gameplay shuffle queue for replay');
}

// Set replay mode with specific track list from recording
function setReplayTracks(trackList) {
    replayModeActive = true;
    replayTrackList = trackList || [];
    replayTrackIndex = 0;
    nextSongOverride = null; // Clear any leftover queued F Word song
    Logger.debug('🎵 Replay mode enabled with', replayTrackList.length, 'tracks:', replayTrackList.map(t => t.trackName || t.trackId));
}

// Clear replay mode (return to normal shuffle)
function clearReplayTracks() {
    replayModeActive = false;
    replayTrackList = [];
    replayTrackIndex = 0;
    nextSongOverride = null; // Clear any queued F Word song
    Logger.debug('🎵 Replay mode disabled, returning to shuffle');
}

// Get next track from replay list (returns null if exhausted)
function getNextReplayTrack() {
    if (!replayModeActive || replayTrackIndex >= replayTrackList.length) {
        return null;
    }
    const track = replayTrackList[replayTrackIndex];
    replayTrackIndex++;
    Logger.debug('🎵 Replay track', replayTrackIndex, 'of', replayTrackList.length, ':', track.trackName || track.trackId);
    return track.trackId;
}

// --- "Instrumental Only" helpers ------------------------------------
// Songs are flagged `instrumental` on the OI admin songs page. If a list
// has no instrumental tracks at all, the filter is skipped entirely for
// that list — enabling the setting can never leave a queue silent.
function isInstrumentalSongId(songId, songList) {
    const s = songList.find(x => x.id === songId) || allSongs.find(x => x.id === songId);
    return !!(s && s.instrumental);
}
// The toggle is IGNORED outright in credits-including modes — the End
// Credits pool is all-lyrics, so honoring it there would contradict the
// player's explicit mode choice. game.js grays the settings row out to
// match. The stored preference is untouched; it re-applies as soon as
// the selection goes back to the plain Game Playlist.
function instrumentalIgnoredByMode() {
    return currentMusicSelection === 'credits'
        || currentMusicSelection === 'game_plus_credits';
}
function instrumentalFilterActive(songList) {
    return instrumentalOnly && !instrumentalIgnoredByMode()
        && songList.some(s => s.instrumental);
}

// Get next song from the album playlist (first-time player ordered listen)
// Returns null when album is exhausted, so caller falls through to normal shuffle
function getNextAlbumSong() {
    // Instrumental Only bypasses the album sequence outright — filtering a
    // curated listen-through would gut its authored order. The playlist is
    // NOT consumed while bypassed, so it resumes where it left off if the
    // player turns the setting back off. Mode-aware: in game_plus_credits
    // the toggle is ignored (see instrumentalIgnoredByMode), so the album
    // plays normally there.
    if (instrumentalOnly && !instrumentalIgnoredByMode()) return null;
    while (albumPlaylist.length > 0) {
        const songId = albumPlaylist.shift();
        // Skip purged songs
        if (isSongPurged(songId)) {
            Logger.debug('🎵 Album: skipping purged song:', songId);
            continue;
        }
        // Verify song still exists
        if (!allSongs.some(s => s.id === songId)) {
            Logger.debug('🎵 Album: skipping unknown song:', songId);
            continue;
        }
        saveQueuesToStorage();
        return songId;
    }
    // Album exhausted
    return null;
}

// Get next song from a shuffle queue (refills when empty, prevents immediate repeats and family clustering)
// Also filters out purged songs
function getNextFromQueue(queue, songList, queueName, lastPlayedRef) {
    // Instrumental Only: cull non-instrumental songs from the live queue in
    // place (mirrors the purge culling below). Runs for every queue name,
    // covering queues persisted before the setting flipped on. Skipped when
    // the source list has no instrumental tracks — never silence a queue.
    if (instrumentalFilterActive(songList)) {
        for (let i = queue.length - 1; i >= 0; i--) {
            if (!isInstrumentalSongId(queue[i], songList)) {
                queue.splice(i, 1);
            }
        }
    }

    // Credits play in the fixed order they appear in creditsSongs — no shuffle, no family swap.
    // (No instrumental filtering here: the 'credits' queue only runs in
    // credits mode, where instrumentalFilterActive is false by definition.)
    if (queueName === 'credits') {
        if (queue.length === 0) {
            queue.push(...songList.map(s => s.id).reverse());
        }
        const song = queue.pop();
        lastPlayedCreditsSong = song;
        return song;
    }

    // First, filter out any purged songs from the queue (for queues containing gameplay songs)
    if (queueName === 'gameplay' || queueName === 'combined') {
        const beforeLength = queue.length;
        for (let i = queue.length - 1; i >= 0; i--) {
            if (isSongPurged(queue[i])) {
                queue.splice(i, 1);
            }
        }
        if (queue.length < beforeLength) {
            Logger.debug(`🎵 Filtered ${beforeLength - queue.length} purged songs from queue`);
            saveQueuesToStorage();
        }
    }
    
    if (queue.length === 0) {
        // Refill and reshuffle, excluding purged songs (gameplay only)
        // const yesAndSet = new Set(YES_AND_FAMILY);
        let newQueue = shuffleArray(
            songList.map(s => s.id)
        );

        // Filter out purged songs when refilling (queues containing gameplay songs)
        if (queueName === 'gameplay' || queueName === 'combined') {
            newQueue = newQueue.filter(id => !isSongPurged(id));
            if (newQueue.length === 0) {
                // All songs are purged! Clear purges and try again
                Logger.warn('🎵 All songs purged! Clearing purge list.');
                clearAllPurgedSongs();
                newQueue = shuffleArray(songList.map(s => s.id).filter(id => !yesAndSet.has(id)));
            }
        }

        // Instrumental Only: refill from the instrumental subset (same
        // skip-when-none-flagged fallback as the in-place culling above).
        if (instrumentalFilterActive(songList)) {
            const filtered = newQueue.filter(id => isInstrumentalSongId(id, songList));
            if (filtered.length > 0) newQueue = filtered;
        }
        
        // If the last played song is at the end of the new queue (will be popped first),
        // move it somewhere else to prevent immediate repeat
        const lastPlayed = queueName === 'credits' ? lastPlayedCreditsSong : lastPlayedGameplaySong;
        if (lastPlayed && newQueue.length > 1 && newQueue[newQueue.length - 1] === lastPlayed) {
            // Swap it with a random position that's not the last
            const swapIndex = Math.floor(Math.random() * (newQueue.length - 1));
            [newQueue[swapIndex], newQueue[newQueue.length - 1]] = [newQueue[newQueue.length - 1], newQueue[swapIndex]];
            Logger.debug(`🎵 Moved ${lastPlayed} away from top of queue to prevent repeat`);
        }
        
        queue.push(...newQueue);
        Logger.debug(`🎵 Refilled ${queueName} queue:`, [...queue]);
    }
    
    // Find a song that doesn't have a recently played family
    let selectedIndex = queue.length - 1; // Default to top of queue (will be popped)
    const candidateSongId = queue[selectedIndex];
    const candidateName = getSongNameById(candidateSongId, songList);
    const candidateFamily = getSongFamily(candidateName);
    
    // Check if this song's family was recently played
    if (recentlyPlayedFamilies.includes(candidateFamily)) {
        Logger.debug(`🎵 "${candidateName}" family "${candidateFamily}" was recently played, looking for alternative...`);
        
        // Search through queue for a song with a different family
        let foundAlternative = false;
        for (let i = queue.length - 2; i >= 0; i--) {
            const altSongId = queue[i];
            const altName = getSongNameById(altSongId, songList);
            const altFamily = getSongFamily(altName);
            
            if (!recentlyPlayedFamilies.includes(altFamily)) {
                // Found an alternative! Swap it to the top
                [queue[i], queue[selectedIndex]] = [queue[selectedIndex], queue[i]];
                Logger.debug(`🎵 Swapped to "${altName}" (family: "${altFamily}") to maintain separation`);
                foundAlternative = true;
                break;
            }
        }
        
        if (!foundAlternative) {
            Logger.debug(`🎵 No alternative found, playing "${candidateName}" anyway`);
        }
    }
    
    const song = queue.pop();
    const songName = getSongNameById(song, songList);
    const songFamily = getSongFamily(songName);
    
    // Track the family of what we just played
    recentlyPlayedFamilies.push(songFamily);
    // Keep only the last MIN_FAMILY_SEPARATION families
    if (recentlyPlayedFamilies.length > MIN_FAMILY_SEPARATION) {
        recentlyPlayedFamilies.shift();
    }
    Logger.debug(`🎵 Recently played families:`, [...recentlyPlayedFamilies]);
    
    // Track what we just played
    if (queueName === 'credits') {
        lastPlayedCreditsSong = song;
    } else {
        lastPlayedGameplaySong = song;
        // Save queue state to localStorage
        saveQueuesToStorage();
    }
    
    return song;
}

// Call init on load (function defined below in startMusic section)
initGameplayMusic();
initShuffleQueues();

// Kick off a background refresh of the song library from the OI API.
// On success we overwrite the cache and patch the in-flight shuffle queues
// so newly-added songs are reachable in the current session.
(function scheduleSongLibraryRefresh() {
    setTimeout(async () => {
        const data = await fetchSongsFromAPI();
        if (!data) {
            Logger.debug('🎵 Background song refresh: no data (network/cold start) — keeping current library');
            return;
        }
        const prevGameplayCount = gameplaySongs.length;
        const prevCreditsCount = creditsSongs.length;
        const prevAlbumFingerprint = albumOrderFingerprint(ALBUM_PLAYLIST_ORDER);
        const prevGameplayIds = new Set(gameplaySongs.map(s => s.id));
        loadSongsFromData(data);
        cacheSongs(data);
        songLibraryAuthoritative = true;
        rebuildAllSongs();
        const nextAlbumFingerprint = albumOrderFingerprint(ALBUM_PLAYLIST_ORDER);
        const albumOrderChanged = prevAlbumFingerprint !== nextAlbumFingerprint;
        patchShuffleQueuesAfterLibraryRefresh(
            albumOrderChanged ? prevAlbumFingerprint : null, prevGameplayIds);
        Logger.info('🎵 Background song refresh complete (gameplay '
            + prevGameplayCount + '→' + gameplaySongs.length
            + ', credits ' + prevCreditsCount + '→' + creditsSongs.length
            + (albumOrderChanged ? ', album order CHANGED' : '') + ')');
    }, 0);
})();

// After a fresh library lands, reconcile the running shuffle queues so the
// currently playing track keeps playing but any *new* songs become reachable
// and any *removed* songs stop being selected.
// If prevAlbumFingerprint is non-null, the admin edited the album_intro
// list server-side — reconcile the in-flight album playlist against that
// old order (see reconcileAlbumPlaylist) instead of patching in place.
// prevGameplayIds is the gameplay library as it stood before the refresh,
// used to tell genuinely-new songs from ones already played.
function patchShuffleQueuesAfterLibraryRefresh(prevAlbumFingerprint, prevGameplayIds) {
    const validGameplay = new Set(gameplaySongs.map(s => s.id));
    const validCredits  = new Set(creditsSongs.map(s => s.id));
    const validAll      = new Set(allSongs.map(s => s.id));

    // Drop stale IDs from each queue
    gameplayShuffleQueue = gameplayShuffleQueue.filter(id => validGameplay.has(id));
    creditsShuffleQueue  = creditsShuffleQueue.filter(id => validCredits.has(id));
    combinedShuffleQueue = combinedShuffleQueue.filter(id =>
        validGameplay.has(id) || validCredits.has(id));
    albumPlaylist        = albumPlaylist.filter(id => validAll.has(id));

    // Append any newly-added gameplay songs into the gameplay queue at random
    // positions so they get picked up in this session.
    const inQueue = new Set(gameplayShuffleQueue);
    for (const song of gameplaySongs) {
        if (!inQueue.has(song.id)) {
            const insertAt = Math.floor(Math.random() * (gameplayShuffleQueue.length + 1));
            gameplayShuffleQueue.splice(insertAt, 0, song.id);
        }
    }

    // Credits plays in fixed order (queue is popped from end → kept reversed).
    // Add any new credits songs to the FRONT of the queue (end of fixed order).
    const inCreditsQueue = new Set(creditsShuffleQueue);
    const newCredits = creditsSongs.map(s => s.id).filter(id => !inCreditsQueue.has(id));
    if (newCredits.length) {
        creditsShuffleQueue = [...newCredits.reverse(), ...creditsShuffleQueue];
    }

    const albumWasInProgress = albumPlaylist.length > 0;
    if (prevAlbumFingerprint !== null) {
        // Admin edited the album_intro list — reconcile the in-flight
        // playlist with the new order instead of rebuilding it, so this
        // player's progress survives the edit.
        albumPlaylist = reconcileAlbumPlaylist(albumPlaylist, prevAlbumFingerprint);
        Logger.info('🎵 Reconciled album playlist with updated order ('
            + albumPlaylist.length + ' songs remaining)');
    }
    if (albumWasInProgress && albumPlaylist.length) {
        // Append genuinely-new gameplay songs to the tail so a player booted
        // from BOOTSTRAP still picks them up. "Not in albumPlaylist" alone
        // would sweep in every song the player has ALREADY heard (they were
        // shifted off as they played), scheduling re-listens — hence the
        // check against the pre-refresh library. Skipped when the album was
        // already finished, so newly-curated songs don't resurrect the whole
        // shuffled tail behind them.
        const inAlbum = new Set(albumPlaylist);
        const knownBefore = prevGameplayIds || new Set();
        const newAlbumSongs = shuffleArray(
            gameplaySongs.map(s => s.id).filter(id => !inAlbum.has(id) && !knownBefore.has(id))
        );
        if (newAlbumSongs.length) {
            albumPlaylist = [...albumPlaylist, ...newAlbumSongs];
        }
    }

    saveQueuesToStorage();
}

// Get list of songs for UI (gameplay songs only, not credits variations)
function getSongList() {
    return gameplaySongs.map(s => ({ id: s.id, name: s.name }));
}

// Get all song lists for populating dropdowns
function getAllSongLists() {
    return {
        gameplay: gameplaySongs.map(s => ({ id: s.id, name: s.name })),
        credits: creditsSongs.map(s => ({ id: s.id, name: s.name })),
        menu: menuOnlySongs.map(s => ({ id: s.id, name: s.name }))
    };
}

// Mark that a game has been played (call from game.js on game over)
function setHasPlayedGame(value) {
    hasPlayedGame = value;
}

function setGameInProgress(value) {
    gameInProgress = value;
    // Reset the menu song tracking when a game starts
    if (value) {
        fullSongPlayedOnMenu = false;
    }
}

// Helper function to create wobble bass synth
function createWobbleBass() {
    // Create wobble bass synth
    const bass = audioContext.createOscillator();
    const bassGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    const lfo = audioContext.createOscillator();
    const lfoGain = audioContext.createGain();
    
    // Bass oscillator (sawtooth for dubstep sound)
    bass.type = 'sawtooth';
    bass.frequency.value = 55; // Low bass note
    
    // LFO for wobble effect
    lfo.type = 'sine';
    lfo.frequency.value = 4; // Wobble rate (4Hz)
    
    // Connect LFO to filter cutoff for wobble
    lfoGain.gain.value = 1000;
    lfo.connect(lfoGain);
    lfoGain.connect(filter.frequency);
    
    // Filter settings
    filter.type = 'lowpass';
    filter.frequency.value = 800;
    filter.Q.value = 10;
    
    // Gain control
    bassGain.gain.value = 0.15;
    
    // Connect audio graph
    bass.connect(filter);
    filter.connect(bassGain);
    bassGain.connect(audioContext.destination);
    
    bass.start();
    lfo.start();
    
    return { bass, bassGain, filter, lfo };
}

// Drum sounds
function playKick() {
    const kick = audioContext.createOscillator();
    const kickGain = audioContext.createGain();
    
    kick.frequency.value = 150;
    kickGain.gain.value = 0.5;
    
    kick.connect(kickGain);
    kickGain.connect(audioContext.destination);
    
    kick.frequency.exponentialRampToValueAtTime(40, audioContext.currentTime + 0.1);
    kickGain.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.3);
    
    kick.start(audioContext.currentTime);
    kick.stop(audioContext.currentTime + 0.3);
}

function playSnare() {
    const snare = audioContext.createOscillator();
    const snareGain = audioContext.createGain();
    const noise = audioContext.createBufferSource();
    const noiseGain = audioContext.createGain();
    
    // Create noise buffer
    const bufferSize = audioContext.sampleRate * 0.1;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
        data[i] = Math.random() * 2 - 1;
    }
    noise.buffer = buffer;
    
    snare.frequency.value = 200;
    snareGain.gain.value = 0.2;
    noiseGain.gain.value = 0.3;
    
    snare.connect(snareGain);
    snareGain.connect(audioContext.destination);
    noise.connect(noiseGain);
    noiseGain.connect(audioContext.destination);
    
    snareGain.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.1);
    noiseGain.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.1);
    
    snare.start(audioContext.currentTime);
    snare.stop(audioContext.currentTime + 0.1);
    noise.start(audioContext.currentTime);
    noise.stop(audioContext.currentTime + 0.1);
}

function playMelodyNote(freq, duration) {
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.value = 0.1;
    
    osc.connect(gain);
    gain.connect(audioContext.destination);
    
    gain.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + duration);
    
    osc.start(audioContext.currentTime);
    osc.stop(audioContext.currentTime + duration);
}

// Track current music selection for playlist mode song-end handling
let currentMusicSelection = 'game_playlist';
let currentMusicSelectElement = null;

// Check if current selection is a playlist mode (advances to next song on end)
function isPlaylistMode(sel) {
    sel = sel || currentMusicSelection;
    return sel === 'game_playlist' || sel === 'credits' || sel === 'game_plus_credits';
}

// Pre-bless an Audio element during a user gesture so that later play() calls
// (outside gesture context, e.g. after async/await) work on iPad Safari.
// Call this synchronously inside a click/touchend handler before any await.
function blessAudio() {
    if (!_isIOSAudio) return; // Only needed on iOS
    if (blessedGameplayAudio && blessedMenuAudio) return; // Already blessed

    const a = new Audio();
    // Silent play() from gesture context "unlocks" this element for future use
    a.volume = 0;
    a.play().then(() => {
        a.pause();
        a.volume = 1;
        _dbg('blessAudio: gameplay element blessed');
    }).catch(() => {});
    if (!blessedGameplayAudio) blessedGameplayAudio = a;

    if (!blessedMenuAudio) {
        const b = new Audio();
        b.volume = 0;
        b.play().then(() => {
            b.pause();
            b.volume = 1;
            _dbg('blessAudio: menu element blessed');
        }).catch(() => {});
        blessedMenuAudio = b;
    }
}

// Main music controller - now uses MP3 tracks based on dropdown selection
function startMusic(gameMode, musicSelect) {
    _dbg('startMusic called, musicPlaying=' + musicPlaying + ', interacted=' + userHasInteracted);
    if (musicPlaying) { _dbg('startMusic: already playing, returning'); return; }
    if (!userHasInteracted) { _dbg('startMusic: no user interaction yet, blocking'); return; }
    
    // Set flag immediately to prevent race conditions with double-calls
    musicPlaying = true;
    
    // Store reference to select element for song-end handling
    currentMusicSelectElement = musicSelect;
    
    // Get the selected value from dropdown
    const selection = musicSelect.value || 'game_playlist';
    currentMusicSelection = selection;
    
    // If "none" selected, don't play music
    if (selection === 'none') {
        musicPlaying = false;
        return;
    }
    
    let trackId;
    let song;
    
    // Check for UFO-delivered song override (works in both normal and replay mode)
    if (nextSongOverride) {
        trackId = nextSongOverride.id;
        song = nextSongOverride;
        nextSongOverride = null; // Clear after use
        Logger.debug('🛸 Playing UFO-delivered song:', song.name);
    } else if (replayModeActive && isPlaylistMode(selection)) {
        // Replay mode: use tracks from recording in order
        trackId = getNextReplayTrack();
        if (trackId) {
            song = allSongs.find(s => s.id === trackId);
            if (!song) {
                Logger.warn('🎵 Replay track not found:', trackId, '- falling back to playlist');
                trackId = getNextFromQueue(gameplayShuffleQueue, gameplaySongs, 'gameplay');
                song = allSongs.find(s => s.id === trackId);
            }
        } else {
            // Replay tracks exhausted, fall back to playlist
            Logger.debug('🎵 Replay tracks exhausted, continuing with playlist');
            trackId = getNextFromQueue(gameplayShuffleQueue, gameplaySongs, 'gameplay');
            song = allSongs.find(s => s.id === trackId);
        }
    } else if (isPlaylistMode(selection)) {
        // Mandatory "Yes, And..." intro song for the first 3 visits (plays before album playlist)
        // Only for modes that include the game playlist
        if (yesAndIntroSong && (selection === 'game_playlist' || selection === 'game_plus_credits')) {
            trackId = yesAndIntroSong;
            song = allSongs.find(s => s.id === trackId);
            // Consume the intro song and increment visit count so it won't repeat this session
            const currentVisit = parseInt(localStorage.getItem(VISIT_COUNT_KEY) || '0', 10);
            localStorage.setItem(VISIT_COUNT_KEY, String(currentVisit + 1));
            Logger.debug('🎵 Playing mandatory intro song: "' + trackId + '" (visit #' + (currentVisit + 1) + ')');
            yesAndIntroSong = null; // Only play once per session
        }
        // Album playlist for first-time players (only for modes with game playlist)
        if (!trackId && (selection === 'game_playlist' || selection === 'game_plus_credits')) {
            trackId = getNextAlbumSong();
        }
        if (trackId && !song) {
            song = allSongs.find(s => s.id === trackId);
            Logger.debug('🎵 Playing from album:', trackId, '| Album remaining:', albumPlaylist.length);
        } else if (!trackId) {
            // Pick from the appropriate queue based on selection
            if (selection === 'game_playlist') {
                trackId = getNextFromQueue(gameplayShuffleQueue, gameplaySongs, 'gameplay');
            } else if (selection === 'credits') {
                trackId = getNextFromQueue(creditsShuffleQueue, creditsSongs, 'credits');
            } else if (selection === 'game_plus_credits') {
                const combinedSongs = [...gameplaySongs, ...creditsSongs];
                trackId = getNextFromQueue(combinedShuffleQueue, combinedSongs, 'combined');
            }
            song = allSongs.find(s => s.id === trackId);
            Logger.debug('🎵 Playing from', selection + ':', trackId, '| Queue remaining:',
                selection === 'game_playlist' ? gameplayShuffleQueue.length :
                selection === 'credits' ? creditsShuffleQueue.length : combinedShuffleQueue.length);
        }
    }
    
    // Create audio element on-demand
    // On iOS, reuse the blessed element so play() works outside gesture context
    let audio = gameplayMusicElements[trackId];
    let isNewElement = false;
    if (!audio && song) {
        if (_isIOSAudio && blessedGameplayAudio) {
            audio = blessedGameplayAudio;
            _dbg('startMusic: reusing blessed gameplay Audio');
        } else {
            audio = new Audio();
        }
        audio.volume = (musicMuted || externalMuted) ? 0 : musicVolume;
        isNewElement = true;
    }
    
    if (audio && song) {
        // Add previous song to history before switching
        if (currentPlayingTrack && currentPlayingTrack !== trackId) {
            songHistory.push(currentPlayingTrack);
            if (songHistory.length > MAX_SONG_HISTORY) {
                songHistory.shift();
            }
        }
        
        currentPlayingTrack = trackId;
        
        // In playlist modes, don't loop - play next song when this one ends
        audio.loop = !isPlaylistMode(selection);
        
        // Set up ended listener for new elements
        if (!gameplayMusicElements[trackId]) {
            audio.addEventListener('ended', onSongEnded);
        }
        
        // Store reference for control functions
        if (!gameplayMusicElements[trackId]) {
            gameplayMusicElements[trackId] = audio;
        }
        
        _dbg('startMusic: src=' + song.file.substring(song.file.lastIndexOf('/') + 1) + ', ctx=' + audioContext.state);
        audio.src = song.file;
        audio.currentTime = 0;
        const p = audio.play();
        if (p && p.then) {
            p.then(() => _dbg('startMusic: play() OK')).catch(e => {
                _dbg('startMusic: play() REJECTED: ' + e.name + ': ' + e.message);
            });
        }
        
        // Notify listeners of song change
        notifySongChange();
    } else {
        // Failed to find audio/song, reset flag
        musicPlaying = false;
    }
}

// Handle song ending in shuffle mode - play next song
function onSongEnded(event) {
    const audio = event.target;
    
    // Only handle if we're still playing music and in a playlist mode
    if (!musicPlaying || !isPlaylistMode()) return;

    Logger.debug('🎵 Song ended in playlist mode, playing next track');
    
    // Check if we should insert an F Word song (main menu only, not during game or credits)
    if (!gameInProgress && !hasPlayedGame) {
        if (fullSongPlayedOnMenu) {
            // A full song has already played on the menu - 1/4 chance of F Word
            if (Math.random() < 0.25) {
                Logger.debug('🎲 F Word song chance triggered on main menu!');
                insertFWordSong();
            }
        } else {
            // Mark that a full song has now completed on the menu
            fullSongPlayedOnMenu = true;
            Logger.debug('🎵 First full song completed on main menu');
        }
    }
    
    // Add current song to history before switching
    if (currentPlayingTrack) {
        songHistory.push(currentPlayingTrack);
        if (songHistory.length > MAX_SONG_HISTORY) {
            songHistory.shift();
        }
    }
    
    // Clear forward history since we're progressing naturally
    forwardHistory = [];
    
    // Stop current track state
    musicPlaying = false;
    currentPlayingTrack = null;
    
    // Start next track
    if (currentMusicSelectElement) {
        startMusic(null, currentMusicSelectElement);
    }
}

// Initialize gameplay music - lazy mode.
// Audio elements are created on-demand in startMusic() when a track plays.
// Pre-creating 138 Audio elements overwhelms iPad Safari.
function initGameplayMusic() {
    Logger.info('🎵 Gameplay music initialized (lazy-load, ' + allSongs.length + ' tracks available)');
}

// DRIZZLE MODE - Slowest, chill 80s synth with light bass (100 BPM)
function startDrizzleMusic() {
    const wobble = createWobbleBass();
    bassOscillator = wobble;
    wobble.lfo.frequency.value = 2; // Slow wobble
    wobble.filter.frequency.value = 400; // Mellow filter
    
    // Multiple melody variations
    const melodyA = [
        { note: 330, duration: 0.3 }, { note: 294, duration: 0.3 },
        { note: 262, duration: 0.3 }, { note: 294, duration: 0.3 },
        { note: 330, duration: 0.4 }, { note: 392, duration: 0.4 }
    ];
    const melodyB = [
        { note: 392, duration: 0.3 }, { note: 349, duration: 0.3 },
        { note: 330, duration: 0.4 }, { note: 294, duration: 0.3 },
        { note: 262, duration: 0.5 }
    ];
    const melodyC = [
        { note: 294, duration: 0.4 }, { note: 330, duration: 0.3 },
        { note: 392, duration: 0.3 }, { note: 440, duration: 0.4 },
        { note: 392, duration: 0.3 }, { note: 330, duration: 0.4 }
    ];
    const melodyD = [
        { note: 262, duration: 0.5 }, { note: 330, duration: 0.3 },
        { note: 294, duration: 0.3 }, { note: 349, duration: 0.4 },
        { note: 330, duration: 0.5 }
    ];
    
    const melodies = [melodyA, melodyB, melodyC, melodyD];
    let currentMelody = melodyA;
    let melodyIndex = 0;
    let beat = 0;
    let section = 0;
    let measureInSection = 0;
    const beatInterval = 60000 / 100; // 100 BPM
    
    // Bass patterns
    const bassPatterns = [
        [55, 65, 73, 65],     // A-C-D-C
        [55, 55, 73, 82],     // A-A-D-E
        [65, 73, 82, 73],     // C-D-E-D
        [73, 65, 55, 65]      // D-C-A-C
    ];
    let currentBassPattern = bassPatterns[0];
    
    kickScheduler = setInterval(() => {
        // Section changes every 64 beats (16 bars)
        if (beat % 64 === 0 && beat > 0) {
            section++;
            currentMelody = melodies[section % melodies.length];
            currentBassPattern = bassPatterns[section % bassPatterns.length];
            // Subtle filter movement
            wobble.filter.frequency.value = 350 + (section % 3) * 75;
            wobble.lfo.frequency.value = 2 + (section % 2) * 0.5;
        }
        
        measureInSection = Math.floor((beat % 64) / 4);
        
        // Kick pattern with occasional variation
        if (beat % 4 === 0) {
            playKick();
        }
        // Add extra kick every 4th measure
        if (measureInSection % 4 === 3 && beat % 4 === 2) {
            playKick();
        }
        
        // Snare on 2 and 4, with fills
        if (beat % 4 === 2) {
            playSnare();
        }
        // Fill before section change
        if (beat % 64 >= 60 && beat % 2 === 0) {
            setTimeout(() => playSnare(), 150);
        }
        
        // Melody every 2 beats, skip occasionally for breathing room
        if (beat % 2 === 0 && !(measureInSection === 7 && beat % 8 >= 4)) {
            const note = currentMelody[melodyIndex % currentMelody.length];
            playMelodyNote(note.note, note.duration);
            melodyIndex++;
        }
        
        // Bass line with pattern variation
        if (beat % 8 === 0) {
            wobble.bass.frequency.value = currentBassPattern[(beat / 8) % currentBassPattern.length];
        }
        
        beat++;
    }, beatInterval);
}

// DOWNPOUR MODE - Medium tempo, balanced synth/dubstep (120 BPM)
function startDownpourMusic() {
    const wobble = createWobbleBass();
    bassOscillator = wobble;
    wobble.lfo.frequency.value = 4; // Moderate wobble
    
    // Multiple melody patterns
    const melodyA = [
        { note: 330, duration: 0.25 }, { note: 294, duration: 0.2 },
        { note: 262, duration: 0.25 }, { note: 294, duration: 0.2 },
        { note: 330, duration: 0.3 }, { note: 392, duration: 0.3 },
        { note: 440, duration: 0.35 }
    ];
    const melodyB = [
        { note: 440, duration: 0.25 }, { note: 392, duration: 0.2 },
        { note: 349, duration: 0.25 }, { note: 330, duration: 0.3 },
        { note: 392, duration: 0.35 }
    ];
    const melodyC = [
        { note: 262, duration: 0.3 }, { note: 330, duration: 0.2 },
        { note: 392, duration: 0.25 }, { note: 440, duration: 0.25 },
        { note: 494, duration: 0.3 }, { note: 440, duration: 0.25 }
    ];
    const melodyD = [
        { note: 349, duration: 0.2 }, { note: 392, duration: 0.25 },
        { note: 330, duration: 0.2 }, { note: 294, duration: 0.3 },
        { note: 330, duration: 0.35 }, { note: 262, duration: 0.4 }
    ];
    
    const melodies = [melodyA, melodyB, melodyC, melodyD];
    let currentMelody = melodyA;
    let melodyIndex = 0;
    let beat = 0;
    let section = 0;
    let measureInSection = 0;
    const beatInterval = 60000 / 120; // 120 BPM
    
    // Bass patterns
    const bassPatterns = [
        [55, 73, 65, 55],
        [73, 82, 65, 55],
        [55, 55, 82, 73],
        [65, 73, 55, 82]
    ];
    let currentBassPattern = bassPatterns[0];
    
    // Wobble presets
    const wobblePresets = [
        { lfo: 4, filter: 700 },
        { lfo: 5, filter: 900 },
        { lfo: 6, filter: 800 },
        { lfo: 4, filter: 1000 }
    ];
    
    kickScheduler = setInterval(() => {
        // Section changes every 32 beats
        if (beat % 32 === 0) {
            section++;
            currentMelody = melodies[section % melodies.length];
            currentBassPattern = bassPatterns[section % bassPatterns.length];
            const preset = wobblePresets[section % wobblePresets.length];
            wobble.lfo.frequency.value = preset.lfo;
            wobble.filter.frequency.value = preset.filter;
        }
        
        measureInSection = Math.floor((beat % 32) / 4);
        
        // Varied kick patterns
        const kickVariation = section % 3;
        if (kickVariation === 0) {
            // Standard dubstep
            if (beat % 4 === 0 || beat % 4 === 2) playKick();
        } else if (kickVariation === 1) {
            // Syncopated
            if (beat % 4 === 0 || beat % 8 === 3) playKick();
        } else {
            // Four on floor with ghost
            if (beat % 4 === 0) playKick();
            if (beat % 8 === 6) setTimeout(() => playKick(), 100);
        }
        
        // Snare with variations
        if (beat % 4 === 1 || beat % 4 === 3) {
            playSnare();
        }
        // Build-up fills
        if (measureInSection === 7) {
            if (beat % 2 === 0) setTimeout(() => playSnare(), 125);
        }
        
        // Melody with occasional rests
        if (beat % 2 === 0 && measureInSection !== 4) {
            const note = currentMelody[melodyIndex % currentMelody.length];
            playMelodyNote(note.note, note.duration);
            melodyIndex++;
        }
        
        // Dynamic bass
        if (beat % 8 === 0) {
            wobble.bass.frequency.value = currentBassPattern[(beat / 8) % currentBassPattern.length];
        }
        
        beat++;
    }, beatInterval);
}

// HAILSTORM MODE - Fast, aggressive wobbles (140 BPM)
function startHailstormMusic() {
    const wobble = createWobbleBass();
    bassOscillator = wobble;
    wobble.lfo.frequency.value = 6; // Faster wobble
    
    const melodyA = [
        { note: 440, duration: 0.2 }, { note: 392, duration: 0.15 },
        { note: 349, duration: 0.2 }, { note: 330, duration: 0.15 },
        { note: 392, duration: 0.25 }, { note: 440, duration: 0.25 }
    ];
    const melodyB = [
        { note: 523, duration: 0.15 }, { note: 494, duration: 0.15 },
        { note: 440, duration: 0.2 }, { note: 392, duration: 0.2 },
        { note: 440, duration: 0.25 }
    ];
    const melodyC = [
        { note: 392, duration: 0.18 }, { note: 440, duration: 0.15 },
        { note: 494, duration: 0.18 }, { note: 523, duration: 0.2 },
        { note: 494, duration: 0.15 }, { note: 440, duration: 0.2 }
    ];
    const melodyD = [
        { note: 349, duration: 0.2 }, { note: 392, duration: 0.15 },
        { note: 330, duration: 0.18 }, { note: 294, duration: 0.2 },
        { note: 330, duration: 0.25 }, { note: 392, duration: 0.2 }
    ];
    const melodyBreak = [
        { note: 523, duration: 0.3 }, { note: 0, duration: 0.2 },
        { note: 440, duration: 0.3 }, { note: 0, duration: 0.2 }
    ];
    
    const melodies = [melodyA, melodyB, melodyC, melodyD];
    let currentMelody = melodyA;
    let melodyIndex = 0;
    let beat = 0;
    let section = 0;
    let measureInSection = 0;
    let isBreakdown = false;
    const beatInterval = 60000 / 140; // 140 BPM
    
    // More bass patterns
    const bassPatterns = [
        [55, 82, 73, 65],
        [73, 55, 82, 65],
        [55, 65, 55, 82],
        [82, 73, 65, 55]
    ];
    let currentBassPattern = bassPatterns[0];
    
    kickScheduler = setInterval(() => {
        // Section changes every 32 beats
        if (beat % 32 === 0) {
            section++;
            // Every 4th section is a breakdown
            isBreakdown = section % 4 === 3;
            
            if (isBreakdown) {
                currentMelody = melodyBreak;
                wobble.lfo.frequency.value = 3;
                wobble.filter.frequency.value = 500;
            } else {
                currentMelody = melodies[section % melodies.length];
                currentBassPattern = bassPatterns[section % bassPatterns.length];
                wobble.lfo.frequency.value = [6, 7, 8, 9][section % 4];
                wobble.filter.frequency.value = [800, 1000, 1200, 900][section % 4];
            }
        }
        
        measureInSection = Math.floor((beat % 32) / 4);
        
        // Kick pattern varies
        if (!isBreakdown) {
            if (beat % 4 === 0 || beat % 4 === 2) {
                playKick();
            }
            // Double kicks with variation
            if (beat % 16 === 7 || beat % 16 === 15) {
                setTimeout(() => playKick(), 100);
            }
            // Extra syncopation every other section
            if (section % 2 === 1 && beat % 8 === 5) {
                playKick();
            }
        } else {
            // Sparse kicks during breakdown
            if (beat % 8 === 0) playKick();
        }
        
        // Snare with fills
        if (!isBreakdown) {
            if (beat % 4 === 1 || beat % 4 === 3) {
                playSnare();
            }
            // Build-up fill
            if (measureInSection >= 6 && beat % 2 === 0) {
                setTimeout(() => playSnare(), 70);
            }
        } else {
            // Breakdown snare
            if (beat % 8 === 4) playSnare();
        }
        
        // Melody with dynamics
        if (beat % 1 === 0 && !isBreakdown) {
            const note = currentMelody[melodyIndex % currentMelody.length];
            if (note.note > 0) {
                playMelodyNote(note.note, note.duration);
            }
            melodyIndex++;
        } else if (isBreakdown && beat % 4 === 0) {
            const note = currentMelody[melodyIndex % currentMelody.length];
            if (note.note > 0) {
                playMelodyNote(note.note, note.duration * 1.5);
            }
            melodyIndex++;
        }
        
        // Bass movement
        if (beat % 4 === 0) {
            wobble.bass.frequency.value = currentBassPattern[(beat / 4) % currentBassPattern.length];
        }
        
        beat++;
    }, beatInterval);
}

// BLIZZARD MODE - Very fast, intense (160 BPM)
function startBlizzardMusic() {
    const wobble = createWobbleBass();
    bassOscillator = wobble;
    wobble.lfo.frequency.value = 8; // Very fast wobble
    
    const melodyA = [
        { note: 523, duration: 0.15 }, { note: 494, duration: 0.12 },
        { note: 440, duration: 0.15 }, { note: 392, duration: 0.12 },
        { note: 349, duration: 0.15 }, { note: 440, duration: 0.2 }
    ];
    const melodyB = [
        { note: 587, duration: 0.12 }, { note: 523, duration: 0.12 },
        { note: 494, duration: 0.15 }, { note: 440, duration: 0.15 },
        { note: 523, duration: 0.2 }
    ];
    const melodyC = [
        { note: 659, duration: 0.1 }, { note: 587, duration: 0.1 },
        { note: 523, duration: 0.12 }, { note: 494, duration: 0.12 },
        { note: 440, duration: 0.15 }, { note: 523, duration: 0.2 }
    ];
    const melodyD = [
        { note: 440, duration: 0.15 }, { note: 523, duration: 0.12 },
        { note: 587, duration: 0.15 }, { note: 523, duration: 0.12 },
        { note: 494, duration: 0.18 }
    ];
    const melodyE = [
        { note: 392, duration: 0.12 }, { note: 440, duration: 0.12 },
        { note: 494, duration: 0.15 }, { note: 523, duration: 0.15 },
        { note: 587, duration: 0.2 }, { note: 523, duration: 0.15 }
    ];
    const buildUp = [
        { note: 523, duration: 0.1 }, { note: 523, duration: 0.1 },
        { note: 587, duration: 0.1 }, { note: 587, duration: 0.1 },
        { note: 659, duration: 0.1 }, { note: 659, duration: 0.1 }
    ];
    
    const melodies = [melodyA, melodyB, melodyC, melodyD, melodyE];
    let currentMelody = melodyA;
    let melodyIndex = 0;
    let beat = 0;
    let section = 0;
    let measureInSection = 0;
    let isBuildUp = false;
    const beatInterval = 60000 / 160; // 160 BPM
    
    const bassPatterns = [
        [55, 82, 73, 65, 49, 73],
        [49, 55, 73, 82, 65, 55],
        [73, 65, 55, 82, 73, 49],
        [55, 73, 49, 82, 65, 73]
    ];
    let currentBassPattern = bassPatterns[0];
    
    kickScheduler = setInterval(() => {
        // Section changes every 32 beats
        if (beat % 32 === 0) {
            section++;
            // Build-up every 5th section
            isBuildUp = section % 5 === 4;
            
            if (isBuildUp) {
                currentMelody = buildUp;
                wobble.lfo.frequency.value = 12;
                wobble.filter.frequency.value = 1600;
            } else {
                currentMelody = melodies[section % melodies.length];
                currentBassPattern = bassPatterns[section % bassPatterns.length];
                wobble.lfo.frequency.value = [8, 10, 12, 9, 11][section % 5];
                wobble.filter.frequency.value = [1000, 1200, 1400, 1100, 1300][section % 5];
            }
        }
        
        measureInSection = Math.floor((beat % 32) / 4);
        
        // Complex kick pattern
        if (!isBuildUp) {
            if (beat % 4 === 0 || beat % 4 === 2) {
                playKick();
            }
            if (beat % 8 === 3 || beat % 8 === 7) {
                setTimeout(() => playKick(), 80);
            }
            // Random extra hits for chaos
            if (section % 3 === 2 && beat % 16 === 5) {
                playKick();
            }
        } else {
            // Build-up kick roll
            if (measureInSection < 4) {
                if (beat % 4 === 0) playKick();
            } else if (measureInSection < 6) {
                if (beat % 2 === 0) playKick();
            } else {
                playKick(); // Every beat
            }
        }
        
        // Snare with fills
        if (!isBuildUp) {
            if (beat % 4 === 1 || beat % 4 === 3) {
                playSnare();
            }
            // Extra snare hits
            if (measureInSection >= 6 && beat % 2 === 1) {
                setTimeout(() => playSnare(), 60);
            }
        } else {
            // Build-up snare roll
            if (measureInSection >= 6) {
                playSnare();
            } else if (beat % 4 === 2) {
                playSnare();
            }
        }
        
        // Rapid melody
        if (beat % 1 === 0) {
            const note = currentMelody[melodyIndex % currentMelody.length];
            playMelodyNote(note.note, note.duration);
            melodyIndex++;
        }
        
        // Rapid bass changes
        if (beat % 4 === 0) {
            wobble.bass.frequency.value = currentBassPattern[(beat / 4) % currentBassPattern.length];
        }
        
        beat++;
    }, beatInterval);
}

// HURRICANE MODE - Maximum chaos (180 BPM)
function startHurricaneMusic() {
    const wobble = createWobbleBass();
    bassOscillator = wobble;
    wobble.lfo.frequency.value = 12; // Insane wobble
    
    const melodyA = [
        { note: 659, duration: 0.1 }, { note: 587, duration: 0.1 },
        { note: 523, duration: 0.12 }, { note: 494, duration: 0.1 },
        { note: 440, duration: 0.12 }, { note: 523, duration: 0.15 }
    ];
    const melodyB = [
        { note: 784, duration: 0.08 }, { note: 659, duration: 0.1 },
        { note: 587, duration: 0.1 }, { note: 523, duration: 0.12 },
        { note: 659, duration: 0.15 }
    ];
    const melodyC = [
        { note: 880, duration: 0.08 }, { note: 784, duration: 0.08 },
        { note: 659, duration: 0.1 }, { note: 587, duration: 0.1 },
        { note: 523, duration: 0.12 }, { note: 659, duration: 0.15 }
    ];
    const melodyD = [
        { note: 587, duration: 0.1 }, { note: 659, duration: 0.08 },
        { note: 784, duration: 0.1 }, { note: 659, duration: 0.08 },
        { note: 587, duration: 0.12 }, { note: 523, duration: 0.12 }
    ];
    const melodyE = [
        { note: 523, duration: 0.1 }, { note: 587, duration: 0.1 },
        { note: 659, duration: 0.08 }, { note: 784, duration: 0.08 },
        { note: 880, duration: 0.12 }, { note: 784, duration: 0.1 }
    ];
    const dropMelody = [
        { note: 220, duration: 0.2 }, { note: 0, duration: 0.1 },
        { note: 220, duration: 0.15 }, { note: 262, duration: 0.15 }
    ];
    const riseMelody = [
        { note: 440, duration: 0.08 }, { note: 494, duration: 0.08 },
        { note: 523, duration: 0.08 }, { note: 587, duration: 0.08 },
        { note: 659, duration: 0.08 }, { note: 784, duration: 0.08 },
        { note: 880, duration: 0.1 }
    ];
    
    const melodies = [melodyA, melodyB, melodyC, melodyD, melodyE];
    let currentMelody = melodyA;
    let melodyIndex = 0;
    let beat = 0;
    let section = 0;
    let measureInSection = 0;
    let isDrop = false;
    let isRise = false;
    const beatInterval = 60000 / 180; // 180 BPM - EXTREME
    
    const bassPatterns = [
        [55, 82, 73, 65, 49, 73, 82, 55],
        [49, 55, 65, 82, 73, 55, 82, 65],
        [73, 82, 55, 49, 65, 73, 82, 55],
        [55, 49, 73, 82, 65, 55, 82, 73]
    ];
    let currentBassPattern = bassPatterns[0];
    
    kickScheduler = setInterval(() => {
        // Section changes every 32 beats
        if (beat % 32 === 0) {
            section++;
            // Drops and rises for dynamics
            isDrop = section % 6 === 4;
            isRise = section % 6 === 5;
            
            if (isDrop) {
                currentMelody = dropMelody;
                wobble.lfo.frequency.value = 6;
                wobble.filter.frequency.value = 600;
            } else if (isRise) {
                currentMelody = riseMelody;
                wobble.lfo.frequency.value = 20;
                wobble.filter.frequency.value = 2000;
            } else {
                currentMelody = melodies[section % melodies.length];
                currentBassPattern = bassPatterns[section % bassPatterns.length];
                wobble.lfo.frequency.value = [12, 14, 16, 18, 15][section % 5];
                wobble.filter.frequency.value = [1200, 1400, 1600, 1800, 1500][section % 5];
            }
        }
        
        measureInSection = Math.floor((beat % 32) / 4);
        
        // Kick patterns vary by section type
        if (isDrop) {
            // Sparse, heavy kicks during drop
            if (beat % 8 === 0) playKick();
            if (beat % 8 === 4) setTimeout(() => playKick(), 80);
        } else if (isRise) {
            // Accelerating kicks during rise
            if (measureInSection < 2) {
                if (beat % 4 === 0) playKick();
            } else if (measureInSection < 4) {
                if (beat % 2 === 0) playKick();
            } else if (measureInSection < 6) {
                playKick();
            } else {
                playKick();
                setTimeout(() => playKick(), 40);
            }
        } else {
            // Maximum kick intensity
            if (beat % 4 === 0 || beat % 4 === 2) {
                playKick();
            }
            if (beat % 4 === 1 || beat % 4 === 3) {
                setTimeout(() => playKick(), 60);
            }
            // Extra chaos kicks
            if (section % 3 === 0 && beat % 8 === 5) {
                playKick();
            }
        }
        
        // Snare patterns
        if (isDrop) {
            if (beat % 8 === 4) playSnare();
        } else if (isRise) {
            if (measureInSection >= 4) {
                playSnare();
            } else if (beat % 4 === 2) {
                playSnare();
            }
        } else {
            if (beat % 4 === 1 || beat % 4 === 3) {
                playSnare();
            }
            if (section % 2 === 1 && beat % 8 === 5) {
                setTimeout(() => playSnare(), 50);
            }
            // Fill before section change
            if (measureInSection === 7 && beat % 2 === 1) {
                setTimeout(() => playSnare(), 30);
            }
        }
        
        // Melody
        const note = currentMelody[melodyIndex % currentMelody.length];
        if (note.note > 0) {
            playMelodyNote(note.note, note.duration);
        }
        melodyIndex++;
        
        // Chaotic bass
        if (beat % 2 === 0) {
            wobble.bass.frequency.value = currentBassPattern[(beat / 2) % currentBassPattern.length];
        }
        
        beat++;
    }, beatInterval);
}

function stopMusic() {
    _dbg('stopMusic called, musicPlaying=' + musicPlaying);
    if (!musicPlaying) return;
    musicPlaying = false;
    
    // Reset shuffle mode state
    currentMusicSelection = 'none';
    
    // Clear any queued F Word song override
    nextSongOverride = null;
    
    // Stop MP3 playback
    if (currentPlayingTrack && gameplayMusicElements[currentPlayingTrack]) {
        const audio = gameplayMusicElements[currentPlayingTrack];
        audio.pause();
        audio.currentTime = 0;
    }
    currentPlayingTrack = null;
    
    // Notify listeners that music stopped
    notifySongChange();
    
    // Legacy synth cleanup (keep for backwards compatibility)
    if (kickScheduler) {
        clearInterval(kickScheduler);
        kickScheduler = null;
    }
    
    if (bassOscillator) {
        try {
            bassOscillator.bass.stop();
            bassOscillator.lfo.stop();
        } catch(e) {}
        bassOscillator = null;
    }
}

// Atmospheric menu music - Stranger Things inspired synth theme
let currentMenuMusicSelect = null; // Store reference for credits song-end handling

function startMenuMusic(musicToggleOrSelect, forceCredits) {
    const playCredits = forceCredits || hasPlayedGame;
    _dbg('startMenuMusic called, menuMusicPlaying=' + menuMusicPlaying + ', hasPlayedGame=' + hasPlayedGame + ', forceCredits=' + !!forceCredits + ', playCredits=' + playCredits);
    if (menuMusicPlaying) { _dbg('startMenuMusic: already playing, returning'); return; }

    // Store reference for song-end handling
    currentMenuMusicSelect = musicToggleOrSelect;

    // Check if music is enabled - handle both checkbox (legacy) and select element
    let musicEnabled = true;
    if (musicToggleOrSelect) {
        if (musicToggleOrSelect.type === 'checkbox') {
            musicEnabled = musicToggleOrSelect.checked;
        } else if (musicToggleOrSelect.tagName === 'SELECT') {
            musicEnabled = musicToggleOrSelect.value !== 'none';
            _dbg('startMenuMusic: select value=' + musicToggleOrSelect.value);
        }
    }
    if (!musicEnabled) { _dbg('startMenuMusic: music disabled, returning'); return; }

    menuMusicPlaying = true;

    // Choose track based on whether credits should play
    // forceCredits=true is passed from the game-over credits timeout to guarantee
    // the right playlist even if hasPlayedGame is somehow stale
    let trackId;
    let song;

    if (playCredits) {
        // End credits: shuffle through all Cascade variations
        trackId = getNextFromQueue(creditsShuffleQueue, creditsSongs, 'credits');
        song = creditsSongs.find(s => s.id === trackId);
        Logger.info('🎵 Playing end credits:', trackId, '| Remaining in queue:', creditsShuffleQueue.length);
    } else {
        // Intro: play the intro song
        trackId = 'cascade_void_intro';
        song = menuOnlySongs.find(s => s.id === trackId);
    }
    _dbg('startMenuMusic: trackId=' + trackId + ', song found=' + !!song);

    // Stop and discard any existing menu music element
    if (menuMusicElement) {
        menuMusicElement.pause();
        menuMusicElement.removeEventListener('ended', onMenuMusicEnded);
        menuMusicElement.removeAttribute('src');
        menuMusicElement.load();
        // Keep blessedMenuAudio reference alive for reuse on iOS
        menuMusicElement = null;
    }

    if (song) {
        // On iOS, reuse the "blessed" Audio element if available.
        // iPad Safari only allows play() on elements that were first played during a
        // user gesture. By reusing that same element (just changing src), subsequent
        // play() calls work even from setTimeout/async callbacks.
        if (_isIOSAudio && blessedMenuAudio) {
            _dbg('startMenuMusic: reusing blessed Audio for ' + song.file.substring(song.file.lastIndexOf('/') + 1));
            menuMusicElement = blessedMenuAudio;
            menuMusicElement.src = song.file;
        } else {
            _dbg('startMenuMusic: creating new Audio for ' + song.file.substring(song.file.lastIndexOf('/') + 1));
            menuMusicElement = new Audio(song.file);
            // On iOS, save this element as the blessed one on first creation
            if (_isIOSAudio && !blessedMenuAudio) {
                blessedMenuAudio = menuMusicElement;
                _dbg('startMenuMusic: saved as blessedMenuAudio');
            }
        }

        menuMusicElement.volume = (musicMuted || externalMuted) ? 0 : musicVolume;
        menuMusicElement.loop = !playCredits;
        menuMusicElement.addEventListener('ended', onMenuMusicEnded);

        // Debug listeners (use named functions to avoid duplicates on reused element)
        menuMusicElement.onplaying = () => _dbg('menuMusic EVENT: playing');
        menuMusicElement.onerror = () => _dbg('menuMusic EVENT: error code=' + (menuMusicElement.error ? menuMusicElement.error.code + ' msg=' + menuMusicElement.error.message : 'unknown'));
        menuMusicElement.oncanplay = () => _dbg('menuMusic EVENT: canplay');

        _dbg('startMenuMusic: calling play()');
        const playPromise = menuMusicElement.play();
        if (playPromise && playPromise.then) {
            playPromise.then(() => {
                _dbg('startMenuMusic: play() RESOLVED OK');
            }).catch(e => {
                _dbg('startMenuMusic: play() REJECTED: ' + e.name + ': ' + e.message);
                // Reset flag so a retry can succeed
                menuMusicPlaying = false;
            });
        }
    } else {
        _dbg('startMenuMusic: no song found for trackId=' + trackId);
    }
}

// Handle credits music ending - play next song from credits queue
function onMenuMusicEnded() {
    // Only handle if we're playing credits music (hasPlayedGame is true)
    if (!menuMusicPlaying || !hasPlayedGame) return;
    
    Logger.debug('🎵 Credits song ended, playing next from queue');
    
    // Reset state and play next
    menuMusicPlaying = false;
    startMenuMusic(currentMenuMusicSelect);
}

function stopMenuMusic() {
    _dbg('stopMenuMusic called, menuMusicPlaying=' + menuMusicPlaying);
    if (!menuMusicPlaying) return;
    menuMusicPlaying = false;

    // Stop MP3 playback and clean up
    if (menuMusicElement) {
        menuMusicElement.pause();
        menuMusicElement.removeEventListener('ended', onMenuMusicEnded);
        menuMusicElement.removeAttribute('src');
        menuMusicElement.load(); // Release network resources
        // On iOS, keep blessedMenuAudio reference alive — don't null it
        // so startMenuMusic can reuse the gesture-blessed element later
        menuMusicElement = null;
    }
    
    // Legacy synth cleanup (keep for backwards compatibility)
    menuOscillators.forEach(item => {
        try {
            if (item.interval) {
                clearInterval(item.interval);
            }
            if (item.osc) {
                item.osc.stop();
            }
            if (item.osc1) {
                item.osc1.stop();
            }
            if (item.osc2) {
                item.osc2.stop();
            }
            if (item.lfo) {
                item.lfo.stop();
            }
        } catch(e) {}
    });
    
    menuOscillators = [];
}

// Basic sound generator
function playSound(frequency, duration, type = 'sine') {
    if (sfxMuted || externalMuted) return;
    
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();
    
    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);
    
    oscillator.frequency.value = frequency;
    oscillator.type = type;
    
    const volume = 0.3 * sfxVolume;
    gainNode.gain.setValueAtTime(volume, audioContext.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + duration);
    
    oscillator.start(audioContext.currentTime);
    oscillator.stop(audioContext.currentTime + duration);
}

// Enhanced thunder for tsunami events
// Dramatic thunder for lightning strikes - now uses MP3
function playEnhancedThunder(soundToggle) {
    if (!soundToggle || !soundToggle.checked) return;
    
    // Use the Strike MP3 sound effect
    playMP3SoundEffect('strike', soundToggle);
}

// Wet, whooshy tsunami/wave sound - now uses MP3
function playTsunamiWhoosh(soundToggle) {
    if (!soundToggle || !soundToggle.checked) return;
    
    // Use the Tsunami MP3 sound effect
    playMP3SoundEffect('tsunami', soundToggle);
}

// Realistic thunder effect
function playThunder(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    // Create realistic thunder: sharp crack followed by deep rumbling decay
    const thunder = audioContext.createBufferSource();
    const thunderGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    
    // Create a 7 second thunder (first half of typical 14-15 second thunder)
    const bufferSize = audioContext.sampleRate * 7;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        const progress = i / bufferSize;
        const time = progress * 7; // Time in seconds
        let envelope = 0;
        
        // Phase 1: Sharp crack (0-0.05s) - very loud, bright
        if (time < 0.05) {
            envelope = 1.0;
            // Add bright high-frequency content for the crack
            data[i] = (Math.random() * 2 - 1) * envelope;
        }
        // Phase 2: Initial impact (0.05-0.3s) - loud rumble starts
        else if (time < 0.3) {
            envelope = 0.95 - (time - 0.05) * 0.2; // Decay from 0.95 to 0.9
            // Mix of frequencies
            data[i] = (Math.random() * 2 - 1) * envelope;
        }
        // Phase 3: Main rumble (0.3-4s) - sustained deep rumbling
        else if (time < 4) {
            const rumbleProgress = (time - 0.3) / 3.7;
            envelope = 0.9 * Math.exp(-rumbleProgress * 1.2); // Exponential decay
            // Lower frequency rumble
            const rumble = Math.random() * 2 - 1;
            data[i] = rumble * envelope;
        }
        // Phase 4: Fade out (4-7s) - gentle tail
        else {
            const fadeProgress = (time - 4) / 3;
            envelope = 0.3 * Math.exp(-fadeProgress * 2.5); // Faster exponential decay
            data[i] = (Math.random() * 2 - 1) * envelope;
        }
    }
    
    thunder.buffer = buffer;
    
    // Multi-stage filtering for realistic thunder spectrum
    // Start with broader spectrum, narrow to deep bass
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(800, audioContext.currentTime); // Start with crack
    filter.frequency.exponentialRampToValueAtTime(200, audioContext.currentTime + 0.3); // Drop to rumble
    filter.frequency.exponentialRampToValueAtTime(150, audioContext.currentTime + 4); // Drop further
    filter.Q.value = 0.7;
    
    // Volume envelope with fade out
    thunderGain.gain.setValueAtTime(2.2, audioContext.currentTime); // Loud start
    thunderGain.gain.setValueAtTime(2.2, audioContext.currentTime + 4); // Hold
    thunderGain.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 7); // Fade out
    
    thunder.connect(filter);
    filter.connect(thunderGain);
    thunderGain.connect(audioContext.destination);
    
    thunder.start(audioContext.currentTime);
    thunder.stop(audioContext.currentTime + 7); // Stop after 7 seconds
    
    // Add bright crack layer at the very beginning
    setTimeout(() => {
        if (!soundToggle.checked) return;
        // Sharp, bright crack
        playSound(2200, 0.03, 'square');
        setTimeout(() => playSound(1800, 0.04, 'square'), 15);
        setTimeout(() => playSound(1400, 0.05, 'square'), 30);
    }, 5);
}

// Continuous volcano rumble for warming phase (3 seconds)
function playVolcanoRumble(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    // Create a 3.5 second continuous rumble that builds in intensity
    const rumble = audioContext.createBufferSource();
    const rumbleGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    
    const duration = 3.5;
    const bufferSize = audioContext.sampleRate * duration;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        const progress = i / bufferSize;
        const time = progress * duration;
        
        // Envelope: starts low, builds up over time
        // Simulates magma pressure building
        const buildUp = 0.3 + progress * 0.7; // 0.3 to 1.0
        
        // Add some pulsing/throbbing (like magma churning)
        const pulse = 1 + 0.3 * Math.sin(time * 4 * Math.PI); // Slow throb
        const fastPulse = 1 + 0.15 * Math.sin(time * 12 * Math.PI); // Faster tremor
        
        // Base rumble noise
        const noise = Math.random() * 2 - 1;
        
        // Add low frequency sine wave for deep bass presence
        const bassFreq = 30 + progress * 20; // 30Hz to 50Hz, rising
        const bass = Math.sin(time * bassFreq * 2 * Math.PI) * 0.4;
        
        // Combine
        const envelope = buildUp * pulse * fastPulse;
        data[i] = (noise * 0.6 + bass) * envelope;
    }
    
    rumble.buffer = buffer;
    
    // Low-pass filter for deep, earth-shaking rumble
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(80, audioContext.currentTime);
    filter.frequency.linearRampToValueAtTime(150, audioContext.currentTime + duration); // Opens up as it builds
    filter.Q.value = 1.0;
    
    // Volume builds over time
    rumbleGain.gain.setValueAtTime(1.5, audioContext.currentTime);
    rumbleGain.gain.linearRampToValueAtTime(2.5, audioContext.currentTime + duration * 0.8);
    rumbleGain.gain.linearRampToValueAtTime(1.0, audioContext.currentTime + duration); // Slight dip before eruption
    
    rumble.connect(filter);
    filter.connect(rumbleGain);
    rumbleGain.connect(audioContext.destination);
    
    rumble.start(audioContext.currentTime);
    rumble.stop(audioContext.currentTime + duration);
}

// Continuous earthquake rumble (shorter than volcano, more shaky)
function playEarthquakeRumble(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    // Create a 2.5 second rumble with shaking character
    const rumble = audioContext.createBufferSource();
    const rumbleGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    
    const duration = 2.5;
    const bufferSize = audioContext.sampleRate * duration;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        const progress = i / bufferSize;
        const time = progress * duration;
        
        // Envelope: quick attack, sustain, then fade
        let envelope;
        if (time < 0.1) {
            envelope = time / 0.1; // Quick ramp up
        } else if (time < 1.8) {
            envelope = 1.0; // Sustain
        } else {
            envelope = 1.0 - ((time - 1.8) / 0.7); // Fade out
        }
        
        // Add shaking/rattling modulation
        const shake = 1 + 0.2 * Math.sin(time * 25 * Math.PI); // Fast shake
        const rattle = 1 + 0.1 * Math.sin(time * 60 * Math.PI); // Higher freq rattle
        
        // Base rumble noise
        const noise = Math.random() * 2 - 1;
        
        // Very low frequency component for ground shake feel
        const groundShake = Math.sin(time * 20 * Math.PI) * 0.3;
        
        data[i] = (noise * 0.5 + groundShake) * envelope * shake * rattle;
    }
    
    rumble.buffer = buffer;
    
    // Very low-pass for deep, earth-shaking rumble
    filter.type = 'lowpass';
    filter.frequency.value = 120;
    filter.Q.value = 1.2;
    
    rumbleGain.gain.setValueAtTime(3.5, audioContext.currentTime); // Louder
    
    rumble.connect(filter);
    filter.connect(rumbleGain);
    rumbleGain.connect(audioContext.destination);
    
    rumble.start(audioContext.currentTime);
    rumble.stop(audioContext.currentTime + duration);
}

// Prolonged cracking/splitting sound for earthquake crack forming
// Similar to the rumble but with added crunchiness
function playEarthquakeCrack(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    // Create a 2.5 second rumble with crunchy texture
    const crack = audioContext.createBufferSource();
    const crackGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    
    const duration = 2.5;
    const bufferSize = audioContext.sampleRate * duration;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        const progress = i / bufferSize;
        const time = progress * duration;
        
        // Envelope: quick attack, sustain, then fade (same as rumble)
        let envelope;
        if (time < 0.1) {
            envelope = time / 0.1;
        } else if (time < 1.8) {
            envelope = 1.0;
        } else {
            envelope = 1.0 - ((time - 1.8) / 0.7);
        }
        
        // Shaking/rattling modulation (same as rumble)
        const shake = 1 + 0.2 * Math.sin(time * 25 * Math.PI);
        const rattle = 1 + 0.1 * Math.sin(time * 60 * Math.PI);
        
        // Base rumble noise
        const noise = Math.random() * 2 - 1;
        
        // Ground shake (same as rumble)
        const groundShake = Math.sin(time * 20 * Math.PI) * 0.3;
        
        // Add subtle crunchiness - occasional micro-cracks
        const crunch = (Math.random() < 0.02) ? (Math.random() - 0.5) * 0.4 : 0;
        
        data[i] = (noise * 0.5 + groundShake + crunch) * envelope * shake * rattle;
    }
    
    crack.buffer = buffer;
    
    // Low-pass for deep rumble (same as earthquake rumble)
    filter.type = 'lowpass';
    filter.frequency.value = 150; // Slightly higher than pure rumble to let crunch through
    filter.Q.value = 1.0;
    
    crackGain.gain.setValueAtTime(3.5, audioContext.currentTime); // Same volume as rumble
    
    crack.connect(filter);
    filter.connect(crackGain);
    crackGain.connect(audioContext.destination);
    
    crack.start(audioContext.currentTime);
    crack.stop(audioContext.currentTime + duration);
}

// Main sound effects dispatcher
function playSoundEffect(effect, soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    switch(effect) {
        case 'move':
            playSound(200, 0.05);
            break;
        case 'rotate':
            playSound(300, 0.08);
            break;
        case 'drop':
            playSound(150, 0.1);
            break;
        case 'line':
            // Line clear sound - now uses MP3
            playMP3SoundEffect('lineClear', soundToggle);
            break;
        case 'gold':
            // Enhanced "cha-ching" for special events (louder, brighter)
            // Phase 1: Stronger mechanical thunk
            playSound(75, 0.15, 'square');
            setTimeout(() => playSound(90, 0.13, 'square'), 15);
            
            // Phase 2: Louder metal rattle
            setTimeout(() => {
                playSound(240, 0.10, 'sawtooth');
                playSound(300, 0.08, 'sawtooth');
            }, 45);
            
            // Phase 3: BRIGHTER bell ring for gold
            setTimeout(() => {
                playSound(2600, 0.22, 'sine');  // Higher and louder
                playSound(3100, 0.18, 'sine');
                playSound(3500, 0.14, 'sine');
            }, 80);
            
            // Phase 4: Extra shimmer for gold
            setTimeout(() => {
                playSound(3900, 0.12, 'sine');
                playSound(4200, 0.10, 'sine');
                playSound(2800, 0.08, 'sine');
            }, 110);
            
            // Phase 5: Drawer sliding
            setTimeout(() => {
                playSound(155, 0.11, 'sawtooth');
                playSound(180, 0.09, 'sawtooth');
            }, 150);
            
            setTimeout(() => {
                playSound(145, 0.07, 'sawtooth');
            }, 220);
            break;
        case 'chaching':
            // Authentic cash register sound
            // Initial mechanical "chunk" of the drawer unlocking
            playSound(120, 0.15, 'square');
            
            // Bell "ding!" - the classic register bell (short, sharp)
            setTimeout(() => {
                playSound(1800, 0.15, 'sine');
                playSound(2200, 0.12, 'sine');
            }, 40);
            
            // Bell overtones/resonance
            setTimeout(() => {
                playSound(2400, 0.08, 'sine');
            }, 60);
            
            // Drawer sliding open (mechanical rumble)
            setTimeout(() => {
                playSound(140, 0.1, 'sawtooth');
                playSound(160, 0.08, 'sawtooth');
            }, 100);
            
            setTimeout(() => {
                playSound(130, 0.06, 'sawtooth');
            }, 180);
            break;
        case 'tsunami':
            playThunder(soundToggle);
            break;
        case 'yesand':
            // Short "pop" sound for Yes, And... limb spawn
            playSound(600, 0.12, 'sine');
            setTimeout(() => playSound(800, 0.08, 'sine'), 30);
            setTimeout(() => playSound(500, 0.05, 'sine'), 60);
            break;
        case 'rumble':
            // Deep, sustained rumbling sound for volcano warming and earthquake
            // Low frequency oscillating bass with subtle variations
            
            // Layer 1: Very deep bass rumble (sub-bass)
            playSound(40, 0.3, 'sine');
            playSound(45, 0.28, 'sine');
            
            // Layer 2: Low frequency throbbing
            setTimeout(() => {
                playSound(60, 0.25, 'sawtooth');
                playSound(55, 0.23, 'sawtooth');
            }, 50);
            
            // Layer 3: Mid-low rumble for texture
            setTimeout(() => {
                playSound(80, 0.2, 'triangle');
                playSound(75, 0.18, 'triangle');
            }, 100);
            
            // Layer 4: Subtle high-frequency rattle (like rocks grinding)
            setTimeout(() => {
                playSound(200, 0.1, 'sawtooth');
            }, 150);
            
            setTimeout(() => {
                playSound(180, 0.08, 'sawtooth');
            }, 200);
            break;
        case 'explosion':
            // Powerful explosion sound for volcano eruption
            // Deep bass boom followed by crackling
            playSound(50, 0.3, 'sine');
            playSound(45, 0.35, 'sine');
            
            setTimeout(() => {
                playSound(80, 0.2, 'square');
                playSound(100, 0.18, 'sawtooth');
            }, 50);
            
            setTimeout(() => {
                playSound(150, 0.15, 'sawtooth');
                playSound(200, 0.12, 'sawtooth');
            }, 100);
            
            setTimeout(() => {
                playSound(120, 0.1, 'square');
            }, 150);
            break;
        case 'alert':
            // UFO/Alert sound
            playSound(800, 0.15, 'sine');
            setTimeout(() => playSound(600, 0.15, 'sine'), 100);
            setTimeout(() => playSound(400, 0.15, 'sine'), 200);
            break;
        case 'special':
            // Special event sound (used for UFO)
            playSound(1200, 0.1, 'sine');
            setTimeout(() => playSound(1400, 0.1, 'sine'), 50);
            setTimeout(() => playSound(1600, 0.15, 'sine'), 100);
            break;
        case 'gameover':
            playSound(200, 0.3);
            setTimeout(() => playSound(150, 0.5), 200);
            break;
    }
}

// Continuous tornado wind sound - returns stop function
let tornadoWindSource = null;
let tornadoWindGain = null;
let tornadoWindFading = false;

function startTornadoWind(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    if (tornadoWindSource) return; // Already playing
    
    tornadoWindFading = false;
    
    // Create continuous wind noise
    tornadoWindSource = audioContext.createBufferSource();
    tornadoWindGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    const highFilter = audioContext.createBiquadFilter();
    
    // Create a looping noise buffer (4 seconds for smoother loop)
    const duration = 4.0;
    const bufferSize = audioContext.sampleRate * duration;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        // Just pure filtered noise - no modulation for constant sound
        const noise = Math.random() * 2 - 1;
        data[i] = noise;
    }
    
    tornadoWindSource.buffer = buffer;
    tornadoWindSource.loop = true;
    
    // Low-pass filter for very soft sound
    filter.type = 'lowpass';
    filter.frequency.value = 350;
    filter.Q.value = 0.1;
    
    // High-pass to remove low rumble
    highFilter.type = 'highpass';
    highFilter.frequency.value = 280;
    highFilter.Q.value = 0.1;
    
    // Very low volume for maximum subtlety
    tornadoWindGain.gain.setValueAtTime(0, audioContext.currentTime);
    tornadoWindGain.gain.linearRampToValueAtTime(0.2, audioContext.currentTime + 1.0);
    
    tornadoWindSource.connect(filter);
    filter.connect(highFilter);
    highFilter.connect(tornadoWindGain);
    tornadoWindGain.connect(audioContext.destination);
    
    tornadoWindSource.start(audioContext.currentTime);
}

function stopTornadoWind() {
    if (tornadoWindFading) return; // Already fading
    if (!tornadoWindSource || !tornadoWindGain) return;
    
    tornadoWindFading = true;
    
    // Get current gain value and fade from there
    const currentGain = tornadoWindGain.gain.value;
    tornadoWindGain.gain.cancelScheduledValues(audioContext.currentTime);
    tornadoWindGain.gain.setValueAtTime(currentGain, audioContext.currentTime);
    tornadoWindGain.gain.linearRampToValueAtTime(0, audioContext.currentTime + 1.5);
    
    // Store references before clearing
    const sourceToStop = tornadoWindSource;
    
    // Stop after fade completes
    setTimeout(() => {
        try {
            sourceToStop.stop();
        } catch (e) {
            // Already stopped
        }
        tornadoWindSource = null;
        tornadoWindGain = null;
        tornadoWindFading = false;
    }, 1600);
}

// Low rumble/crumble sound for tornado destroying blobs
function playSmallExplosion(soundToggle) {
    if (!soundToggle.checked) return;
    if (sfxMuted || externalMuted) return;
    
    // Create a sustained low crumbling sound
    const crumble = audioContext.createBufferSource();
    const crumbleGain = audioContext.createGain();
    const filter = audioContext.createBiquadFilter();
    
    const duration = 1.8;
    const bufferSize = audioContext.sampleRate * duration;
    const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
    const data = buffer.getChannelData(0);
    
    for (let i = 0; i < bufferSize; i++) {
        const progress = i / bufferSize;
        const time = progress * duration;
        
        // Gradual envelope with long fade out
        let envelope;
        if (time < 0.1) {
            envelope = time / 0.1; // Quick attack
        } else if (time < 0.5) {
            envelope = 1.0; // Sustain
        } else {
            envelope = Math.exp(-(time - 0.5) * 1.5); // Long gradual fade
        }
        
        // Base low rumble noise
        const noise = Math.random() * 2 - 1;
        
        // Low frequency rumble components
        const rumble1 = Math.sin(time * 30 * Math.PI) * 0.3;
        const rumble2 = Math.sin(time * 45 * Math.PI) * 0.2;
        const rumble3 = Math.sin(time * 20 * Math.PI) * 0.25;
        
        // Subtle crunch texture
        const crunch = (Math.random() < 0.03) ? (Math.random() - 0.5) * 0.3 : 0;
        
        // Ground shake feel
        const shake = 1 + 0.15 * Math.sin(time * 18 * Math.PI);
        
        data[i] = (noise * 0.4 + rumble1 + rumble2 + rumble3 + crunch) * envelope * shake;
    }
    
    crumble.buffer = buffer;
    
    // Low-pass for deep rumble
    filter.type = 'lowpass';
    filter.frequency.value = 180;
    filter.Q.value = 0.8;
    
    crumbleGain.gain.setValueAtTime(2.5, audioContext.currentTime);
    
    crumble.connect(filter);
    filter.connect(crumbleGain);
    crumbleGain.connect(audioContext.destination);
    
    crumble.start(audioContext.currentTime);
    crumble.stop(audioContext.currentTime + duration);
}

// ============================================
// VOLUME CONTROL FUNCTIONS
// ============================================

function setMusicVolume(volume) {
    musicVolume = Math.max(0, Math.min(1, volume));
    localStorage.setItem('tantro_musicVolume', musicVolume.toString());
    applyMusicVolume();
}

function getMusicVolume() {
    return musicVolume;
}

function setMusicMuted(muted) {
    musicMuted = muted;
    localStorage.setItem('tantro_musicMuted', muted.toString());
    applyMusicVolume();
}

function isMusicMuted() {
    return musicMuted;
}

function toggleMusicMute() {
    setMusicMuted(!musicMuted);
    return musicMuted;
}

function setInstrumentalOnly(v) {
    instrumentalOnly = !!v;
    localStorage.setItem('tantro_instrumentalOnly', instrumentalOnly.toString());
    // Rebuild the shuffle queues so the change applies in BOTH directions
    // from the next pick — turning the filter OFF must re-include songs
    // that getNextFromQueue's in-place culling removed from the live
    // queues. The album playlist is deliberately untouched: it's bypassed
    // (not consumed) while the filter is on, so it resumes intact.
    gameplayShuffleQueue = shuffleArray(getShuffleableGameplaySongIds());
    combinedShuffleQueue = shuffleArray([...gameplaySongs, ...creditsSongs].map(s => s.id));
    creditsShuffleQueue = creditsSongs.map(s => s.id).reverse();
    saveQueuesToStorage();
    // If a lyrics track is mid-play as the filter turns on, move to an
    // instrumental pick right away instead of finishing the track. Skipped
    // in credits-including modes (toggle ignored there) and during replays
    // (their audio reproduces what the original player heard);
    // skipToNextSong additionally no-ops when music isn't playing.
    if (instrumentalOnly && !instrumentalIgnoredByMode() && !replayModeActive
        && currentPlayingTrack
        && !isInstrumentalSongId(currentPlayingTrack, allSongs)) {
        skipToNextSong();
    }
}

function isInstrumentalOnly() {
    return instrumentalOnly;
}

function applyMusicVolume() {
    const effectiveVolume = (musicMuted || externalMuted) ? 0 : musicVolume;
    
    // Apply to menu music
    if (menuMusicElement) {
        menuMusicElement.volume = effectiveVolume;
    }
    
    // Apply to all gameplay music elements
    Object.values(gameplayMusicElements).forEach(audio => {
        if (audio) {
            audio.volume = effectiveVolume;
        }
    });
}

function setSfxVolume(volume) {
    sfxVolume = Math.max(0, Math.min(1, volume));
    localStorage.setItem('tantro_sfxVolume', sfxVolume.toString());
    applySfxVolume();
}

function getSfxVolume() {
    return sfxVolume;
}

function setSfxMuted(muted) {
    sfxMuted = muted;
    localStorage.setItem('tantro_sfxMuted', muted.toString());
}

function isSfxMuted() {
    return sfxMuted;
}

function toggleSfxMute() {
    setSfxMuted(!sfxMuted);
    return sfxMuted;
}

// CrazyGames container mute (see externalMuted above). Called from cg-sdk.js
// with the container's muteAudio setting: a volume-0 override on every output
// path, never persisted. Also stops the tornado-wind loop — the one
// long-running SFX that would otherwise keep sounding through a mid-storm
// mute (it simply doesn't restart until the next tornado).
function setExternalMuted(muted) {
    externalMuted = !!muted;
    applyMusicVolume();
    if (externalMuted && typeof stopTornadoWind === 'function') {
        stopTornadoWind();
    }
}

function applySfxVolume() {
    // SFX volume is applied at play time via gainNode, so nothing to update here.
    // This function exists so callers don't need to know the implementation.
}

// Get effective SFX volume for a specific effect (used when playing)
function getEffectiveSfxVolume(effectId) {
    if (sfxMuted || externalMuted) return 0;
    return (soundEffectVolumes[effectId] || 0.7) * sfxVolume;
}

    // Public API
    return {
        audioContext,
        startMusic,
        stopMusic,
        startMenuMusic,
        stopMenuMusic,
        playSoundEffect,
        playMP3SoundEffect,
        playEnhancedThunder,
        playThunder,
        playVolcanoRumble,
        playEarthquakeRumble,
        playEarthquakeCrack,
        playTsunamiWhoosh,
        startTornadoWind,
        stopTornadoWind,
        playSmallExplosion,
        getSongList,
        getAllSongLists,
        setHasPlayedGame,
        setGameInProgress,
        gameplayMusicElements,
        skipToNextSong,
        skipToPreviousSong,
        hasPreviousSong,
        resetShuffleQueue,
        setReplayTracks,
        clearReplayTracks,
        pauseCurrentMusic,
        resumeCurrentMusic,
        toggleMusicPause,
        isMusicPaused,
        getCurrentSongInfo,
        setOnSongChangeCallback,
        setOnPauseStateChangeCallback,
        insertFWordSong,
        insertFWordSongById,
        playBanjoWithMusicPause,
        // Volume controls
        setMusicVolume,
        getMusicVolume,
        setMusicMuted,
        isMusicMuted,
        toggleMusicMute,
        setSfxVolume,
        getSfxVolume,
        setSfxMuted,
        isSfxMuted,
        toggleSfxMute,
        setExternalMuted,
        getEffectiveSfxVolume,
        // "Instrumental Only" setting
        setInstrumentalOnly,
        isInstrumentalOnly,
        // Purge controls
        skipToNextSongWithPurge,
        isSongPurged,
        getPurgedSongs,
        clearAllPurgedSongs,
        // Debug logger (temporary)
        _dbg,
        _getDbgLog,
        // User interaction gate
        markUserInteraction,
        // iOS audio blessing (call synchronously from gesture handler before async work)
        blessAudio
    };
})(); // End IIFE
