# The Chromium build: Manifest V3 in Chrome and Ardia

How the add-on runs in a Chromium browser: the build, the `browser` namespace of Firefox made over
`chrome.*`, the hiding of tabs with and without `tabs.hide`, the session values, and what is not
there. The code is `addon/src/chrome/` (the layer) and the Chromium half of `addon/webpack.config.js`;
the add-on itself is the same code as in Firefox, with the few branches listed in §8. `npm run
build-chrome` in `addon/` writes `addon/dist-chrome`.

## 1. The layer: one bootstrap before the add-on

Every script of the build starts with `chrome/bootstrap.js`: the service worker, every page and the
content script. `startAddon` puts the `browser` namespace on the global (`createBrowser` in
`chrome/shim.js`), then `localStorage` (§5), waits for the session values and the stash (§2, §3), and
only then evaluates the add-on. The content script gets the namespace only (`startContentScript`).

`browser` is a proxy over `chrome`: a namespace the add-on uses the Firefox way is overridden, the rest
is `chrome` as it is (it is promise based in MV3). The overrides take the Firefox arguments and return
the Firefox shapes: a tab carries `hidden`, `cookieStoreId` (the default container) and a url even
while it is pending; `tabs.move` of an array returns an array; `runtime.getManifest()` names `action`
`browser_action` too; a message answer that is an error comes back as a rejection.

**The events.** The layer subscribes to every event of the browser at its first synchronous run, as an
MV3 worker must, and feeds them to the add-on through one ordered queue (`EventHub`). The queue is
closed until the add-on has been evaluated: every `listeners.js` of the add-on subscribes in the first
synchronous pass of its module graph (`DESIGN-LISTENERS.md` §1), so the add-on sees the events that
woke the worker. A call of the add-on that changes tabs or windows resolves after the queue has
delivered the events it caused (`settle`), as Firefox delivers them before the promise resolves
(`BEHAVIOR-MOVE-TABS.md` §2): the skip flags of the add-on still mute them (`DESIGN-EVENTS.md` §1).
`tabs.onActivated` gets the `previousTabId` of Firefox from the last activation the layer saw.

**The worker.** A service worker has no DOM: `window` is `self`, `URL.createObjectURL` keeps the blob
and the download of it goes as a `data:` url, `XMLHttpRequest` is missing and the gist upload uses
`fetch` without upload progress. The worker takes `error` and `unhandledrejection` listeners only at
its first evaluation: the bootstrap adds them and passes every error on to the listeners the logger
adds later. The steps before the add-on are not repeated when they fail: a worker whose first calls
are refused ("No SW") never gets its APIs later (§6).

## 2. Hiding tabs

The layer detects `chrome.tabs.hide`.

**A browser with `tabs.hide` (Ardia).** `tabs.hide` / `tabs.show`, `Tab.hidden`, `tabs.query({hidden})`
and `changeInfo.hidden` are the browser's own, with the `tabs` permission, and follow the rules of
Firefox: the active, pinned, capturing and closing tabs are not hidden, the result is the ids hidden.
Two differences from Firefox are evened out by the layer:

- `tabs.create({active: true})` and `tabs.update({active: true})` may resolve before the browser
  selects the tab; the layer waits for its `tabs.onActivated` (one second at most), so a `tabs.hide`
  of the previous active tab right after it is not refused.
- The engine alone does not keep a tab hidden across a restart of the browser or a reload of the
  add-on. The session values keep the hidden state of each tab (§3), and the layer hides those tabs
  again before the add-on starts, as Firefox restores them. The Ardia app keeps them hidden through its
  own restart (it saves which extension hid each tab and opens those tabs unloaded and hidden); there
  the layer finds nothing to hide again, which `addon/test/chrome-e2e/e2e.py --app-mode --app-rehide off`
  checks with the layer's step turned off.

Seen in the Ardia engine with its GPUI app (`libardia_app.so`) on Linux, not in the add-on's hands
(engine a7be42a6431b with the app of 2026-12-09): every tab lives in an engine window of its own, so
`windows.getAll` lists a window per tab and a tab the add-on creates or moves lands in a new window; a
tab created as a new tab page (`tabs.create` without a url, or `chrome://newtab/`) is replaced at once
and its id is gone; after a restart the app restores a shown tab that is not active without an engine
tab, so the add-on does not see it until it is selected, and Chromium opens an extension page of the
last session again beside the app's own copy. Earlier builds of the app did not adopt the tabs an
extension creates and kept the tab it showed on screen when the add-on selected another; both are
fixed there.

**A browser without it (stock Chrome): the stash window.** A hidden tab lives in a minimized normal
window of its home window, `chrome/stash.html` as its first tab (the marker, so a stash is known after
a restart); `chrome/tab-stash.js`. Every read the add-on makes sees the virtual view: the stash
windows and the marker are not there, a stashed tab is in its home window with `hidden: true`, after
the visible tabs in the stash order (`buildVirtualTabs`). The events follow the view: the moves of a
hide and a show are not events, `tabs.onUpdated {hidden}` is sent instead, and the events of a stash
window are dropped or translated to its home window. `tabs.move` keeps a hidden tab among the hidden
ones and a visible tab among the visible ones (`planMove`); a tab made active or pinned is shown
first. The stash is linked to its home by a key both windows keep in their session values; a stash
whose home did not come back after a restart gives its tabs to a normal window. The worker owns the
stash windows: a page sends its `tabs.hide`, `tabs.show` and `tabs.move` to the worker, and reads the
links from `storage.session`. Closing a home window closes its stash, as closing a window closes its
hidden tabs in Firefox. Native tab groups of Chrome were not used: a collapsed group still shows its
header in the tab strip, and the sub-groups (`DESIGN-SUB-GROUPS.md`) are those groups already.

## 3. Session values

`sessions.setTabValue` / `getTabValue` and the window forms live in `storage.local`
(`chrome/session-values.js`, key `chromeShim:sessionValues`) in the worker; a page asks the worker by a
message. A record is kept per tab id with the url, window, index and hidden state of the tab, which
follow its events. Chromium gives new tab and window ids after a restart, so at its start the store
pairs the records with the live tabs:

- After a reload of the add-on the ids are the same: a record whose tab is there with the same url is
  kept as it is (`keepLiveRecords`).
- After a restart (and for the records left over): a stored window takes the live window whose urls
  overlap it most, its records take the live tabs of that window by url in index order, the rest take
  any live tab with the same url (`matchSession`). The values of a window follow its pair. Empty New
  Tab addresses (`about:blank`, `about:newtab`, `chrome://newtab/`, `chrome://new-tab-page/`) count as
  one url, since a New Tab can come back under another one. When several live windows overlap a stored
  window equally (a browser such as Ardia on Linux gives every tab its own window, so each overlaps by
  one), the window holding tabs of the stored window's own group wins.

The store waits for the restored tabs to stop coming before it matches. `storage.session` remembers
that the browser session is matched already, so a worker that wakes up again reads the store as it
is. A closed tab loses its record, a tab of a closing window keeps it for the next session. A value is
written 50 ms after it changes, the moves of a tab 500 ms after; `runtime.reload` writes what is
pending first (§6).

## 4. The APIs, one by one

| Firefox | Chromium build |
|---|---|
| `tabHide` | `tabs.hide` of the browser or the stash window (§2) |
| `sessions.*Value` | the session values (§3); the `sessions` permission is not asked |
| `menus` | `contextMenus`; the `bookmark` and `tools_menu` contexts do not exist, an item only there is not created and its children with it. The `tab` context and item icons pass through in a browser whose `contextMenus.ContextType` has `TAB` (Ardia, whose sidebar tab menu shows them); elsewhere the `tab` context is dropped like the others and items have no icons |
| `browser_action` | `action`. A browser whose `action` takes Firefox's `windowId` and svg icons (Ardia: the first call asks with `getTitle({windowId: -1})`) gets them as they are, so each window shows its group's icon, title and badge. Elsewhere Chromium sets the title, icon, badge and popup globally or per tab, so the state of a window is drawn globally (the last window drawn shows), and an svg icon is the png of the add-on |
| `sidebar_action` | `side_panel` with the `sidePanel` permission, the same page (`popup/popup.html#sidebar`); `runtime.getManifest()` names it `sidebar_action.default_panel`, so the page opens in sidebar mode. Ardia shows it as a card to the right of the page, opened from the extension's toolbar menu or `sidePanel.open`. `_execute_sidebar_action` has no Chromium command |
| `contextualIdentities`, `cookies` | none: one default container, the container UI is hidden (§8) |
| `webRequestBlocking` | none: `webRequest.onBeforeRequest` is observed without blocking, so the catch rules still move a tab to its group, but a request is never cancelled; reopening in a container is gone with the containers |
| `browserSettings`, `nativeMessaging` (the backup host) | none, the options are hidden |
| `tabs.captureTab` | none: no thumbnails |
| `windows.update({titlePreface})` | none: the window title has no group name; an update with only it changes nothing and does not fail for a window that closed meanwhile |
| `tabs.create({discarded, title, cookieStoreId, openInReaderMode})` | the tab is created loaded, the other keys are dropped |
| `runtime.getBrowserInfo` | from `navigator.userAgentData` |
| notifications | a png icon |
| `commands` | `_execute_browser_action` is `_execute_action`; F8 is not suggested (Chromium wants a modifier), the sidebar command is gone |

The keys of the layer in `storage.local` and `storage.session` start with `chromeShim:` and are out of
the add-on's sight: `get(null)`, `getKeys`, `clear` and `onChanged` leave them out, so a backup, a
reset and the migration never see them.

## 5. localStorage

The add-on shares one `localStorage` between the background and the pages (`prefixed-storage.js`); a
service worker has none. The layer keeps one copy in `storage.local` (`chromeShim:localStorage:<key>`),
loaded before the add-on starts and kept in step between the worker and the pages by
`storage.onChanged` (`chrome/local-storage.js`). A write is synchronous for the writer and reaches the
others a moment later.

## 6. The worker stops: every start is a start of the add-on

Chromium may stop the worker at any time. The layer keeps it alive while the browser runs (an API call
every 25 s), and every start of the worker is a fresh start of the add-on: the bootstrap removes the
start time of `extension.onStart` (`DESIGN-LISTENERS.md` §3), so `init` runs again and rebuilds the
cache from the browser and the session values.

**A reload of the add-on.** The add-on reloads itself after a restore of a backup, after a reset and
from its action when its start failed. In Chromium the pages of the add-on and its worker share one
renderer process, and the worker that starts after `runtime.reload` goes into that process when a page
kept it alive. The worker starts off the main thread of the process, while the unload and the load of
the add-on reach the process on its main thread. A page busy at that moment (the page that asked for
the restore: its connection and its calls fail, its errors are logged) holds those messages back, and
the new worker is evaluated against the add-on that was unloaded: with its previous version and
activation, or with no `chrome.*` APIs at all. Chromium drops the start of such a worker as stale and
never counts it as the add-on's worker, so every call it makes fails with "No SW" until it stops 30 s
later, and the next event starts a working one. Measured in the Ardia engine with
`addon/test/chrome-e2e/reload-loop.py`: with the importing page open the broken worker came in many of
the cycles and reported the version of the previous load, and repeating its calls inside it never
helped; with that page closed, or with only an idle page of the add-on open, it never came.

So `runtime.reload` of the layer is done by the worker (a page hands it over by a message) in three
steps: it closes the interface pages of the add-on (every page except the help pages, which a group may
hold as its tabs, and the marker pages of the stash windows; a page that is not a tab, the popup of
the action, closes itself on a message; a normal window that would be left without a tab gets a new tab
first) and waits until Chromium lists none of them; it writes what is
pending of the session values and of `localStorage`; then it calls `chrome.runtime.reload`. The pages
it closes would be dead after the reload anyway: in Chromium every call of a page left from before a
reload fails ("Extension context invalidated").

## 7. The build

`TARGET=chrome` or `--env target=chrome` selects the second webpack configuration. Every script, the
service worker included, is one classic bundle with the bootstrap first (`chrome/build/entry-loader.cjs`);
the dynamic imports of the add-on are inlined, a service worker cannot import at run time. The Vue
templates are compiled by `vue-loader`; the bundle holds no `eval` and no `new Function` (checked by
`addon/test/chrome-shim.test.js` when `dist-chrome` exists), as the CSP of MV3 requires.
`import.meta.url` keeps the query a module was imported with (`chrome/build/import-meta-loader.cjs`):
the modules read their options from it. The manifest is made from the Firefox one
(`chrome/build/manifest.js`): MV3, `background.service_worker`, `action`, `host_permissions`, png icons
(`chrome/icons`), no permission Chromium does not know (one would block the install), Chrome 136 at
least (`RegExp.escape`). The html pages lose the module layer of Firefox, the style sheets their
`chrome://` imports, the svg icons the `context-fill` keyword.

## 8. What the add-on itself knows about Chromium

`Constants.EXTENSION_PROTOCOL` is the protocol of the add-on's own pages (`moz-extension:` or
`chrome-extension:`), used by `extensions.js` and `Utils.isUrlAllowToCreate`; `Constants.IS_CHROMIUM`
hides the containers in the group editor and the options, the browser settings, the backup host and
the temporary container menus (`Containers.ARE_AVAILABLE`), and Firefox Sync as the place for the cloud sync
settings (they stay local, and the options page never offers "Download Firefox"). `DEFAULT_FAVICON` is the add-on's
own `icons/tab.svg` instead of Firefox's branding logo. `chrome://newtab/` is an empty url and is
opened as a new tab. Nothing else in the add-on branches on the browser. The build itself leaves out the
welcome page's animation, a screencast of Firefox's settings with its logo, so that page shows its text only.

## 9. Tests

`addon/test/chrome-shim.test.js` (in `npm test`): the matching of the session values, the store, the
virtual view of the stash, the namespace over a fake `chrome`, the reload (§6), `localStorage`, the
manifest and the bundle. The bundle check needs `dist-chrome`: `npm test` skips it without a build,
`npm run test-chrome` builds first and fails when the bundle is missing. `addon/test/chrome-e2e/e2e.py`
drives a real browser over CDP under a display: it creates groups, switches them, moves a tab, renames
and deletes, exports a backup, restarts the browser and imports the backup into a fresh profile (the
worker after that reload has to work by itself), and checks the hidden state from `chrome.*`.
With `--app-mode` it drives the Ardia app instead: switching through the groups, checked in the
extension API, the app's control socket and its sidebar; a quit through the control socket and a
start on the same profile (hidden tabs stay hidden from the first moment, no tab twice, switching still
works); only the tabs the extension opened left after the app's own tabs close; and the restore of a
backup. `addon/test/chrome-e2e/reload-loop.py` imports a backup again and again and counts the workers that
never got their APIs (§6). The header of each says how to run it.
