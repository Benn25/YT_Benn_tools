/**
 * Benn YT Tools — patcher.js
 *
 * Runs in MAIN world (required to patch HTMLMediaElement.prototype).
 * Cannot access chrome.storage directly; receives settings from content.js
 * via namespaced postMessage (__benn_yt_settings__).
 * Sends save requests back via __benn_yt_save__.
 *
 * Mute logic: block synchronously (never oscillate the property — see skill notes).
 * Mute state persists across cards: last user choice carries forward.
 *
 * Wheel shortcuts:
 *   Shift + wheel        → playback speed ± speedStep (saves if non-music preview)
 *   Shift + Alt + wheel  → scrub ± scrubStep seconds
 */
(function () {

  // ── Hide SponsorBlock's (and our) DOM edits from YouTube ──────────────────
  // Must run first, before any YouTube script creates an observer.
  //
  // While a hover preview plays, YouTube watches the page with a
  // MutationObserver ({childList, subtree}) and DEACTIVATES the preview when
  // it sees certain DOM changes. Traced live (Oct 2026): the cancel came from
  // MutationObserver → deactivate → stopPlayer → cancelPlayback, 3–4 ms after
  // SponsorBlock added its segment bar (#previewbar) to the preview's progress
  // bar and its category label to the seek tooltip. With SponsorBlock on,
  // hover previews died the instant they started; with it off they played.
  //
  // So MutationObserver is wrapped: records that only concern SponsorBlock's
  // elements or this extension's own are dropped before YouTube's callbacks
  // see them, and a callback left with nothing is not called at all.
  // SponsorBlock itself is untouched — it runs in its own isolated world with
  // its own MutationObserver — so its segments, tooltip and autoskip keep
  // working, on previews as on the watch page. Mixed records (foreign and
  // YouTube nodes together) are passed through unchanged.
  (function hideForeignMutations() {
    const NativeMO = window.MutationObserver;
    if (!NativeMO) return;

    const OWN_IDS = { __byt_like__: 1, __byt_cc__: 1, __byt_pbar__: 1, __byt_sbprev__: 1, previewbar: 1 };
    // SponsorBlock's ids/classes (sponsorCategoryTooltip, sponsorSkipNotice,
    // sponsorBlockCategoryPill, sbNotInvidious, …). YouTube's own channel
    // "sponsor-button" and anything Polymer-rendered (style-scope) is excluded.
    const SB_RE = /sponsor(?!-button)|sbNotInvidious|sbhidden/i;

    function isForeignEl(el) {
      for (let i = 0; el && i < 6; i++, el = el.parentElement) {
        if (el.nodeType !== 1) continue;
        const id = el.id || '';
        if (OWN_IDS[id]) return true;
        const tag = el.tagName;
        if (tag.startsWith('YTD-') || tag.startsWith('YT-')) continue;
        const cls = typeof el.className === 'string' ? el.className : '';
        if (cls.indexOf('style-scope') !== -1) continue;
        if (/(^|\s)previewbar(\s|$)/.test(cls) || SB_RE.test(cls) || SB_RE.test(id)) return true;
      }
      return false;
    }

    function isForeignNode(n) {
      if (n.nodeType === 1) return isForeignEl(n);
      return n.parentElement ? isForeignEl(n.parentElement) : false;
    }

    function isForeignRecord(r) {
      const t = r.target && (r.target.nodeType === 1 ? r.target : r.target.parentElement);
      if (t && isForeignEl(t)) return true;
      if (r.type !== 'childList') return false;
      const added = r.addedNodes, removed = r.removedNodes;
      if (!added.length && !removed.length) return false;
      for (const n of added)   if (!isForeignNode(n)) return false;
      for (const n of removed) if (!isForeignNode(n)) return false;
      return true;
    }

    function filterRecords(records) {
      for (let i = 0; i < records.length; i++) {
        if (isForeignRecord(records[i])) return records.filter(r => !isForeignRecord(r));
      }
      return records;
    }

    function FilteringMutationObserver(callback) {
      const wrapped = function (records, observer) {
        const keep = filterRecords(records);
        if (keep.length) return callback.call(this, keep, observer);
      };
      return Reflect.construct(NativeMO, [wrapped], new.target || FilteringMutationObserver);
    }
    FilteringMutationObserver.prototype = NativeMO.prototype;
    Object.setPrototypeOf(FilteringMutationObserver, NativeMO);

    const nativeTake = NativeMO.prototype.takeRecords;
    NativeMO.prototype.takeRecords = function () {
      return filterRecords(nativeTake.call(this));
    };

    window.MutationObserver = FilteringMutationObserver;
    if (window.WebKitMutationObserver === NativeMO) {
      window.WebKitMutationObserver = FilteringMutationObserver;
    }
  })();

  const DEFAULT_VOLUME  = 0.4;
  const POLL_MS         = 120;

  // Defaults match DEFAULTS in content.js; overwritten by postMessage on load.
  let scrubStep    = 5;
  let speedStep    = 0.2;
  let previewSpeed = 1.5;
  let captionsOn   = false;   // remembered choice for the CC button below
  let captionsSetAt = 0;      // when the user last changed it (see the bridge)

  const origMuted   = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
  const origVolume  = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  const origSetAttr = Element.prototype.setAttribute;

  const PREV_SEL = 'ytd-video-preview,ytd-moving-thumbnail-renderer,yt-video-attribute-view-model,#video-preview,#__byt_sbprev__';
  // Never write PREV_SEL + ' video': in a selector list that qualifies only
  // the LAST entry. When v1.8.0 appended #__byt_sbprev__, "#video-preview
  // video" quietly became "#video-preview", and home-page previews dropped
  // out of the poll (no sound, no stray guard) and of stopAllPreviews().
  const underPrev = sub => PREV_SEL.split(',').map(s => s + ' ' + sub).join(',');
  const PREV_VIDEO_SEL  = underPrev('video');
  const PREV_PLAYER_SEL = underPrev('.html5-video-player');
  // yt-lockup-view-model is YouTube's newer card element (playlists already
  // use it, other surfaces are migrating). Without it those cards are not
  // recognised as cards at all: the pointer looks like it is nowhere near a
  // thumbnail, so the guard treats a perfectly good preview as stray and
  // stops it a moment after it starts — and no like/CC buttons appear.
  const CARD_SEL = 'ytd-rich-item-renderer,ytd-compact-video-renderer,ytd-video-renderer,' +
                   'ytd-grid-video-renderer,yt-lockup-view-model';
  const LIKE_ID  = '__byt_like__';
  const CC_ID    = '__byt_cc__';
  const CTL_SEL  = '#' + LIKE_ID + ',#' + CC_ID;   // our own overlay controls
  // YouTube's own CC toggle on a preview (only exists inside previews).
  const NATIVE_CC_SEL = 'yt-closed-captions-toggle-button,ytm-closed-captioning-button';
  // Player controls that live inside a preview: YouTube's (new and classic)
  // and our own fallback seek bar. Clicking these is operating the preview,
  // never opening the video.
  const PLAYER_CTL_SEL = '#__byt_pbar__,#player-controls,yt-inline-player-controls,' +
                         'yt-progress-bar,.ytPlayerProgressBarHost,.ytProgressBarLineHost,' +
                         '.ytPlayerProgressBarDragContainer,.ytp-progress-bar,' +
                         '.ytp-progress-bar-container,.ytp-chrome-bottom';

  const inPrev = el => el.isConnected && !!el.closest(PREV_SEL);

  // ── Music detection (geometric) ───────────────────────────────────────────
  // The preview <video> is a SHARED overlay, never a DOM child of the music
  // card, so closest()/querySelector from the video never find the music chip.
  // But the overlay is positioned over the hovered card's thumbnail. So: find
  // each music card (via its yt-video-attribute-view-model chip → owning card)
  // and test whether the playing preview's centre falls inside that card's
  // rectangle. The chip itself sits in the metadata area (below the thumbnail),
  // which is why earlier chip-overlap checks failed — we must use the CARD rect.
  const MUSIC_CHIP = 'yt-video-attribute-view-model,ytmusic-video-attribute-view-model';

  function isMusicVideo(v) {
    if (!v || !v.getBoundingClientRect) return false;
    const vr = v.getBoundingClientRect();
    if (!vr.width || !vr.height) return false;
    const cx = vr.left + vr.width / 2;
    const cy = vr.top + vr.height / 2;
    for (const chip of document.querySelectorAll(MUSIC_CHIP)) {
      const card = chip.closest(CARD_SEL) || chip.parentElement;
      if (!card) continue;
      const cr = card.getBoundingClientRect();
      if (cr.width && cr.height &&
          cx >= cr.left && cx <= cr.right && cy >= cr.top && cy <= cr.bottom) {
        return true;
      }
    }
    return false;
  }

  // ── Settings bridge ───────────────────────────────────────────────────────
  window.addEventListener('message', e => {
    if (e.source !== window) return;
    if (!e.data) return;
    if (e.data.type === '__benn_yt_settings__') {
      const { scrubStep: s, speedStep: sp, previewSpeed: ps, captionsOn: cc } = e.data;
      if (typeof s  === 'number' && s  >= 1    && s  <= 15)  scrubStep    = s;
      if (typeof sp === 'number' && sp >= 0.05 && sp <= 0.5) speedStep    = sp;
      if (typeof ps === 'number' && ps >= 0.5  && ps <= 3)   previewSpeed = ps;
      // content.js re-sends the stored settings every 100 ms; one that was read
      // just before a click must not undo that click.
      if (typeof cc === 'boolean' && Date.now() - captionsSetAt > 1000) captionsOn = cc;
    }
  });

  // ── Card clicks ───────────────────────────────────────────────────────────
  // Sound on previews is unconditional now. Tracking "the user muted this"
  // was a losing game: YouTube has removed the mute toggle from the inline
  // preview controls, so a flag that got stuck on left every preview silent
  // with no way to switch it back. A preview is audible whenever it is
  // allowed to be (focused, visible, hovered) — nothing else.
  function pathHas(path, sel) {
    for (const el of path) {
      try { if (el.matches && el.matches(sel)) return true; } catch (_) {}
    }
    return false;
  }

  document.addEventListener('click', e => {
    const path = e.composedPath ? e.composedPath() : [];
    // Our own buttons live inside the thumbnail, so they are "in a card" too —
    // clicking them must not be mistaken for opening the video. Same for the
    // preview's progress bar: clicking it used to seek and then immediately
    // stop the preview, so it only resumed after un-hovering and hovering again.
    // YouTube's CC button (back on previews as of Nov 2026) is the same global
    // choice as ours. Without this, enforceCaptions() put captions straight
    // back on 85 ms after the click, so the button looked dead. Runs in the
    // capture phase, so the player still reports the state before the toggle.
    if (pathHas(path, NATIVE_CC_SEL) && pathHas(path, PREV_SEL)) {
      setCaptionsChoice(!captionsAreOn(previewPlayer()));
      return;
    }
    if (pathHas(path, CTL_SEL) || pathHas(path, PLAYER_CTL_SEL)) return;
    if (!pathHas(path, CARD_SEL + ',' + PREV_SEL)) return;
    // Opening the video — no preview may outlive the click.
    setTimeout(stopAllPreviews, 0);
  }, true);

  // ── Player-state sync (guarded, loop-proof) ──────────────────────────────
  // Forcing element.muted = false leaves YouTube's own player object still
  // believing it is muted (verified: isMuted() === true while the element
  // plays audio). That stale belief is what YouTube carries over to the watch
  // page, which is why a clicked video sometimes starts muted. unMute() puts
  // the player object back in sync; the synthetic volumechange stays as the
  // fallback that at least refreshes the mute button.
  let syncing = false;

  function playerOf(v) {
    try { return v.closest ? v.closest('.html5-video-player') : null; } catch (_) { return null; }
  }

  function syncMuteButton(v) {
    if (syncing) return;
    syncing = true;
    const mp = playerOf(v);
    try {
      if (mp && typeof mp.unMute === 'function' &&
          (typeof mp.isMuted !== 'function' || mp.isMuted())) {
        mp.unMute();
      } else {
        v.dispatchEvent(new Event('volumechange', { bubbles: true, composed: true }));
      }
    } catch (_) {
      try { v.dispatchEvent(new Event('volumechange', { bubbles: true, composed: true })); } catch (__) {}
    }
    syncing = false;
  }

  // ── Preview lifecycle guard ──────────────────────────────────────────────
  // YouTube only tears a preview down when the pointer LEAVES the card, so if
  // the pointer never moves — Ctrl+Tab to another tab, alt-tab to another app,
  // or simply parking the mouse on the thumbnail — the preview plays on.
  // YouTube keeps previews muted so it never notices; we unmute them, so it
  // means audio from a thumbnail nobody is looking at (and a second soundtrack
  // over the video you then open). Enforce the rule ourselves: a preview may
  // only play while the tab is visible and the pointer is over its own card
  // (YouTube's shared preview: over a card or the preview itself).
  const STRAY_GRACE_MS = 700;   // previews start playing before they are shown

  let ptrX = -1, ptrY = -1;
  document.addEventListener('mousemove', e => { ptrX = e.clientX; ptrY = e.clientY; }, true);
  // relatedTarget === null ⇒ the pointer left the window entirely.
  document.addEventListener('mouseout', e => { if (!e.relatedTarget) ptrX = ptrY = -1; }, true);

  function pointerOverCard() {
    if (ptrX < 0) return false;
    let el = null;
    try { el = document.elementFromPoint(ptrX, ptrY); } catch (_) {}
    if (!el || !el.closest) return false;
    // The like button floats over the thumbnail on document.body, so without
    // this the preview would be treated as stray while the pointer is on it.
    try {
      return !!(el.closest(PREV_SEL) || el.closest(CARD_SEL) || el.closest(CTL_SEL));
    } catch (_) { return false; }
  }

  // Pointer over this particular card (our buttons count: they belong to the
  // card they are shown on, even when floated onto document.body).
  function pointerIn(card) {
    if (ptrX < 0 || !card) return false;
    let el = null;
    try { el = document.elementFromPoint(ptrX, ptrY); } catch (_) {}
    if (!el) return false;
    if (card.contains(el)) return true;
    return inCtl(el) && likeCard === card;
  }

  // Focus deliberately plays no part: hovering a thumbnail in an unfocused
  // window should still play, with sound. What must hold is that the video
  // is really on screen under the pointer — and it is: document.hidden
  // covers a background tab, and Chrome/Brave also report a window that is
  // fully covered by another app as hidden (native occlusion tracking),
  // while the pointer being over the thumbnail means that spot is on top.
  //
  // A preview that lives inside a card (the sidebar player) belongs to that
  // card alone. "Pointer over any card" let an old one play on, with sound,
  // while the pointer was already on the next thumbnail. YouTube's shared
  // home-page preview is not inside any card, so it keeps the broad rule.
  function previewAllowedFor(v) {
    if (document.hidden) return false;
    let own = null;
    try { own = v.closest(CARD_SEL); } catch (_) {}
    return own ? pointerIn(own) : pointerOverCard();
  }

  // Silence is element-level only: muting through the player API would be
  // saved by YouTube and handed to the watch page (the "starts muted" bug).
  function mutePreview(v) {
    try { if (!origMuted.get.call(v)) origMuted.set.call(v, true); } catch (_) {}
  }

  // Pause first and keep the frame. stopVideo() is YouTube's real teardown
  // but it unloads the video, which leaves a black tile reading -0:01 if the
  // preview is still on screen — so it is the last resort, not the default.
  function isPlaying(v) {
    try { return !v.paused && !v.ended; } catch (_) { return false; }
  }

  function stopPreview(v, attempt) {
    const mp = playerOf(v);
    mutePreview(v);
    try {
      if (attempt >= 3 && mp && typeof mp.stopVideo === 'function') mp.stopVideo();
      else if (mp && typeof mp.pauseVideo === 'function')           mp.pauseVideo();
      else v.pause();
    } catch (_) {
      try { v.pause(); } catch (__) {}
    }
  }

  function stopAllPreviews() {
    document.querySelectorAll(PREV_VIDEO_SEL).forEach(v => {
      if (v instanceof HTMLMediaElement && !v.paused) stopPreview(v, 1);
    });
  }

  // A hidden tab cannot be hovered, so stopping is safe and invisible there.
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopAllPreviews(); });
  window.addEventListener('pagehide', stopAllPreviews);
  // Nothing is done on window blur: alt-tabbing away while the pointer rests
  // on a thumbnail leaves the preview visible on screen, so it keeps playing
  // with sound. Moving the pointer off it, hiding the tab or covering the
  // window all still stop it through the rules above.

  // ── Audio patches ─────────────────────────────────────────────────────────
  Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
    get() { return origMuted.get.call(this); },
    set(val) {
      if (inPrev(this)) {
        if (val) {
          if (!previewAllowedFor(this) || !isPlaying(this)) {
            // Two reasons to let YouTube's mute stand:
            //  • not allowed (unfocused / hidden / pointer elsewhere) —
            //    unmuting here and re-muting a moment later is what made
            //    unfocused hovers blurt out ~1s of sound; and
            //  • not playing yet — Chrome only permits autoplay while muted,
            //    so unmuting before the preview rolls gets its play() call
            //    rejected and the preview never starts at all. It is unmuted
            //    by the poll below the moment it is actually playing.
            origMuted.set.call(this, true);
          } else {
            // YouTube auto-muting → block synchronously (never oscillate)
            const vid = this;
            origMuted.set.call(vid, false);
            if (origVolume.get.call(vid) < 0.01) origVolume.set.call(vid, DEFAULT_VOLUME);
            // Put YouTube's own player state back in sync afterwards
            setTimeout(() => syncMuteButton(vid), 0);
          }
        } else {
          origMuted.set.call(this, false);
        }
        return;
      }
      origMuted.set.call(this, val);
    }, configurable: true,
  });

  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    get() { return origVolume.get.call(this); },
    set(val) {
      if (val < 0.01 && inPrev(this) && previewAllowedFor(this)) return;
      origVolume.set.call(this, val);
    }, configurable: true,
  });

  Element.prototype.setAttribute = function (n, v) {
    if (n === 'muted' && this instanceof HTMLVideoElement && inPrev(this) &&
        previewAllowedFor(this) && isPlaying(this)) return;
    return origSetAttr.call(this, n, v);
  };

  // Polling backstop: re-enforces unmute + hard 1× for music previews.
  // Each element is handled in its own try/catch: on watch pages the
  // selector can match a <video> that is not a native media element (the
  // native getter throws "Illegal invocation"), and one bad element must
  // not abort the whole poll or flood the extension's error log.
  let pollWarned = false;
  setInterval(() => {
    document.querySelectorAll(PREV_VIDEO_SEL).forEach(v => {
      if (!(v instanceof HTMLMediaElement)) return;
      try {
        const playing = !v.paused && !v.ended;
        const allowed = playing && previewAllowedFor(v);
        // Re-evaluate music status each cycle (self-corrects if play fired
        // before the overlay was laid out) and lock music previews to 1×.
        if (playing) {
          v.__bennMusic = isMusicVideo(v);
          if (v.__bennMusic && v.playbackRate !== 1) v.playbackRate = 1;
        }
        // Not allowed to be audible → silence it at once (no grace: this is
        // the sound the user should never hear), and stop it once it is clear
        // the preview is genuinely stray rather than still starting up.
        if (playing && !allowed) {
          mutePreview(v);
          if (!v.__bennStrayAt) v.__bennStrayAt = Date.now();
          if (Date.now() - v.__bennStrayAt >= STRAY_GRACE_MS) {
            v.__bennStops = (v.__bennStops || 0) + 1;
            // Retry a few times only; muted already, so no need to hammer.
            if (v.__bennStops <= 5) stopPreview(v, v.__bennStops);
          }
          return;
        }
        v.__bennStrayAt = 0;

        if (!playing) {
          // Nothing to do for a preview that is not rolling yet — in
          // particular, do not unmute it: browsers only allow autoplay while
          // muted, so unmuting here gets YouTube's play() rejected and the
          // preview never starts. Nor start it ourselves: doing that preempts
          // YouTube's own startup, which plays the audio while the preview
          // surface is still hidden — sound over a frozen thumbnail.
          return;
        }

        v.__bennStops = 0;
        enforceCaptions(v);
        let flipped = false;
        if (origMuted.get.call(v)) { origMuted.set.call(v, false); flipped = true; }
        if (origVolume.get.call(v) < 0.01) origVolume.set.call(v, DEFAULT_VOLUME);
        if (flipped) syncMuteButton(v);
      } catch (err) {
        if (!pollWarned) {
          pollWarned = true;
          console.warn('[Benn YT Tools] preview poll: skipping element', v, err);
        }
      }
    });
  }, POLL_MS);

  // ── Default preview playback speed ───────────────────────────────────────
  document.addEventListener('play', e => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !inPrev(v)) return;
    v.__bennMusic = isMusicVideo(v);
    v.playbackRate = v.__bennMusic ? 1 : previewSpeed;
  }, true);

  // ── Wheel shortcuts ───────────────────────────────────────────────────────
  function findPreviewVideo(e) {
    const path = e.composedPath ? e.composedPath() : [];
    if (sbp && path.indexOf(sbp.card) !== -1) { const v = sidebarVideo(); if (v) return v; }
    for (const el of path) if (el && el.tagName === 'VIDEO') return el;
    for (const el of path) {
      if (el && el.querySelector) { const v = el.querySelector('video'); if (v) return v; }
    }
    for (const v of document.querySelectorAll(PREV_VIDEO_SEL)) {
      if (!v.paused && !v.ended && v.readyState >= 2) return v;
    }
    for (const v of document.querySelectorAll('video')) {
      if (!v.paused && !v.ended && v.readyState >= 2 && v.duration) return v;
    }
    return null;
  }

  let flashEl = null, flashTimer = null;
  function flash(text, x, y) {
    if (!document.body) return;
    if (!flashEl) {
      flashEl = document.createElement('div');
      flashEl.setAttribute('style',
        'position:fixed;top:0;left:0;transform:translate(-50%,-50%);' +
        'background:rgba(0,0,0,0.82);color:#fff;padding:10px 20px;border-radius:10px;' +
        'font:700 22px Roboto,Arial,sans-serif;z-index:2147483647;pointer-events:none;' +
        'transition:opacity 0.25s;opacity:0');
      document.body.appendChild(flashEl);
    }
    flashEl.style.top  = (y || window.innerHeight / 2) + 'px';
    flashEl.style.left = (x || window.innerWidth  / 2) + 'px';
    flashEl.textContent = text;
    flashEl.style.opacity = '1';
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { if (flashEl) flashEl.style.opacity = '0'; }, 600);
  }

  function onWheel(e) {
    if (!e.shiftKey) return;
    const v = findPreviewVideo(e);
    if (!v) return;
    e.preventDefault();
    e.stopPropagation();
    const up = e.deltaY < 0;
    if (e.altKey) {
      v.currentTime = Math.max(0, Math.min(v.duration || Infinity,
        v.currentTime + (up ? scrubStep : -scrubStep)));
      flash((up ? '+' : '−') + scrubStep + 's', e.clientX, e.clientY);
    } else {
      // Music previews are locked at 1× — speed wheel is ignored entirely.
      if (isMusicVideo(v)) { v.playbackRate = 1; return; }
      const newRate = Math.max(0.1,
        Math.round((v.playbackRate + (up ? speedStep : -speedStep)) * 100) / 100);
      v.playbackRate = newRate;
      flash(newRate.toFixed(2) + '×', e.clientX, e.clientY);
      if (inPrev(v) || v.__bennSidebar) {
        previewSpeed = newRate;
        window.postMessage({ type: '__benn_yt_save__', previewSpeed: newRate }, '*');
      }
    }
  }

  document.addEventListener('wheel', onWheel, { passive: false, capture: true });
  window.addEventListener('wheel',   onWheel, { passive: false, capture: true });

  // The preview's player element. (content.js has its own copy; the two
  // scripts run in different worlds and cannot share functions.)
  function previewPlayer() {
    if (sbp && sbp.shown && sbPlayer) return sbPlayer.mp;    // sidebar preview
    return document.getElementById('inline-preview-player') ||
           document.querySelector('ytd-video-preview .html5-video-player, #video-preview .html5-video-player');
  }

  // ── Keyboard on hover previews ───────────────────────────────────────────
  //   Ctrl (left or right), pressed and released on its own → pause / resume
  //   , / .  while paused → one frame back / forward (as on the watch page)
  // Only the preview under the pointer is affected. Ctrl counts only when no
  // other key, click or wheel happened while it was held, so Ctrl+C, Ctrl+F,
  // Ctrl+click and Ctrl+wheel zoom behave exactly as before. Nothing happens
  // while typing in a text field.
  function isTyping() {
    const a = document.activeElement;
    if (!a) return false;
    if (a.isContentEditable) return true;
    const tag = a.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function hoveredPreviewVideo() {
    if (sbp && sbp.shown && pointerIn(sbp.card)) {
      const v = sidebarVideo();
      if (v) return v;
    }
    if (!pointerOverCard()) return null;
    const mp = previewPlayer();
    const v = mp && mp.querySelector('video');
    return v && v.duration > 0 ? v : null;
  }

  // Frame length from the stream actually playing ("640x360@30 / …" in the
  // player's stats), so 24/25/30/60 fps videos all step one real frame.
  function previewFps(v) {
    const mp = playerOf(v);
    try {
      const st = mp && mp.getStatsForNerds && mp.getStatsForNerds();
      const m  = st && String(st.resolution || '').match(/@(\d+(?:\.\d+)?)/);
      if (m) { const f = parseFloat(m[1]); if (f >= 10 && f <= 120) return f; }
    } catch (_) {}
    return 30;
  }

  function videoCentre(v) {
    const r = v.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }

  function togglePreviewPause(v) {
    const mp = playerOf(v);
    const [x, y] = videoCentre(v);
    try {
      if (v.paused) {
        if (mp && typeof mp.playVideo === 'function') mp.playVideo();
        else { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); }
        flash('\u25B6', x, y);
      } else {
        if (mp && typeof mp.pauseVideo === 'function') mp.pauseVideo();
        else v.pause();
        flash('\u275A\u275A', x, y);
      }
    } catch (_) {}
  }

  function stepPreviewFrame(v, dir) {
    const fps = previewFps(v);
    v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + dir / fps));
    const [x, y] = videoCentre(v);
    flash((dir > 0 ? '+1' : '\u22121') + ' frame', x, y);
  }

  let ctrlHeld = false, ctrlAlone = false;

  window.addEventListener('keydown', e => {
    if (e.key === 'Control') {
      if (!e.repeat) { ctrlHeld = true; ctrlAlone = true; }
      return;
    }
    if (ctrlHeld) ctrlAlone = false;
    if ((e.key === ',' || e.key === '.') && !e.ctrlKey && !e.altKey && !e.metaKey && !isTyping()) {
      const v = hoveredPreviewVideo();
      if (!v || !v.paused) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      stepPreviewFrame(v, e.key === '.' ? 1 : -1);
    }
  }, true);

  window.addEventListener('keyup', e => {
    if (e.key !== 'Control') return;
    const alone = ctrlAlone;
    ctrlHeld = ctrlAlone = false;
    if (!alone || isTyping()) return;
    const v = hoveredPreviewVideo();
    if (v) togglePreviewPause(v);
  }, true);

  for (const t of ['mousedown', 'pointerdown', 'wheel']) {
    window.addEventListener(t, () => { if (ctrlHeld) ctrlAlone = false; }, { capture: true, passive: true });
  }
  window.addEventListener('blur', () => { ctrlHeld = ctrlAlone = false; });

  // ── Like button on thumbnails ────────────────────────────────────────────
  // Likes the hovered video without opening it, by calling the same InnerTube
  // endpoint the watch page uses (/youtubei/v1/like/like). Requests from the
  // page need YouTube's SAPISIDHASH authorisation header — the cookies alone
  // give "You must be signed in to perform this operation".
  //
  // One shared button floating on document.body, positioned over whichever
  // card is hovered: a button injected into the card itself would be clipped
  // by the thumbnail's overflow:hidden. It sits top-LEFT because YouTube puts
  // its own hover controls top-right, the duration badge bottom-right, and
  // our seek bar along the bottom edge.
  //
  // Whether a video is ALREADY liked is not known — YouTube does not put that
  // in the home-page data and asking per card would be a request per
  // thumbnail — so the button starts neutral and tracks what you like here;
  // clicking a liked one again removes the like.

  const LIKE_COLOR = '#3ea6ff';   // YouTube's own accent blue
  const liked   = new Set();      // videoIds liked during this page session
  let likeBtn   = null;
  let ccBtn     = null;
  let likeCard  = null;           // card the button is currently attached to
  let likeBusy  = false;

  function loggedIn() {
    try { return !!(window.ytcfg && ytcfg.get('LOGGED_IN')); } catch (_) { return false; }
  }

  function videoIdOf(card) {
    try {
      const a = card.querySelector('a#thumbnail[href], a[href*="/watch?v="]');
      if (!a) return null;
      return new URL(a.href, location.origin).searchParams.get('v');
    } catch (_) { return null; }
  }

  // Authorization: SAPISIDHASH <ts>_<sha1(ts + " " + SAPISID + " " + origin)>
  async function sapisidHash() {
    const m = document.cookie.match(
      /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID|__Secure-1PAPISID)=([^;]+)/);
    if (!m || !crypto.subtle) return null;
    const ts   = Math.floor(Date.now() / 1000);
    const data = ts + ' ' + decodeURIComponent(m[1]) + ' ' + location.origin;
    const buf  = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(data));
    const hex  = Array.from(new Uint8Array(buf))
                      .map(b => b.toString(16).padStart(2, '0')).join('');
    return 'SAPISIDHASH ' + ts + '_' + hex;
  }

  // NOTE: liking works — a like sent from this button was confirmed landing
  // in the account's Liked videos list. Only reading state back fails:
  // /youtubei/v1/next answers INDIFFERENT for videos that are demonstrably in
  // the account's Liked list — tested against that list in the signed-in
  // browser, with every auth variant (SAPISIDHASH / SAPISID1PHASH /
  // SAPISID3PHASH, with and without the api key, with watch-page context);
  // a browse of the Liked playlist came back generic too. YouTube simply
  // does not hand personalised like state to these calls, so the button
  // starts neutral and only reflects likes made through it in this session.
  async function innertube(path, body) {
    const key     = ytcfg.get('INNERTUBE_API_KEY');
    const context = ytcfg.get('INNERTUBE_CONTEXT');
    if (!key || !context) throw new Error('no InnerTube config');
    const headers = {
      'Content-Type':    'application/json',
      'X-Origin':        location.origin,
      'X-Goog-AuthUser': String(ytcfg.get('SESSION_INDEX') || 0),
    };
    const auth = await sapisidHash();
    if (auth) headers['Authorization'] = auth;
    const pageId = ytcfg.get('DELEGATED_SESSION_ID');
    if (pageId) headers['X-Goog-PageId'] = pageId;
    const res = await fetch('/youtubei/v1/' + path +
                            '?key=' + encodeURIComponent(key) + '&prettyPrint=false',
      { method: 'POST', credentials: 'same-origin', headers,
        body: JSON.stringify(Object.assign({ context }, body)) });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 120));
    return res;
  }

  async function sendLike(videoId, remove) {
    return innertube('like/' + (remove ? 'removelike' : 'like'), { target: { videoId } });
  }

  function thumbIcon(on) {
    // Built with DOM calls, not innerHTML: youtube.com enforces Trusted Types.
    const NS  = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.style.pointerEvents = 'none';
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M18.77,11h-4.23l1.52-4.94C16.38,5.03,15.54,4,14.38,4c-0.58,0-1.14,0.24-1.52,0.65' +
                           'L7,11H3v10h4h1h9.43c1.06,0,1.98-0.67,2.19-1.61l1.34-6C21.23,12.15,20.18,11,18.77,11z');
    path.setAttribute('fill', on ? LIKE_COLOR : '#fff');
    svg.appendChild(path);
    return svg;
  }

  function setLikeIcon(on) {
    if (!likeBtn) return;
    while (likeBtn.firstChild) likeBtn.removeChild(likeBtn.firstChild);
    likeBtn.appendChild(thumbIcon(on));
    likeBtn.style.background = on ? 'rgba(62,166,255,0.18)' : 'rgba(0,0,0,0.65)';
    likeBtn.style.outline    = on ? '1px solid ' + LIKE_COLOR : '1px solid rgba(255,255,255,0.25)';
  }

  // Moving the pointer onto the button used to end the preview: the button
  // sat on document.body, so leaving the thumbnail for it fired mouseout /
  // mouseleave on the card and YouTube ran its teardown. Two defences —
  // mount the button INSIDE the hovered thumbnail (measured: the thumbnail
  // chain is overflow:visible, so nothing is clipped, and z-index keeps it on
  // top), and swallow the leave events whose relatedTarget is the button, for
  // the layouts where YouTube listens on an inner element.
  //
  // Swallowed leaves must be handed back once the pointer moves off the
  // button: otherwise YouTube never learns it left, and that card stays
  // "hovered" for good — its preview or animated thumbnail keeps playing
  // after the pointer is gone (reproduced, v1.8.1). They are replayed during
  // the first out-event from the button, so YouTube still gets the leave
  // before the enter of wherever the pointer went.
  let heldLeaves = [];

  function replayHeldLeaves(e) {
    const held = heldLeaves;
    heldLeaves = [];
    const to = e.relatedTarget || null;
    for (const { type, target } of held) {
      if (!target.isConnected) continue;
      if (to && to.nodeType === 1 && target.contains(to)) continue;   // back inside it
      const out  = type.endsWith('out');
      const init = { bubbles: out, cancelable: out, composed: true, view: window,
                     relatedTarget: to, clientX: e.clientX, clientY: e.clientY,
                     screenX: e.screenX, screenY: e.screenY };
      try {
        target.dispatchEvent(type.startsWith('pointer')
          ? new PointerEvent(type, Object.assign({ pointerId: e.pointerId || 1,
              pointerType: e.pointerType || 'mouse', isPrimary: true }, init))
          : new MouseEvent(type, init));
      } catch (_) {}
    }
  }

  function inCtl(n) {
    try { return !!(n && n.closest && n.closest(CTL_SEL)); } catch (_) { return false; }
  }

  for (const type of ['mouseout', 'mouseleave', 'pointerout', 'pointerleave']) {
    document.addEventListener(type, e => {
      if (!e.isTrusted) return;                    // our own replays pass through
      const fromCtl = inCtl(e.target);
      if (inCtl(e.relatedTarget)) {
        e.stopPropagation();
        if (!fromCtl && !heldLeaves.some(h => h.type === type && h.target === e.target))
          heldLeaves.push({ type, target: e.target });
      } else if (fromCtl && heldLeaves.length && type.endsWith('out')) {
        replayHeldLeaves(e);
      }
    }, true);
  }

  function ensureLikeBtn() {
    if (likeBtn) return likeBtn;
    if (!document.body) return null;
    likeBtn = document.createElement('div');
    likeBtn.id = LIKE_ID;
    likeBtn.setAttribute('role', 'button');
    likeBtn.setAttribute('title', 'Like this video (Benn YT Tools)');
    likeBtn.setAttribute('style',
      'position:fixed;z-index:2147483647;display:none;align-items:center;justify-content:center;' +
      'width:30px;height:30px;border-radius:50%;cursor:pointer;' +
      'background:rgba(0,0,0,0.65);outline:1px solid rgba(255,255,255,0.25);' +
      'transition:transform 0.1s,background 0.1s');
    likeBtn.addEventListener('mouseenter', () => { likeBtn.style.transform = 'scale(1.12)'; });
    likeBtn.addEventListener('mouseleave', () => { likeBtn.style.transform = 'none'; });
    // Capture phase + preventDefault: never let the click reach the card link.
    likeBtn.addEventListener('click', onLikeClick, true);
    likeBtn.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); }, true);
    setLikeIcon(false);
    document.body.appendChild(likeBtn);
    return likeBtn;
  }

  async function onLikeClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (likeBusy || !likeCard) return;
    const id = videoIdOf(likeCard);
    if (!id) { flash('No video id'); return; }

    const remove = liked.has(id);
    likeBusy = true;
    likeBtn.style.opacity = '0.5';
    const r = likeBtn.getBoundingClientRect();
    try {
      await sendLike(id, remove);
      if (remove) liked.delete(id); else liked.add(id);
      setLikeIcon(!remove);
      flash(remove ? 'Like removed' : 'Liked', r.left + r.width / 2, r.top - 18);
    } catch (err) {
      setLikeIcon(false);
      flash('Like failed', r.left + r.width / 2, r.top - 18);
      console.warn('[Benn YT Tools] like failed:', err);
    }
    likeBtn.style.opacity = '1';
    likeBusy = false;
  }

  function positionLikeBtn(card) {
    const btn = ensureLikeBtn();
    if (!btn) return;
    const thumb = card.querySelector('ytd-thumbnail, yt-thumbnail-view-model, a#thumbnail') || card;
    const r = thumb.getBoundingClientRect();
    if (!r.width || !r.height) { btn.style.display = 'none'; return; }

    // Host them in the thumbnail (so the pointer never leaves the card as far
    // as YouTube is concerned), positioned relative to that host.
    const host = thumb;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const hr = host.getBoundingClientRect();
    const top  = r.top  - hr.top  + 8;
    const left = r.left - hr.left + 8;

    if (btn.parentElement !== host) host.appendChild(btn);
    btn.style.position = 'absolute';
    btn.style.top      = top + 'px';
    btn.style.left     = left + 'px';
    btn.style.display  = 'flex';

    const cc = ensureCcBtn();
    if (cc) {
      if (cc.parentElement !== host) host.appendChild(cc);
      setCcIcon(captionsOn);
      cc.style.position = 'absolute';
      cc.style.top      = top + 'px';
      cc.style.left     = (left + 36) + 'px';
      cc.style.display  = 'flex';
    }

    // If a layout does clip it after all, fall back to floating on the body.
    const br = btn.getBoundingClientRect();
    let topEl = null;
    try { topEl = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2); } catch (_) {}
    if (topEl && !btn.contains(topEl) && topEl !== btn) {
      document.body.appendChild(btn);
      btn.style.position = 'fixed';
      btn.style.top      = (r.top + 8) + 'px';
      btn.style.left     = (r.left + 8) + 'px';
      if (cc) {
        document.body.appendChild(cc);
        cc.style.position = 'fixed';
        cc.style.top      = (r.top + 8) + 'px';
        cc.style.left     = (r.left + 44) + 'px';
      }
    }
  }

  function hideLikeBtn() {
    if (likeBtn) likeBtn.style.display = 'none';
    if (ccBtn)   ccBtn.style.display   = 'none';
    likeCard = null;
  }

  function cardFromEvent(e) {
    const path = e.composedPath ? e.composedPath() : [];
    for (const el of path) {
      try { if (el.matches && el.matches(CARD_SEL)) return el; } catch (_) {}
    }
    return null;
  }

  document.addEventListener('mouseover', e => {
    if (!loggedIn()) return;
    const card = cardFromEvent(e);
    if (!card) return;
    if (card !== likeCard) {
      likeCard = card;
      const id = videoIdOf(card);
      setLikeIcon(!!id && liked.has(id));
    }
    positionLikeBtn(card);
  }, true);

  // Keep it glued to the card while scrolling, and take it away once the
  // pointer is neither on the card nor on the button itself.
  // ── Captions toggle on thumbnails ────────────────────────────────────────
  // YouTube emptied the inline preview controls (the container is still
  // rendered, but with no mute and no CC button in it), so previews lost
  // captions entirely. The player API is untouched though — verified on the
  // live player: loadModule('captions'), toggleSubtitles(), isSubtitlesOn()
  // and getOption/setOption('captions', …) all still work. So we drive it
  // ourselves, and remember the choice for every later preview.

  function captionsAreOn(mp) {
    try { return !!(mp && mp.isSubtitlesOn && mp.isSubtitlesOn()); } catch (_) { return false; }
  }

  // Turning captions ON also flips YouTube's own "subtitles" preference, so
  // every later preview comes back with captions whatever our button says.
  // OFF therefore has to be enforced too — clearing the track is YouTube's
  // documented way of switching them off — and the poll re-applies the
  // chosen state to each preview, which is what makes the button a toggle
  // rather than a one-way switch.
  // Only load the module when it is not already there: calling loadModule on
  // a player that has captions loaded resets them (measured — it switched a
  // live caption track back off), which would fight our own enforcement.
  function captionsModuleReady(mp) {
    try {
      const o = mp.getOptions && mp.getOptions();
      return !!(o && o.indexOf('captions') !== -1);
    } catch (_) { return false; }
  }

  function applyCaptions(mp, on) {
    if (!mp) return;
    try {
      if (on) {
        if (!captionsModuleReady(mp) && mp.loadModule) mp.loadModule('captions');
        if (!captionsAreOn(mp)) {
          if (mp.toggleSubtitlesOn)   mp.toggleSubtitlesOn();
          else if (mp.toggleSubtitles) mp.toggleSubtitles();
        }
      } else {
        if (mp.setOption) mp.setOption('captions', 'track', {});
        if (captionsAreOn(mp) && mp.toggleSubtitles) mp.toggleSubtitles();
      }
    } catch (_) {}
  }

  // Keep every playing preview on the chosen setting (throttled per player).
  function enforceCaptions(v) {
    const mp = playerOf(v);
    if (!mp || !mp.isSubtitlesOn) return;
    if (captionsAreOn(mp) === captionsOn) { v.__bennCcAt = 0; return; }
    const now = Date.now();
    if (v.__bennCcAt && now - v.__bennCcAt < 700) return;
    v.__bennCcAt = now;
    applyCaptions(mp, captionsOn);
  }

  function setCcIcon(on) {
    if (!ccBtn) return;
    ccBtn.style.color      = on ? '#000' : '#fff';
    ccBtn.style.background = on ? LIKE_COLOR : 'rgba(0,0,0,0.65)';
    ccBtn.style.outline    = '1px solid ' + (on ? LIKE_COLOR : 'rgba(255,255,255,0.25)');
  }

  function setCaptionsChoice(on) {
    captionsOn    = on;
    captionsSetAt = Date.now();
    setCcIcon(on);
    window.postMessage({ type: '__benn_yt_save__', captionsOn: on }, '*');
  }

  function onCcClick(e) {
    e.preventDefault();
    e.stopPropagation();
    setCaptionsChoice(!captionsOn);
    // Apply to every preview player present, not just the active one, so a
    // second preview cannot come back with the old setting.
    document.querySelectorAll(PREV_PLAYER_SEL).forEach(mp => {
      applyCaptions(mp, captionsOn);
      if (mp.querySelector) { const v = mp.querySelector('video'); if (v) v.__bennCcAt = 0; }
    });
    // Captions can take a moment to attach after the module loads.
    setTimeout(() => applyCaptions(previewPlayer(), captionsOn), 600);
    const r = ccBtn.getBoundingClientRect();
    flash(captionsOn ? 'Captions on' : 'Captions off', r.left + r.width / 2, r.top - 18);
  }

  function ensureCcBtn() {
    if (ccBtn) return ccBtn;
    if (!document.body) return null;
    ccBtn = document.createElement('div');
    ccBtn.id = CC_ID;
    ccBtn.setAttribute('role', 'button');
    ccBtn.setAttribute('title', 'Subtitles/CC on previews (Benn YT Tools)');
    ccBtn.textContent = 'CC';
    ccBtn.setAttribute('style',
      'position:absolute;z-index:2147483647;display:none;align-items:center;justify-content:center;' +
      'width:30px;height:30px;border-radius:50%;cursor:pointer;' +
      'font:700 11px Roboto,Arial,sans-serif;letter-spacing:0.5px;' +
      'background:rgba(0,0,0,0.65);outline:1px solid rgba(255,255,255,0.25);' +
      'transition:transform 0.1s,background 0.1s');
    ccBtn.addEventListener('mouseenter', () => { ccBtn.style.transform = 'scale(1.12)'; });
    ccBtn.addEventListener('mouseleave', () => { ccBtn.style.transform = 'none'; });
    ccBtn.addEventListener('click', onCcClick, true);
    ccBtn.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); }, true);
    setCcIcon(captionsOn);
    document.body.appendChild(ccBtn);
    return ccBtn;
  }

  // Every preview that starts inherits the remembered choice, in both
  // directions (the poll keeps it there if YouTube changes its mind later).
  document.addEventListener('play', e => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !inPrev(v)) return;
    const mp = playerOf(v);
    applyCaptions(mp, captionsOn);
    setTimeout(() => applyCaptions(mp, captionsOn), 600);
  }, true);

  setInterval(() => {
    if (!likeCard || !likeBtn || likeBtn.style.display === 'none') return;
    if (!likeCard.isConnected) { hideLikeBtn(); return; }
    let over = false;
    if (ptrX >= 0) {
      try {
        const el = document.elementFromPoint(ptrX, ptrY);
        over = !!(el && el.closest &&
                 (el.closest(CTL_SEL) || (likeCard.contains(el) || el.closest(PREV_SEL))));
      } catch (_) {}
    }
    if (over) positionLikeBtn(likeCard); else hideLikeBtn();
  }, POLL_MS);

  // ── Own playlists: shuffle and loop on by default ────────────────────────
  // When a playlist YOU can edit is playing (YouTube's own isEditable flag on
  // the playlist panel — true for every playlist you created, absent for
  // other people's playlists, mixes, Watch later and Liked videos), shuffle
  // and "loop playlist" are switched on. YouTube resets loop to off on every
  // new video in the playlist, so the state is re-applied on each one.
  //
  // Your own clicks win: once you click shuffle or loop yourself in a
  // playlist, that toggle is left alone for that playlist until the page is
  // reloaded (the CC lesson — an enforcing loop must not undo the user).
  // Our own clicks are told apart with a flag, not isTrusted: a script's
  // button.click() was measured arriving as isTrusted === true.
  //
  // Buttons are found by structure, never by their (translated) labels:
  // loop is ytd-playlist-loop-button-renderer with currentState
  // NONE → ALL → ONE; shuffle is the panel toggle whose icon is SHUFFLE.
  // The same panel also holds Like/Dislike toggles — never match those.
  const PL_EXCLUDE = { WL: 1, LL: 1 };
  const plPrefs = new Map();   // playlistId → what we know for this page
  let plSelfClick = false;     // true while WE are clicking (dispatch is sync)

  function plClick(b) {
    plSelfClick = true;
    try { b.click(); } finally { plSelfClick = false; }
  }

  function plParam(name) {
    try { return new URLSearchParams(location.search).get(name); } catch (_) { return null; }
  }

  function plState(id) {
    let s = plPrefs.get(id);
    if (!s) {
      s = { userShuffle: false, userLoop: false, lastClick: 0, clicks: 0, clicksFor: null };
      plPrefs.set(id, s);
    }
    return s;
  }

  function ownPlaylistPanel(id) {
    for (const p of document.querySelectorAll('ytd-playlist-panel-renderer')) {
      const d = p.data;
      if (d && d.playlistId === id) return (d.isEditable === true && !d.isInfinite) ? p : null;
    }
    return null;
  }

  function isShuffleToggle(el) {
    const d = el && el.data;
    return !!(d && d.defaultIcon && d.defaultIcon.iconType === 'SHUFFLE');
  }

  function plShuffleButton(panel) {
    for (const t of panel.querySelectorAll('ytd-toggle-button-renderer')) {
      if (isShuffleToggle(t)) return t.querySelector('button');
    }
    return null;
  }

  setInterval(() => {
    if (location.pathname !== '/watch') return;
    const id = plParam('list');
    if (!id || PL_EXCLUDE[id]) return;
    const panel = ownPlaylistPanel(id);
    if (!panel) return;

    const st  = plState(id);
    const now = Date.now();
    if (now - st.lastClick < 800) return;            // let the last click settle
    const vid = plParam('v');
    if (st.clicksFor !== vid) { st.clicksFor = vid; st.clicks = 0; }
    if (st.clicks >= 4) return;                      // never click endlessly

    if (!st.userShuffle) {
      const b = plShuffleButton(panel);
      if (b && b.getAttribute('aria-pressed') === 'false') {
        plClick(b); st.lastClick = now; st.clicks++;
        return;
      }
    }
    if (!st.userLoop) {
      const lr = panel.querySelector('ytd-playlist-loop-button-renderer');
      const b  = lr && lr.querySelector('button');
      if (b && lr.currentState && lr.currentState !== 'PLAYLIST_LOOP_STATE_ALL') {
        plClick(b); st.lastClick = now; st.clicks++;
      }
    }
  }, 500);

  document.addEventListener('click', e => {
    if (plSelfClick || !e.isTrusted) return;
    const id = plParam('list');
    if (!id) return;
    const path = e.composedPath ? e.composedPath() : [];
    for (const el of path) {
      if (el.tagName === 'YTD-PLAYLIST-LOOP-BUTTON-RENDERER') { plState(id).userLoop = true; return; }
      if (el.tagName === 'YTD-TOGGLE-BUTTON-RENDERER' && isShuffleToggle(el)) { plState(id).userShuffle = true; return; }
    }
  }, true);

  // ── Hover previews in the watch-page sidebar ─────────────────────────────
  // YouTube does not preview the cards in the watch-page sidebar, and making
  // its own preview work there was abandoned (TROUBLESHOOTING.md, Dead ends).
  // An <iframe> embed does not work either: YouTube refuses every embed whose
  // parent page is youtube.com (error 152-4, also on youtube-nocookie.com).
  //
  // So the extension builds a player of its own with YouTube's player factory
  // (yt.player.Application.create) and the page's inline-preview player
  // config — the same kind of player YouTube uses for home-page previews,
  // living in this page. One player is made on the first hover and reused:
  // hovering a sidebar card for a moment moves it into that card's thumbnail
  // and loads the video.
  //
  // Its wrapper is part of PREV_SEL, so everything written for home-page
  // previews applies to it too: sound on once playing, the preview speed,
  // Shift+wheel speed, Shift+Alt+wheel scrub, Ctrl pause, , . frame steps,
  // captions, and stopping when the tab is hidden or the card is clicked.
  // The player and its wrapper ignore the pointer (pointer-events:none), so a
  // click lands on the card's own link and opens the video as usual, and
  // YouTube's own thumbnail elements keep receiving every enter/leave event.
  //
  // It plays in 360p (plenty for a thumbnail, and it starts faster), and the
  // video you are watching is paused while you hover a sidebar card, then
  // resumes when you stop hovering.
  //
  // It stays invisible until it plays, so the thumbnail is never replaced by
  // a black loading box. It is stopped and taken out when the pointer leaves
  // the card, the tab is hidden or the page navigates, and after 6 s without
  // playback.
  const SBP_ID       = '__byt_sbprev__';
  const SBP_DELAY_MS = 350;
  const SIDEBAR_SEL  = '#secondary, ytd-watch-next-secondary-results-renderer';
  let sbPlayer = null;             // { wrap, mp, video } — made once, reused
  let sbp = null;                  // the running preview
  let sbpPending = null, sbpTimer = 0;

  function sidebarCardFromEvent(e) {
    if (location.pathname !== '/watch') return null;
    const path = e.composedPath ? e.composedPath() : [];
    for (const el of path) {
      try {
        if (el.matches && el.matches('yt-lockup-view-model, ytd-compact-video-renderer') &&
            el.closest(SIDEBAR_SEL)) return el;
      } catch (_) {}
    }
    return null;
  }

  function makeSidebarPlayer(host) {
    let base = null, app = null;
    try {
      const cfgs = window.ytcfg && window.ytcfg.get('WEB_PLAYER_CONTEXT_CONFIGS');
      base = cfgs && cfgs.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_INLINE_PREVIEW;
      app  = window.yt && window.yt.player && window.yt.player.Application;
    } catch (_) {}
    if (!base || !app || typeof app.create !== 'function') return null;
    const wrap = document.createElement('div');
    wrap.id = SBP_ID;
    wrap.setAttribute('style',
      'position:absolute;inset:0;z-index:1000;overflow:hidden;border-radius:inherit;' +
      'background:#000;opacity:0;transition:opacity 0.2s;pointer-events:none');
    host.appendChild(wrap);
    try {
      app.create(wrap, { args: {}, attrs: { id: '__byt_sbplayer__' } },
                 Object.assign({}, base, { rootElementId: '__byt_sbplayer__' }));
    } catch (_) { wrap.remove(); return null; }
    const mp = wrap.querySelector('.html5-video-player');
    const video = mp && mp.querySelector('video');
    if (!mp || !video || typeof mp.loadVideoById !== 'function') { wrap.remove(); return null; }
    mp.style.pointerEvents = 'none';
    video.__bennSidebar = true;
    return { wrap, mp, video };
  }

  // ── The main video pauses while a sidebar card is hovered ──
  // Only a video that was playing is paused, and only one we paused is
  // resumed. The resume waits a moment so gliding from one sidebar card to
  // the next does not let the main video blurt out sound in between. Leaving
  // the page, hiding the tab or clicking through to a video never resumes.
  let mainPausedByUs = false, mainResumeTimer = 0;

  function mainPlayerVideo() {
    const mp = document.getElementById('movie_player');
    const v  = mp && mp.querySelector('video');
    return v ? { mp, v } : null;
  }

  function pauseMainForPreview() {
    clearTimeout(mainResumeTimer);
    const m = mainPlayerVideo();
    if (!m || m.v.paused || m.v.ended) return;
    try { m.mp.pauseVideo(); } catch (_) { try { m.v.pause(); } catch (__) {} }
    mainPausedByUs = true;
  }

  function resumeMainAfterPreview() {
    clearTimeout(mainResumeTimer);
    if (!mainPausedByUs) return;
    mainResumeTimer = setTimeout(() => {
      if (sbp || sbpPending) return;           // already on another card
      mainPausedByUs = false;
      if (document.hidden || location.pathname !== '/watch') return;
      const m = mainPlayerVideo();
      if (m && m.v.paused) {
        try { m.mp.playVideo(); }
        catch (_) { try { const pr = m.v.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (__) {} }
      }
    }, 400);
  }

  function forgetMainPause() {
    clearTimeout(mainResumeTimer);
    mainPausedByUs = false;
  }

  // 360p. setPlaybackQualityRange also saves the choice as YouTube's quality
  // preference (localStorage yt-player-quality, read by the main player too:
  // measured, it went from 720 to 360), so the saved value is put back at
  // once. It has to come after loadVideoById: every load re-reads that
  // preference. If storage cannot be read, the cap is skipped.
  function capSidebarQuality(mp) {
    const K = 'yt-player-quality';
    let saved;
    try { saved = localStorage.getItem(K); } catch (_) { return; }
    try { mp.setPlaybackQualityRange('medium', 'medium'); } catch (_) {}
    try {
      if (saved === null) localStorage.removeItem(K);
      else localStorage.setItem(K, saved);
    } catch (_) {}
  }

  // The player's current <video>, looked up rather than remembered.
  function sidebarVideo() {
    return sbPlayer ? (sbPlayer.mp.querySelector('video') || sbPlayer.video) : null;
  }

  // Stop the player and take it out of the thumbnail. A detached <video>
  // keeps playing unless paused, hence the pause on every one in the player.
  // The wrapper is detached a moment later, never synchronously: this often
  // runs inside the mouseout of the pointer leaving the card, and pulling that
  // event's target out of the page right then makes Chrome skip mouseleave on
  // every ancestor (reproduced, v1.8.1). YouTube then never learned the
  // pointer had left, and that card's animated thumbnail kept playing.
  function haltSidebarPlayer() {
    const { mp, wrap } = sbPlayer;
    try { mp.mute(); mp.stopVideo(); } catch (_) {}
    for (const v of mp.querySelectorAll('video')) { try { v.pause(); } catch (_) {} }
    wrap.style.opacity = '0';
    setTimeout(() => { if (!sbp && wrap.isConnected) wrap.remove(); }, 0);
  }

  function stopSidebarPreview(resume = true) {
    clearTimeout(sbpTimer);
    sbpPending = null;
    if (resume) resumeMainAfterPreview(); else forgetMainPause();
    const was = sbp;
    sbp = null;
    if (sbPlayer && (was || sbPlayer.wrap.isConnected)) haltSidebarPlayer();
  }

  function startSidebarPreview(card) {
    stopSidebarPreview();
    const id   = videoIdOf(card);
    const host = card.querySelector('yt-thumbnail-view-model, ytd-thumbnail');
    if (!id || !host) return;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    if (sbPlayer) host.appendChild(sbPlayer.wrap);
    else if (!(sbPlayer = makeSidebarPlayer(host))) return;
    pauseMainForPreview();
    sbp = { card, wrap: sbPlayer.wrap, shown: false, startedAt: Date.now() };
    try {
      sbPlayer.mp.mute();                  // browsers only autoplay muted
      sbPlayer.mp.loadVideoById({ videoId: id, startSeconds: 0 });
    } catch (_) { stopSidebarPreview(); return; }
    capSidebarQuality(sbPlayer.mp);
  }

  setInterval(() => {
    if (!sbp) return;
    if (document.hidden || location.pathname !== '/watch') { stopSidebarPreview(false); return; }
    // The pointer decides, not only the mouseout: a preview must end once the
    // pointer is off its card even if that event never came.
    if (!sbp.wrap.isConnected || !pointerIn(sbp.card)) { stopSidebarPreview(); return; }
    const v = sidebarVideo();
    if (!v) return;
    const rolling = !v.paused && !v.ended && v.currentTime > 0;
    if (!sbp.shown) {
      if (!rolling) {
        if (Date.now() - sbp.startedAt > 6000) stopSidebarPreview();   // never started
        return;
      }
      sbp.shown = true;
      sbp.wrap.style.opacity = '1';
    }
    // The player keeps its own speed (1×) and pushes it back onto the video
    // from time to time, which undid Shift+wheel (1.1× → back to 1×). The
    // wheel saves the new speed as previewSpeed, so hold the video to that.
    // Music stays at 1×, like the guard poll above wants. Not through the
    // player's setPlaybackRate: that may be saved as a preference, the way
    // its quality call is.
    const want = v.__bennMusic ? 1 : previewSpeed;
    if (Math.abs(v.playbackRate - want) > 0.001) v.playbackRate = want;
    if (rolling) {
      // The player too, not just the element: a player that still believes it
      // is muted re-mutes the element on its next state change.
      try { if (sbPlayer.mp.isMuted()) sbPlayer.mp.unMute(); } catch (_) {}
      if (origMuted.get.call(v)) origMuted.set.call(v, false);
      if (origVolume.get.call(v) < 0.01) origVolume.set.call(v, DEFAULT_VOLUME);
    }
  }, 150);

  document.addEventListener('mouseover', e => {
    const card = sidebarCardFromEvent(e);
    if (!card) return;
    if ((sbp && sbp.card === card) || sbpPending === card) return;
    stopSidebarPreview();
    sbpPending = card;
    sbpTimer = setTimeout(() => {
      if (sbpPending !== card) return;
      sbpPending = null;
      if (pointerIn(card)) startSidebarPreview(card);
    }, SBP_DELAY_MS);
  }, true);

  document.addEventListener('mouseout', e => {
    const card = sbp ? sbp.card : sbpPending;
    if (!card) return;
    const to = e.relatedTarget;
    if (to && card.contains(to)) return;          // still inside the card
    stopSidebarPreview();
  }, true);

  // Clicking a hovered card opens that video: the old one must stay paused.
  document.addEventListener('click', e => {
    const card = sbp ? sbp.card : sbpPending;
    if (card && e.composedPath && e.composedPath().indexOf(card) !== -1) forgetMainPause();
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopSidebarPreview(false); });
  document.addEventListener('yt-navigate-start', () => stopSidebarPreview(false));
  window.addEventListener('pagehide', () => stopSidebarPreview(false));

})();
