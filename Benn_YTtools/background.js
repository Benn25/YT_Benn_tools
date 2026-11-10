/**
 * Benn YT Tools — background.js (service worker)
 *
 * Injects style rules with USER origin. In the CSS cascade a user-origin
 * !important declaration outranks every author-origin one, including an
 * inline style="… !important" — which stylesheets declared in the manifest
 * (author origin, measured) cannot beat.
 *
 * Why: AdBlock hides sponsored cards by writing display:none !important onto
 * them, and sometimes onto #video-preview too — the single host YouTube reuses
 * for every hover preview. From then on every preview plays sound in an
 * invisible box until a refresh. Un-hiding it from a script does not work: the
 * ad blocker re-hides it on every style change, and an instant un-hider froze
 * the tab in an endless back-and-forth. A user-origin rule changes nothing in
 * the page, so there is nothing for the ad blocker to react to.
 */
const USER_CSS = '#video-preview { display: block !important; }';

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== '__byt_user_css__' || !sender.tab) return;
  chrome.scripting.insertCSS({
    target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
    origin: 'USER',
    css:    USER_CSS,
  }).catch(() => {});
});
