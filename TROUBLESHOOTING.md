# Problem log

Every real problem hit while building Benn YT Tools: what it looked like, what
actually caused it (and how that was established), what fixed it, and what to
remember. Newest first. Version numbers match `manifest.json` and the git
history.

Read this before debugging: most "bugs" here turned out to be YouTube changing
underneath us or two extensions disagreeing, not our code.

- [YouTube changes timeline](#youtube-changes-timeline)
- [Conflicts with other extensions](#conflicts-with-other-extensions)
- [Problems and fixes](#problems-and-fixes)
- [Dead ends](#dead-ends)
- [How to debug this extension](#how-to-debug-this-extension)

---

## YouTube changes timeline

| When | What YouTube changed | Effect on us | Handled in |
| --- | --- | --- | --- |
| by 2026-11-11 | Hover-preview DOM restructured again: `ytd-video-preview` state is now in classes (`ytdVideoPreviewHost/Active/Playing`), the old attributes (`active`, `playing`, `hide-player-controls`) and `#player-controls` / `#player-container-wrapper` are gone | `preview.css`'s `#player-controls` rule no longer matches anything (harmless); diagnostics must not rely on the old names | noted |
| by 2026-11-06 (client 2.20261030) | **Mute and CC buttons are back** on hover previews (top-right, in `yt-inline-player-controls`) | Our caption enforcement undid clicks on YouTube's CC button; our forced sound does the same to its Mute button (left as is: preview sound is always on by choice) | v1.6.1 |
| ~2026-10-08 | Started rendering its own progress bar (`yt-progress-bar` in `#player-controls`) inside hover previews again, and shows those controls itself while a preview plays (`hide-player-controls` is removed during playback) | Gave SponsorBlock a YouTube-owned element to inject into → see the watcher conflict below. Also made the preview bar clickable YouTube UI, which our click rule mistook for "opening the video" | v1.4.2, v1.5.0 |
| ~2026-10 (present by 10-09) | While a preview plays, the preview loader watches the page with a `MutationObserver` (`childList`, `subtree`) and **deactivates** the preview on DOM changes (`deactivate → stopPlayer → cancelPlayback`) | Any extension that edits the DOM near a playing preview can kill it | v1.5.0 |
| ~2026-10 | Newer card element `yt-lockup-view-model` (Liked videos playlist and other surfaces) | Not recognised as a card → previews on it treated as stray, no buttons | v1.4.3 |
| 2026-09-27 | Emptied the inline preview controls: `yt-inline-player-controls` still renders but with **no mute and no CC button** (both existed on 09-22). Player API untouched | Lost captions and mute on previews | v1.3.0 (own CC button), v1.2.1 (sound always on) |
| 2026-09-21 (client 2.20260921) | Rebuilt the inline hover-preview player with `controlsType = 0`: the old `.ytp-progress-bar` is never rendered; replacement `yt-inline-player-controls` / `yt-progress-bar` hidden by `ytd-video-preview[hide-player-controls]`, rendered or not depending on the account | Draggable preview progress bar disappeared | v1.1.0 |

Long-standing YouTube behaviour that shaped the design (not changes, but traps):

- A preview is torn down **only on pointer `mouseleave`** of the card. Park the
  mouse and alt-tab or switch tab, and it plays forever — silently for YouTube
  (its previews are muted), audibly for us.
- Forcing `element.muted = false` leaves the player object believing it is
  muted (`isMuted() === true` while audio plays); that stale state follows you
  to the watch page.
- `stopVideo()` unloads the video and leaves a black tile reading `-0:01` if
  the preview is still on screen.
- `loadModule('captions')` on a player that already has captions **resets**
  them.
- Turning captions on also flips YouTube's own subtitles preference, so "off"
  must be enforced on each new preview.
- Browsers only allow **muted** autoplay: unmuting before playback starts can
  get `play()` rejected.
- youtube.com enforces **Trusted Types** (no `innerHTML` with strings).
- InnerTube from the page: **writes work, reads are not personalised** (see
  Dead ends).
- **Embeds refuse youtube.com as a parent page** (Dec 2026): every
  `youtube.com/embed/…` or `youtube-nocookie.com/embed/…` iframe inside
  youtube.com shows "This video is unavailable, error 152-4" (onError 152).
- The page exposes YouTube's **player factory**,
  `yt.player.Application.create(element, {args:{}, attrs:{id}}, contextConfig)`,
  and the context configs in `ytcfg.get('WEB_PLAYER_CONTEXT_CONFIGS')`,
  including `…_KEVLAR_INLINE_PREVIEW`. A player made this way has the full
  player API (`loadVideoById`, `unMute`, `getStatsForNerds`, …).
- `setPlaybackQualityRange()` **saves** the choice as the account-wide
  quality preference (`localStorage['yt-player-quality']`, which the main
  player reads), and every `loadVideoById` re-reads that preference.

---

## Conflicts with other extensions

The user runs **SponsorBlock 6.1.6** and **Enhancer for YouTube 3.0.19**
alongside this extension.

### SponsorBlock — YouTube kills previews when SponsorBlock edits them (v1.5.0)

- **Symptom:** hover previews on some videos, then on all videos, never
  started. "Nothing while hovering; on leaving, ~100 ms of sound." Same videos
  failed across refreshes and browser restarts.
- **Cause:** YouTube's preview watcher (see timeline) deactivated the preview
  3–4 ms after SponsorBlock added its segment bar (`ul#previewbar`) to
  YouTube's preview progress bar and its category label to
  `.ytp-tooltip-text-wrapper`.
- **How it was established:** pause hooked with stack traces showed the pause
  came from YouTube (`MutationObserver → deactivate → cancelPlayback`), not
  from us; a mutation log showed SponsorBlock's insertion as the last change
  before every cancel; blocking our own elements and forcing 1× speed changed
  nothing; **turning SponsorBlock off fixed it** (user test). Note: SponsorBlock
  inserts its bar even on videos with zero segments.
- **Fix:** `patcher.js` (page world, `document_start`, before YouTube's
  scripts) wraps `MutationObserver` and drops records that only concern
  SponsorBlock's elements or ours before YouTube's callbacks see them.
  SponsorBlock runs in its own isolated world with its own observers, so its
  segments, tooltip and autoskip keep working. Mixed records pass through.
- **Rejected alternatives:** hiding YouTube's preview bar so SponsorBlock falls
  back to ours (did not reliably stop the injection, and loses YouTube's bar);
  disabling SponsorBlock on previews (the user needs autoskip).
- **Remember:** never "fix" this by disabling or hiding SponsorBlock.

### SponsorBlock — segments on our fallback bar (v1.1.1, positive integration)

- SponsorBlock 6.x attaches its overlay to `#video-preview .ytp-progress-bar`
  — the class YouTube's old preview bar carried. When that bar disappeared
  (09-21) SponsorBlock had nowhere to draw. Our fallback bar carries the class
  `ytp-progress-bar` on purpose so SponsorBlock draws segments and the
  highlight marker on it. Keep that class.

### AdBlock — hover previews become audio-only until refresh (v1.7.1)

The user runs **AdBlock 6.52.0** and **Adblock Plus 4.50.0** (same eyeo
engine), plus **Unhook 1.6.9**.

- **Symptom:** after a while every hover preview plays sound but shows
  nothing; a refresh fixes it.
- **Cause (caught live with an auto-capturing recorder):** `div#video-preview`
  — the single host YouTube reuses for *every* hover preview — had an inline
  `display: none !important` and a `picreplacementreplaced` marker, the same
  marker and style AdBlock put on the sponsored feed cards it hides (its
  ad-replacement feature). Everything inside was laid out at full size
  (648 × 364) but not drawn. Zero `stopVideo`/`pauseVideo` from us or YouTube.
  Exactly when the host gets flagged is not known: sponsored cards are hidden
  at page load, so it could not be reproduced on demand.
- **Dead end, dangerous:** un-hiding the host from a script. The ad blocker
  re-hides it on every style change; an instant un-hider (a MutationObserver
  removing the style) and the ad blocker undid each other in an endless
  microtask loop that **froze the tab** — it had to be killed from Brave's task
  manager (Shift+Esc). Never fight another extension's DOM writes with
  synchronous counter-writes.
- **Also measured:** stylesheets declared in the manifest are author origin
  and **lose** to an inline `!important`.
- **Fix:** `background.js` injects `#video-preview { display: block !important }`
  with `chrome.scripting.insertCSS({ origin: 'USER' })`. User-origin
  `!important` outranks any author `!important`, inline included, and it changes
  nothing in the page, so the ad blocker has nothing to react to. Verified:
  with the ad blocker's inline hide in place the host computes to `block`, the
  preview renders 648 × 364 with sound, and zero style mutations followed.
  YouTube itself never hides the host with an inline style (idle host has no
  `style` attribute), so the rule cannot fight YouTube.
- **Alternative for the user:** keeping only one of AdBlock / Adblock Plus
  would likely remove the cause.

### Enhancer for YouTube

- No conflict confirmed. Seen in the DOM (`efyt-*` classes on the player).
  It also manages volume, so it is the first suspect if "video starts muted"
  ever comes back.

---

## Problems and fixes

### v1.8.2 — Shift+wheel speed on sidebar previews snapped back to 1×
- **Symptom:** on a watch-page suggestion, Shift+wheel showed 1.1× and the
  preview went back to 1× (and each try saved a lower preview speed, so the
  user's default had drifted down to about 1.05×).
- **Cause (measured):** the sidebar preview is a full YouTube player with its
  own speed state. After the wheel, the element read 1.1× while
  `getPlaybackRate()` still said 1, and the player pushes its own speed back
  onto the element. Home-page previews never showed this.
- **Fix:** the sidebar preview's 150 ms poll holds the element at
  `previewSpeed` (1× for music, matching the guard poll). The player's
  `setPlaybackRate` was deliberately not used: its quality call proved to
  save an account-wide preference, so this one may too.
- **Also found:** v1.8.1 had been pushed by another session but never pulled
  into the D: checkout Brave loads, so the browser still ran 1.8.0. Always
  fetch and pull before editing.

### v1.8.1 — previews keep playing after the pointer leaves; sometimes no sound
- **Symptom:** previews (home page and sidebar) sometimes kept playing after
  the pointer left, several thumbnails at once, mostly when sweeping quickly
  from one thumbnail to the next. Sometimes a preview had no sound until the
  pointer left and came back.
- **Cause 1 — v1.8.0 regression:** `PREV_SEL + ' video'` qualifies only the
  **last** entry of a selector list. v1.8.0 appended `#__byt_sbprev__` to
  `PREV_SEL`, so `#video-preview video` became plain `#video-preview`. The
  120 ms poll (which unmutes a preview once it plays and stops strays) and
  `stopAllPreviews()` silently stopped seeing YouTube's preview. Sound then
  depended on YouTube happening to re-mute a playing preview, which the
  `muted` setter flips. Found while tracing why a mock preview never got
  unmuted. Fix: `PREV_VIDEO_SEL` / `PREV_PLAYER_SEL`, built per entry.
- **Cause 2 — YouTube never learned the pointer had left (two ways, both
  ours):**
  - The sidebar player's wrapper was removed from the page *inside* the
    `mouseout` of the pointer leaving the card. Removing an out-event's
    target during its dispatch makes Chrome skip `mouseleave` on every
    ancestor (reproduced in Chromium with a minimal page). The card stayed
    "hovered" for YouTube and its animated thumbnail kept playing.
  - The like/CC buttons swallow leave events bound for YouTube's elements
    (v1.2.1, so moving onto a button does not end the preview) and never
    gave them back. Leaving the card from a button left YouTube's element
    "hovered", so its preview stayed active.
  - Fix: the wrapper is `pointer-events: none` and is detached on the next
    task. Swallowed leaves are replayed (same type, same target) during the
    first out-event from our button, unless the pointer went back inside
    that element.
- **Also:** a preview that lives inside a card (the sidebar player) belongs
  to that card only; "pointer over any card" let an old one play on, with
  sound, while the pointer was already on the next thumbnail. The sidebar
  preview now also ends once the pointer is off its card (not only on
  `mouseout`), does not start if the pointer left during the 350 ms delay,
  and looks its `<video>` up instead of caching it. The earlier same-week
  fix (pause the sidebar `<video>` before detaching it) shipped without a
  version bump and is part of 1.8.1.
- **How it was tested:** YouTube is unreachable from Claude's sandbox, so
  with mocks running the real `patcher.js`. A watch page (fake player with
  0.2–0.9 s loads, sidebar cards with YouTube-style enter/leave listeners,
  signed in so the buttons show), swept by a randomized fast pointer:
  before, 2–4 cards left "hovered" per sweep; after, none in 6 sweeps, and
  every long hover audible on the right card. A home-page mock with a shared
  preview overlay: before, leaving a card across the like button left the
  preview playing; after, it is torn down, and moving onto the button still
  keeps it alive. **Not yet confirmed in the real browser.**
- **Remember:** never build a descendant selector by appending to a
  selector list; never detach an element from inside an out-event it is
  the target of (or contains); events withheld from the page must be handed
  back.

### v1.8.0 — feature: hover previews in the watch-page sidebar
- **Why it needed its own player:** YouTube never previews sidebar cards, and
  making its preview work there failed (Dead ends). An `<iframe>` embed
  failed too: error 152-4 on every video, from both embed hosts, because the
  parent page is youtube.com.
- **What works:** one player built with YouTube's own factory and the page's
  inline-preview config (see the timeline facts). It is made on the first
  hover, then moved into whichever sidebar thumbnail is hovered and handed the
  video with `loadVideoById`. It lives in this page, so its `<video>` is
  reachable like any other.
- **Getting all the preview features for free:** its wrapper
  `#__byt_sbprev__` is part of `PREV_SEL` (sound, speed, captions, stray
  guard) and `patcher.js`'s `previewPlayer()` returns it while shown (CC
  button, Ctrl pause). The seek bar in `content.js` uses it through its own
  `previewPlayer()`. The player element has `pointer-events: none`, so a click
  reaches the card's link and wheel events reach our listeners.
- **Quality:** it loaded 720p, once 1080p60. Capped at 360p with
  `setPlaybackQualityRange('medium','medium')` right after each
  `loadVideoById`. That call also overwrote the user's saved quality
  preference (720 → 360) during testing, so the saved value is now put back
  immediately (and was restored by hand).
- **Main video:** paused when a sidebar preview starts, resumed 0.4 s after
  the pointer leaves (the delay avoids a burst of main-video sound when moving
  from one suggestion to the next). Only a video we paused is resumed, and
  never after a click through, a navigation or a hidden tab.
- **Testing traps hit again:** twice the user's tab ran the previous version
  — after reloading the extension, the YouTube tab must be refreshed too. And
  YouTube's own red "watched" bar on a thumbnail looked like our seek bar
  "appearing when the pointer leaves".
- **Still to do:** SponsorBlock segments on sidebar previews (its overlay
  looks for `#video-preview .ytp-progress-bar`).

### v1.7.1 — hover previews audio-only after a while
See Conflicts → AdBlock.

### v1.7.0 — feature: shuffle and loop on by default in your own playlists
- **Ownership:** the playlist panel's `data.isEditable` is `true` for every
  playlist the user created (checked on all 10 of theirs, plus the old `FL`
  favourites), absent for someone else's public playlist, and absent for
  Watch later (`WL`) and Liked videos (`LL`). Mixes are `isInfinite`. `WL` and
  `LL` are also excluded explicitly.
- **Finding the toggles without labels:** loop is
  `ytd-playlist-loop-button-renderer`, whose `currentState` cycles
  `PLAYLIST_LOOP_STATE_NONE → ALL → ONE`; its label names the *next* action
  ("Loop playlist" while off), so labels are useless for state. Shuffle is
  the panel's `ytd-toggle-button-renderer` whose `data.defaultIcon.iconType`
  is `SHUFFLE`, state in `aria-pressed`. The same panel holds **Like and
  Dislike** toggles of the same element type — never match by element alone.
- **YouTube resets loop to off on every new video** in the playlist (shuffle
  survives within the page; both reset on a full reload). Hence a 500 ms
  check that re-applies, with a 4-clicks-per-video cap.
- **`button.click()` from a script arrived with `isTrusted === true`**
  (measured), so the first version mistook its own clicks for the user's and
  stopped enforcing. Own clicks are now marked with a flag set around the
  synchronous `click()`.
- **Respecting the user:** a real click on loop or shuffle stops enforcement
  of that toggle for that playlist until reload. Verified: switching loop to
  "one video" by hand was left alone.
- Testing trap: screenshot coordinates follow the window's current size —
  recompute them from a fresh screenshot, not from an older frame.

### v1.6.1 — impossible to turn captions off on a preview
- **Symptom:** the user could not switch captions off, but it worked when
  Claude tested it. The two were clicking **different buttons**: YouTube had
  put its own CC button back at top-right, next to ours at top-left.
- **Cause (timeline with hooks on the player API):** click on YouTube's button
  → captions off at +34 ms → `toggleSubtitlesOn` from our `enforceCaptions` at
  +85 ms. Our loop keeps previews on the choice stored for *our* button and
  knew nothing about YouTube's. Self-inflicted, exposed by a YouTube change.
- **Fix:** a click on YouTube's CC button sets the same global choice as ours.
  Also, the 100 ms settings re-send from `content.js` is ignored for 1 s after
  a change, so a stale value cannot overwrite a fresh click.
- **Follow-up:** the first report after the fix still said "comes back on right
  after I click", which is exactly the v1.6.0 behaviour. In a freshly loaded
  tab with a recorder running, all 3 of the user's real clicks on YouTube's
  button held on 2 videos. Most likely that first test ran in a tab opened
  before the reload (not proven; the first test was not recorded).
- **Also seen in that log:** with captions off, YouTube turned them back on by
  itself about 1 s into a new preview (its own subtitles preference), and
  `enforceCaptions` switched them off 66 ms later. So the enforcement loop is
  still needed; expect at most a very brief flicker.
- **Lesson:** a loop that enforces a state must treat every control for that
  state as input. When "it works for me but not for the user", check they are
  clicking the same thing: a screenshot showed the second button. And after
  ⟳ on the extension, **refresh open YouTube tabs**: they keep running the old
  page script until then.

### v1.6.0 — feature: Ctrl pause and frame step on previews
Lone Ctrl (no other key/click/wheel while held) toggles pause through the
player API; `,` / `.` step one frame while paused, using the fps of the stream
actually playing (`getStatsForNerds().resolution`, fallback 30). Ignored while
typing. Also fixed: the CC button's delayed re-apply called `previewPlayer()`,
which only existed in `content.js` (other world) → silent `ReferenceError`.

### v1.5.0 — previews die with SponsorBlock on
See Conflicts → SponsorBlock.

### v1.4.4 — sound over a frozen thumbnail (self-inflicted)
- **Cause:** v1.4.3's "restart a stuck preview" nudge fired during YouTube's
  *normal* startup window (loaded, hovered, still at 0:00), starting the audio
  before YouTube revealed the video surface.
- **Fix:** removed the nudge.
- **Lesson:** do not ship speculative fixes that act during normal operation.

### v1.4.3 — "some previews never start"
- **Fixes (defensive, not confirmed as the cause — the real cause was the
  SponsorBlock conflict found in v1.5.0):** never unmute a preview before it
  is actually playing (muted-autoplay rule); add `yt-lockup-view-model` to
  `CARD_SEL`.

### v1.4.2 — clicking the preview progress bar seeks, then playback stops
- **Cause (stack-traced):** our own `stopAllPreviews`. The bar sits inside the
  card, so our "click on a card = opening the video" rule fired.
- **Fix:** exempt player controls inside a preview (YouTube's new and classic
  bars, its controls container, our fallback bar).

### v1.4.1 — thumbs-up could not show "already liked"
See Dead ends. Lookup removed.

### v1.4.0 — CC only switched on; focus no longer required
- CC "did nothing": turning captions on flips YouTube's own preference, so
  every new preview came back with captions. Fixed by enforcing the chosen
  state both ways on each preview (and not calling `loadModule` when already
  loaded — it resets captions).
- User request: previews play while hovered even if Brave is not focused
  (an occluded window is reported hidden, which still stops them).

### v1.3.0 — CC button; clicking the like button stopped playback
- Captions toggle rebuilt on the player API after YouTube removed its button.
- Like-click regression: v1.2.1 moved the button inside the card, so the
  card-click rule fired on it. Our controls are exempt (`CTL_SEL`).

### v1.2.1 — hovering the like button stopped playback; previews muted forever
- Button on `document.body` → moving onto it fired `mouseleave` on the card →
  YouTube teardown. Fix: mount it inside the thumbnail (that chain is
  `overflow: visible`) and swallow leave events whose `relatedTarget` is ours.
- A "user muted this" flag could get stuck with no mute button left to clear
  it. Removed: preview sound is unconditional (user's choice).

### v1.2.0 — feature: like from the thumbnail
InnerTube `like/like` with a `SAPISIDHASH` header (cookies alone → 401).
Confirmed landing in the account.

### v1.1.4 — unfocused hover: 1 s of sound, then a black `-0:01` tile
- v1.1.3 treated "window not focused" as "nobody watching", but hover works in
  an unfocused window. Fix: focus loss only mutes; never unmute when not
  allowed; pause first, `stopVideo()` only as a last resort.

### v1.1.3 — previews keep playing after you leave / doubled audio / muted watch page
- YouTube tears previews down only on `mouseleave` (see traps). Fix: a guard
  — a preview may play only while the tab is visible and the pointer is over
  a card; strays are stopped.
- The muted-element / unmuted-player desync leaked into the watch page; fixed
  with `player.unMute()`. Any card click was recorded as "user muted"; now only
  real mute controls counted (later removed entirely).

### v1.1.2 — extension error log: "Illegal invocation" and "Extension context invalidated"
- The 120 ms poll hit a non-media element matched by `… video` → per-element
  `try/catch` and an `instanceof HTMLMediaElement` check.
- The settings poll kept calling `chrome.storage` after an extension reload →
  stop when `chrome.runtime.id` is gone.

### v1.1.0 / v1.1.1 — draggable preview progress bar gone
YouTube's 09-21 rebuild (see timeline). Fallback bar drawn by `content.js`,
with `ytp-progress-bar` class for SponsorBlock; `preview.css` un-hides
YouTube's bar where it exists.

### Install: "Could not load JavaScript 'patcher.js'"
Files on disk were named `.jsc` while the manifest asked for `.js`. Renamed.

### Before 2026-09 (from commit history)
- Settings broke after a few seconds of slider dragging:
  `chrome.storage.sync`'s 120 writes/min quota. Moved to `storage.local`.
- Oscillating the `muted` property to fight YouTube's re-muting melted the
  CPU; reverted to blocking synchronously.
- Music previews: several attempts at detecting music cards (v1.0.3–v1.0.9);
  the working one is geometric — the preview is a shared overlay, never a
  child of the card, so test whether its centre falls inside a card that owns
  a music chip.

---

## Dead ends

- **"Is this video already liked?"** `/youtubei/v1/next` returns
  `likeStatus: INDIFFERENT` for videos in the account's own Liked list; a
  browse of that playlist comes back generic. Tried SAPISIDHASH /
  SAPISID1PHASH / SAPISID3PHASH together, with and without the api key, with
  watch-page context and full `X-Youtube-Client-*` headers. Writes work, reads
  are not personalised. Do not retry without a new idea.
- **Hover previews in the watch-page sidebar (2026-12-02, client
  2.20261130).** YouTube shows no preview there, only an animated-thumbnail
  overlay. Findings:
  - Home-page cards (`lockupViewModel`) carry `itemPlayback.inlinePlayerData`
    (with `onVisible…watchEndpoint{videoId, playerParams}`); sidebar cards do
    not, and carry `animatedThumbnailOverlayViewModel` instead. Otherwise
    their `contentImage` / `rendererContext` structures are the same.
  - `web_imp_watch_hover_delay_ms = -1` is **not** a kill switch: YouTube's
    code picks the per-page delay and falls back to `web_imp_hover_delay_ms`
    (100) when it is negative.
  - Tried and failed: setting that flag live; setting it then rebuilding the
    sidebar; injecting a home card's `itemPlayback` (retargeted to each video)
    into the sidebar data, including after emptying the sidebar so the cards
    were rebuilt from scratch. No preview started. A late `fetch` wrapper
    patched 2 `/youtubei/v1/next` responses but the sidebar data did not come
    from them (YouTube likely holds its own `fetch` reference), so a
    `document_start` interceptor is untested.
  - `ytd-video-preview` / `ytd-video-preview-loader` are newer components with
    no callable methods to drive a preview directly.
  - Second pass, reading YouTube's code (`default_kevlar_base` = the module
    namespace `_`, so internals are reachable from the page, but every name
    is minified and changes per build):
    - Card hover → `vte(card)`: does nothing unless `qw(card)` =
      `inlinePreviewIsEnabledForUser && !isPreviewDisabledDueToFailure &&
      videoPreviewDataProvider()`.
    - `inlinePreviewIsEnabledForUser` = store `_.Od` → `ui.inlinePreviewIsEnabled`
      (action `SET_INLINE_PREVIEW_IS_ENABLED`): **true** on the watch page.
    - Lockups get their controller from `I63({enabled, itemPlaybackModel, …})`
      (injected as `_.rbv`, "INLINE_PLAYBACK_HOOK_TOKEN"). `enabled` =
      `sharedUi.inlinePreviewEnabled` (action
      `SET_SHARED_INLINE_PREVIEW_ENABLED`, dispatched by ytd-app's
      `isInlinePreviewEnabledChanged()`): **true** on the watch page in `_.Od`.
      The data provider needs `itemPlayback.inlinePlayerData`.
      `X.isOn()` (concurrent inline playback) reads
      `web_concurrent_inline_playback_mode` — empty, so off.
    - Even so, with `itemPlayback` injected and the sidebar rebuilt from
      scratch, hovering a sidebar card never fires
      `yt-open-video-preview-action`. The remaining gate was not found (a
      separate component-level store is a suspect).
  - Verdict: option 1 (make YouTube's own preview work in the sidebar) was
    abandoned as too deep and too fragile. Solved in v1.8.0 with the
    extension's own player.
- **Embedding the video in an `<iframe>` for sidebar previews** (2026-12-02):
  YouTube answers error 152-4 to every embed whose parent page is
  youtube.com, on both `youtube.com/embed` and `youtube-nocookie.com/embed`.
  Rick Astley included.
- **Restarting stuck previews ourselves** (v1.4.3) — see v1.4.4.
- **Overlay buttons on `document.body`** — trigger YouTube's `mouseleave`
  teardown.

---

## How to debug this extension

- **Test in the real, signed-in browser**, with the extension installed (the
  claude-in-chrome tools drive it). A sandbox browser lacks the account, the
  other extensions and often refuses to start previews.
- **The tab must be visible.** Chrome defers media loading in background tabs
  (`readyState` stays 0) and this extension stops previews in hidden tabs.
- The first hover right after a page load often does not register — move
  away and back.
- **Find who paused it:** hook `HTMLMediaElement.prototype.pause` and log
  `new Error().stack` — frames from `chrome-extension://…/patcher.js` are ours,
  `player_es6…/base.js` and `ytmainappweb` are YouTube's.
- **Find what YouTube reacted to:** a `MutationObserver` on `document.body`
  logging records, plus a marker in the pause hook, shows the last DOM change
  before a cancel.
- **Record the user's own clicks** when it works for you but not for them:
  leave a recorder in a visible tab (clicks with their targets, player API
  calls with stacks, a 30 ms state sampler) and read it after they reproduce.
- After ⟳ on the extension, refresh YouTube: tabs left open keep the old code.
- **Intermittent bugs:** arm an auto-capture that snapshots the state the
  moment the symptom appears (here: preview audible and advancing while its
  box is hidden or zero-sized), have the user browse in that tab, and tell
  them not to refresh. Check the whole ancestor chain: the culprit was the
  top-level host, not the boxes inside it.
- **Never** test "undo another extension's change" with a synchronous
  MutationObserver: if that extension also reacts, the page freezes.
- **A/B extensions:** toggle SponsorBlock / Enhancer / this extension one at a
  time in `brave://extensions` and retry the same video.
- Check the extension's **Errors** page in `brave://extensions` after changes.
