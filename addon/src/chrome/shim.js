// the browser namespace of Firefox over chrome.* (docs/DESIGN-CHROME.md §1)

import {SessionValueStore} from './session-values.js';
import {TabStash, filterQuery, sortByWindowAndIndex, STASH_PAGE} from './tab-stash.js';
import {flushLocalStorage} from './local-storage.js';

export const DEFAULT_COOKIE_STORE_ID = 'firefox-default';
export const INTERNAL_MESSAGE_KEY = '__chromeShim';
export const SHIM_KEY_PREFIX = 'chromeShim:';

export const isShimKey = key => key.startsWith(SHIM_KEY_PREFIX);

export function withoutShimKeys(object = {}) {
    return Object.fromEntries(Object.entries(object).filter(([key]) => !isShimKey(key)));
}
export const PNG_ICONS = Object.freeze({
    16: 'chrome/icons/icon-16.png',
    32: 'chrome/icons/icon-32.png',
    48: 'chrome/icons/icon-48.png',
    128: 'chrome/icons/icon-128.png',
});

const SETTLE_DELAY = 30;
const ACTIVATION_TIMEOUT = 1000;
const ACTIVATION_MEMORY = 50;

const FIREFOX_ONLY_PERMISSIONS = new Set(['tabHide', 'contextualIdentities', 'browserSettings', 'nativeMessaging', 'menus.overrideContext']);
const PERMISSION_NAMES = new Map([['menus', 'contextMenus']]);

const MENU_CONTEXTS = new Map([
    ['all', 'all'], ['page', 'page'], ['frame', 'frame'], ['selection', 'selection'], ['link', 'link'],
    ['editable', 'editable'], ['image', 'image'], ['video', 'video'], ['audio', 'audio'], ['launcher', 'launcher'],
    ['browser_action', 'action'], ['action', 'action'], ['page_action', 'page_action'],
]);
const MENU_PROPERTIES = new Set(['id', 'title', 'type', 'contexts', 'parentId', 'checked', 'enabled', 'visible', 'documentUrlPatterns', 'targetUrlPatterns']);

// a browser whose contextMenus knows Firefox's tab context (Ardia) shows tab items on its tab menu, with their icons
export const BROWSER_HAS_TAB_MENUS = globalThis.chrome?.contextMenus?.ContextType?.TAB === 'tab';

export const MENU_CONTEXT_TYPE = Object.freeze({
    ALL: 'all', PAGE: 'page', FRAME: 'frame', SELECTION: 'selection', LINK: 'link', EDITABLE: 'editable',
    PASSWORD: 'password', IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio', LAUNCHER: 'launcher', BOOKMARK: 'bookmark',
    TAB: 'tab', TOOLS_MENU: 'tools_menu', BROWSER_ACTION: 'browser_action', PAGE_ACTION: 'page_action', ACTION: 'action',
});

export const MENU_ITEM_TYPE = Object.freeze({NORMAL: 'normal', CHECKBOX: 'checkbox', RADIO: 'radio', SEPARATOR: 'separator'});

const UPDATE_PROPERTY_NAME = Object.freeze({
    ATTENTION: 'attention', AUDIBLE: 'audible', AUTODISCARDABLE: 'autoDiscardable', DISCARDED: 'discarded',
    FAVICONURL: 'favIconUrl', HIDDEN: 'hidden', ISARTICLE: 'isArticle', MUTEDINFO: 'mutedInfo', PINNED: 'pinned',
    SHARINGSTATE: 'sharingState', STATUS: 'status', TITLE: 'title', URL: 'url',
});

// the properties of menus.create → contextMenus.create; an item whose contexts Chromium does not have is not created
export function toContextMenuProperties(properties, tabMenus = BROWSER_HAS_TAB_MENUS) {
    const result = {};

    for (const [key, value] of Object.entries(properties)) {
        if ((MENU_PROPERTIES.has(key) || (tabMenus && key === 'icons')) && value !== undefined) {
            result[key] = value;
        }
    }

    if (properties.contexts) {
        const contextOf = context => tabMenus && context === 'tab' ? 'tab' : MENU_CONTEXTS.get(context);
        result.contexts = [...new Set(properties.contexts.map(contextOf).filter(Boolean))];

        if (!result.contexts.length) {
            return null;
        }
    }

    return result;
}

export function toChromePermissions({permissions = [], origins = []} = {}) {
    const unknown = permissions.filter(name => FIREFOX_ONLY_PERMISSIONS.has(name));
    return {
        unknown,
        permissions: {
            permissions: permissions.filter(name => !FIREFOX_ONLY_PERMISSIONS.has(name)).map(name => PERMISSION_NAMES.get(name) ?? name),
            origins,
        },
    };
}

// a tab of Chromium as Firefox describes it
export function toFirefoxTab(tab) {
    if (!tab) {
        return tab;
    }

    return {
        ...tab,
        url: tab.url || tab.pendingUrl || 'about:blank',
        hidden: tab.hidden ?? false,
        cookieStoreId: DEFAULT_COOKIE_STORE_ID,
        isInReaderMode: false,
    };
}

const CREATE_TAB_PROPERTIES = new Set(['active', 'index', 'openerTabId', 'pinned', 'url', 'windowId', 'selected']);
const UPDATE_TAB_PROPERTIES = new Set(['active', 'autoDiscardable', 'highlighted', 'muted', 'openerTabId', 'pinned', 'url', 'selected']);
const CREATE_WINDOW_PROPERTIES = new Set(['focused', 'height', 'incognito', 'left', 'setSelfAsOpener', 'state', 'tabId', 'top', 'type', 'url', 'width']);
const UPDATE_WINDOW_PROPERTIES = new Set(['drawAttention', 'focused', 'height', 'left', 'state', 'top', 'width']);
const CHROME_QUERY_KEYS = new Set(['active', 'audible', 'autoDiscardable', 'currentWindow', 'discarded', 'frozen', 'groupId', 'highlighted', 'index', 'lastFocusedWindow', 'muted', 'pinned', 'status', 'title', 'url', 'windowId', 'windowType', 'hidden']);

export function withoutKeys(object = {}, keys) {
    return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
}

export function pickKeys(object = {}, keys) {
    return Object.fromEntries(Object.entries(object).filter(([key, value]) => keys.has(key) && value !== undefined));
}

class ShimEvent {
    #listeners = new Set;

    addListener(listener) {
        this.#listeners.add(listener);
    }

    removeListener(listener) {
        this.#listeners.delete(listener);
    }

    hasListener(listener) {
        return this.#listeners.has(listener);
    }

    hasListeners() {
        return this.#listeners.size > 0;
    }

    get listeners() {
        return [...this.#listeners];
    }

    dispatch(args) {
        for (const listener of this.listeners) {
            try {
                listener(...args);
            } catch (e) {
                self.reportError(e);
            }
        }
    }
}

// the events of the browser reach the add-on in their order, after the add-on has subscribed (docs/DESIGN-CHROME.md §1)
export class EventHub {
    #chain = Promise.resolve();
    #gate;
    #open = false;

    constructor(ready) {
        const {promise, resolve} = Promise.withResolvers();
        this.release = () => resolve();
        this.#gate = Promise.all([promise, ready]).then(() => this.#open = true);
    }

    get isOpen() {
        return this.#open;
    }

    feed(event, args, translate = null) {
        this.#chain = this.#chain
            .then(() => this.#gate)
            .then(async () => {
                const list = translate ? await translate(args) : [args];

                for (const eventArgs of list ?? []) {
                    event.dispatch(eventArgs);
                }
            })
            .catch(e => console.error('[chrome shim] event', e));
    }

    // a call of the add-on resolves after its events, as in Firefox (docs/DESIGN-EVENTS.md §1)
    async settle() {
        await new Promise(resolve => setTimeout(resolve, SETTLE_DELAY));

        if (this.#open) {
            await this.#chain;
        }
    }
}

function createNamespace(target, overrides) {
    const bound = new Map;

    return new Proxy(overrides, {
        get(own, name) {
            if (Object.hasOwn(own, name)) {
                return own[name];
            }

            const value = target?.[name];

            if (typeof value === 'function') {
                return bound.getOrInsertComputed(name, () => value.bind(target));
            }

            return value;
        },
        has(own, name) {
            return Object.hasOwn(own, name) || (target ? name in target : false);
        },
    });
}

function wrapError(error) {
    return {[INTERNAL_MESSAGE_KEY]: 'error', message: error?.message ?? String(error)};
}

function unwrapResponse(response) {
    if (response?.[INTERNAL_MESSAGE_KEY] === 'error') {
        throw new Error(response.message);
    }

    return response;
}

// the listeners of a message by the rules of Firefox: a promise or true answers, the first answer wins
function dispatchMessage(listeners, message, sender, sendResponse) {
    let claimed = false;
    let answered = false;
    const respond = value => {
        if (!answered) {
            answered = true;
            sendResponse(value);
        }
    };

    for (const listener of listeners) {
        let result;

        try {
            result = listener(message, sender, respond);
        } catch (e) {
            self.reportError(e);
            continue;
        }

        if (result === true) {
            claimed = true;
        } else if (typeof result?.then === 'function') {
            claimed = true;
            result.then(respond, e => respond(wrapError(e)));
        }
    }

    return claimed;
}

class MessageEvent extends ShimEvent {
    #hub;
    #source;
    #eager;
    #registered = false;

    constructor(hub, source, eager) {
        super();
        this.#hub = hub;
        this.#source = source;
        this.#eager = eager;

        if (eager) {
            this.#register();
        }
    }

    #register() {
        if (this.#registered || !this.#source) {
            return;
        }

        this.#registered = true;
        this.#source.addListener((message, sender, sendResponse) => {
            if (message?.[INTERNAL_MESSAGE_KEY]) {
                return false;
            }

            if (this.#hub.isOpen) {
                return dispatchMessage(this.listeners, message, sender, sendResponse);
            }

            this.#hub.feed(this, [message, sender, sendResponse]);
            return true;
        });
    }

    addListener(listener) {
        super.addListener(listener);
        this.#register();
    }

    dispatch([message, sender, sendResponse]) {
        if (!dispatchMessage(this.listeners, message, sender, sendResponse)) {
            sendResponse();
        }
    }
}

export function getBrowserInfo() {
    const brands = self.navigator?.userAgentData?.brands ?? [];
    const brand = brands.find(({brand}) => /ardia/i.test(brand))
        ?? brands.find(({brand}) => brand === 'Google Chrome')
        ?? brands.find(({brand}) => brand === 'Chromium')
        ?? {brand: 'Chromium', version: ''};

    return {name: brand.brand, vendor: 'Chromium', version: brand.version, buildID: ''};
}

// URL.createObjectURL for the service worker: a blob url the downloads shim reads back as data
const blobUrls = new Map;

export function installWorkerPolyfills() {
    self.window ??= self;

    if (typeof URL.createObjectURL !== 'function') {
        let counter = 0;
        URL.createObjectURL = blob => {
            const url = `blob:${self.location.origin}/chrome-shim-${++counter}`;
            blobUrls.set(url, blob);
            return url;
        };
        URL.revokeObjectURL = url => blobUrls.delete(url);
    }
}

async function blobUrlToDataUrl(url) {
    const blob = blobUrls.get(url);

    if (!blob) {
        return url;
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';

    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }

    return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

function withoutQuery(path) {
    return typeof path === 'string' && !path.startsWith('data:') ? path.replace(/[?#].*$/, '') : path;
}

function toPngIconPath(path) {
    if (typeof path === 'string' && !/\.svg(\?|$)|^data:image\/svg/.test(path)) {
        return path;
    }

    return PNG_ICONS;
}

// the pages of the add-on a reload closes: every one but the help pages, which a group may hold as its tabs, and the
// marker pages of the stash windows; that is its interface (the popup, the manage and the options pages)
const PAGES_KEPT_THROUGH_RELOAD = ['help/', STASH_PAGE];
const PAGES_CLOSE_TIMEOUT = 2000;
const PAGES_CLOSE_POLL = 50;

export function isPageClosedByReload(url, baseUrl) {
    return url.startsWith(baseUrl) && !PAGES_KEPT_THROUGH_RELOAD.some(path => url.startsWith(baseUrl + path));
}

// a page of the add-on that lives through runtime.reload keeps the add-on's renderer process alive, and the next
// worker starts in that process; while the page is busy with the reload (its port and calls fail, its errors are
// logged) the process takes in the unload and the load of the add-on late, the worker is evaluated against the
// add-on that was unloaded, and Chromium never counts it as the add-on's worker: every call of it fails with "No SW"
// until it stops 30 s later. Closing the interface pages first leaves nothing busy there (docs/DESIGN-CHROME.md §6)
export async function closePagesBeforeReload(chrome, {timeout = PAGES_CLOSE_TIMEOUT} = {}) {
    const baseUrl = chrome.runtime.getURL('');
    const isClosed = url => isPageClosedByReload(url ?? '', baseUrl);

    // a page that is not a tab (the popup of the action) closes itself
    chrome.runtime.sendMessage({[INTERNAL_MESSAGE_KEY]: 'close-page'}).catch(() => {});

    const allTabs = await chrome.tabs.query({});
    const tabs = allTabs.filter(tab => isClosed(tab.url || tab.pendingUrl));

    // a normal window left without a tab would close, the last one with the browser: it gets a new tab first
    const normalWindows = await chrome.windows.getAll({windowTypes: ['normal']});

    for (const {id} of normalWindows) {
        if (tabs.some(tab => tab.windowId === id) && allTabs.every(tab => tab.windowId !== id || tabs.includes(tab))) {
            await chrome.tabs.create({windowId: id}).catch(e => console.error('[chrome shim] new tab before reload', e));
        }
    }

    await Promise.allSettled(tabs.map(tab => chrome.tabs.remove(tab.id)));

    if (typeof chrome.runtime.getContexts !== 'function') {
        return;
    }

    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
        const pages = await chrome.runtime.getContexts({});

        if (!pages.some(page => page.contextType !== 'BACKGROUND' && isClosed(page.documentUrl))) {
            return;
        }

        await new Promise(resolve => setTimeout(resolve, PAGES_CLOSE_POLL));
    }
}

// a test switch (addon/test/chrome-e2e/e2e.py --app-rehide off): the layer does not hide the tabs again at its start, and
// keeps what the browser reported for every tab before the add-on ran, to show that the browser kept them hidden itself
export const TEST_NO_REHIDE_KEY = 'chromeShim:testNoRehide';
export const TEST_START_TABS_KEY = 'chromeShim:testStartTabs';

async function rehideTurnedOffForTest(chrome, tabsToHideAgain) {
    if (!(await chrome.storage.local.get(TEST_NO_REHIDE_KEY))[TEST_NO_REHIDE_KEY]) {
        return false;
    }

    const tabs = await chrome.tabs.query({});
    await chrome.storage.local.set({[TEST_START_TABS_KEY]: tabs.map(tab => ({
        url: tab.url || tab.pendingUrl,
        hidden: tab.hidden === true,
        wouldHideAgain: tabsToHideAgain.includes(tab.id),
    }))});
    return true;
}

export function createBrowser(chrome, {isWorker}) {
    const hasNativeHide = typeof chrome.tabs?.hide === 'function';
    const hasNativeSessionValues = typeof chrome.sessions?.setTabValue === 'function';
    const ownsState = isWorker;

    const store = ownsState && !hasNativeSessionValues ? new SessionValueStore(chrome) : null;
    let stash = null;
    const stashReady = (async () => {
        await store?.ready;

        // Firefox keeps a hidden tab hidden through a restart and a reload of the add-on: the browser does not, the layer
        // hides them again before the add-on starts (docs/DESIGN-CHROME.md §2)
        if (hasNativeHide && store && !await rehideTurnedOffForTest(chrome, store.tabsToHideAgain) && store.tabsToHideAgain.length) {
            await chrome.tabs.hide(store.tabsToHideAgain).catch(e => console.error('[chrome shim] hide again', e));
        }

        if (!hasNativeHide && chrome.tabs) {
            stash = new TabStash(chrome, store, (tabId, changeInfo, tab) => hub.feed(events.tabs.onUpdated, [tabId, changeInfo, toFirefoxTab(tab)]));

            if (ownsState) {
                await stash.init();
            } else {
                await stash.loadLinks();
            }
        }
    })();
    const hub = new EventHub(stashReady);

    // a page hands the changes of the stash to the worker, the one owner of the stash windows
    const inWorker = (method, action) => (...args) => {
        if (!stash || ownsState) {
            return action(...args);
        }

        return chrome.runtime.sendMessage({[INTERNAL_MESSAGE_KEY]: 'tabs', method, args}).then(unwrapResponse);
    };

    const settled = async promise => {
        const result = await promise;
        await hub.settle();
        return result;
    };

    // tabs.create and tabs.update of Firefox resolve with the tab selected; a Chromium may select it a moment later, the
    // moment of its tabs.onActivated (docs/DESIGN-CHROME.md §2)
    const activated = new Set;
    const activationWaiters = new Map;

    chrome.tabs?.onActivated.addListener(({tabId}) => {
        activated.add(tabId);
        activationWaiters.get(tabId)?.();

        if (activated.size > ACTIVATION_MEMORY) {
            activated.delete(activated.values().next().value);
        }
    });

    const waitActivated = tabId => {
        if (activated.has(tabId)) {
            return Promise.resolve();
        }

        const {promise, resolve} = Promise.withResolvers();
        const timer = setTimeout(resolve, ACTIVATION_TIMEOUT);

        activationWaiters.set(tabId, resolve);

        return promise.finally(() => {
            clearTimeout(timer);
            activationWaiters.delete(tabId);
        });
    };

    const virtualize = async tab => toFirefoxTab(stash ? await stash.virtualizeOne(tab) : tab);

    // the events

    const events = {};
    const eventOf = (namespace, name) => (events[namespace] ??= {})[name] ??= new ShimEvent;

    function wire(namespace, name, source, translate = null, extraArgs = []) {
        const event = eventOf(namespace, name);

        if (source) {
            source.addListener((...args) => hub.feed(event, args, translate), ...extraArgs);
        }

        return event;
    }

    const awaitStash = async () => {
        await stash?.pendingCreations();
    };

    const activeTabByWindow = new Map; // the previousTabId of tabs.onActivated, as in Firefox

    const translators = {
        tabCreated: async ([tab]) => {
            await awaitStash();

            if (stash?.isMarker(tab)) {
                return [];
            }

            return [[await virtualize(tab)]];
        },
        tabUpdated: async ([tabId, changeInfo, tab]) => {
            store?.trackTab(tab);
            await awaitStash();

            if (stash?.isMarker(tab)) {
                return [];
            }

            return [[tabId, changeInfo, await virtualize(tab)]];
        },
        tabActivated: async ([info]) => {
            await awaitStash();

            if (stash?.isStashWindow(info.windowId)) {
                return [];
            }

            const previousTabId = activeTabByWindow.get(info.windowId) ?? null;
            activeTabByWindow.set(info.windowId, info.tabId);

            return [[{previousTabId, ...info}]];
        },
        inStashWindow: windowIdOf => async args => {
            await awaitStash();
            return stash?.isStashWindow(windowIdOf(args)) ? [] : [args];
        },
        tabMoved: async ([tabId, moveInfo]) => {
            await awaitStash();

            if (stash && (stash.isStashWindow(moveInfo.windowId) || stash.transit.has(tabId))) {
                return [];
            }

            store?.trackTab(await chrome.tabs.get(tabId).catch(() => ({id: tabId, ...moveInfo, index: moveInfo.toIndex})));

            return [[tabId, moveInfo]];
        },
        tabAttached: async ([tabId, info]) => {
            await awaitStash();

            if (stash && (stash.transit.has(tabId) || stash.isStashWindow(info.newWindowId))) {
                return [];
            }

            const tab = await chrome.tabs.get(tabId).catch(() => null);

            if (tab) {
                store?.trackTab(tab);
            }

            return [[tabId, info]];
        },
        tabDetached: async ([tabId, info]) => {
            await awaitStash();

            if (stash && (stash.transit.has(tabId) || stash.isStashWindow(info.oldWindowId))) {
                return [];
            }

            return [[tabId, info]];
        },
        tabRemoved: async ([tabId, removeInfo]) => {
            store?.forgetTab(tabId, removeInfo.isWindowClosing);
            await awaitStash();

            if (stash?.removedByStash.delete(tabId)) {
                return [];
            }

            const homeWindowId = stash?.homeOf.get(removeInfo.windowId);

            if (homeWindowId !== undefined) {
                return [[tabId, {...removeInfo, windowId: homeWindowId}]];
            }

            return [[tabId, removeInfo]];
        },
        tabReplaced: async ([addedTabId, removedTabId]) => {
            store?.replaceTab(addedTabId, removedTabId);
            return [[addedTabId, removedTabId]];
        },
        windowCreated: async ([win]) => {
            await awaitStash();
            return stash?.isStashWindow(win.id) ? [] : [[win]];
        },
        windowRemoved: async ([windowId]) => {
            await awaitStash();

            if (!stash) {
                return [[windowId]];
            }

            if (stash.isStashWindow(windowId)) {
                if (ownsState) {
                    stash.forgetStash(windowId);
                }

                return [];
            }

            // the hidden tabs close with their window, as in Firefox
            for (const tab of ownsState ? await stash.removeStashOf(windowId) : []) {
                events.tabs.onRemoved.dispatch([tab.id, {windowId, isWindowClosing: true}]);
            }

            return [[windowId]];
        },
        focusChanged: async ([windowId]) => {
            await awaitStash();
            return stash?.isStashWindow(windowId) ? [] : [[windowId]];
        },
    };

    wire('tabs', 'onCreated', chrome.tabs?.onCreated, translators.tabCreated);
    wire('tabs', 'onUpdated', chrome.tabs?.onUpdated, translators.tabUpdated);
    wire('tabs', 'onActivated', chrome.tabs?.onActivated, translators.tabActivated);
    wire('tabs', 'onHighlighted', chrome.tabs?.onHighlighted, translators.inStashWindow(([info]) => info.windowId));
    wire('tabs', 'onMoved', chrome.tabs?.onMoved, translators.tabMoved);
    wire('tabs', 'onAttached', chrome.tabs?.onAttached, translators.tabAttached);
    wire('tabs', 'onDetached', chrome.tabs?.onDetached, translators.tabDetached);
    wire('tabs', 'onRemoved', chrome.tabs?.onRemoved, translators.tabRemoved);
    wire('tabs', 'onReplaced', chrome.tabs?.onReplaced, translators.tabReplaced);
    wire('tabs', 'onZoomChange', chrome.tabs?.onZoomChange);
    wire('windows', 'onCreated', chrome.windows?.onCreated, translators.windowCreated);
    wire('windows', 'onRemoved', chrome.windows?.onRemoved, translators.windowRemoved);
    wire('windows', 'onFocusChanged', chrome.windows?.onFocusChanged, translators.focusChanged);

    for (const name of ['onCreated', 'onUpdated', 'onMoved', 'onRemoved']) {
        wire('tabGroups', name, chrome.tabGroups?.[name]);
    }

    for (const name of ['onConnect', 'onConnectExternal', 'onInstalled', 'onStartup', 'onSuspend', 'onUpdateAvailable']) {
        wire('runtime', name, chrome.runtime?.[name]);
    }

    events.runtime.onMessage = new MessageEvent(hub, chrome.runtime?.onMessage, isWorker);
    events.runtime.onMessageExternal = new MessageEvent(hub, chrome.runtime?.onMessageExternal, isWorker);

    wire('browserAction', 'onClicked', chrome.action?.onClicked);
    wire('commands', 'onCommand', chrome.commands?.onCommand);
    wire('alarms', 'onAlarm', chrome.alarms?.onAlarm);
    wire('menus', 'onClicked', chrome.contextMenus?.onClicked);
    eventOf('menus', 'onShown');
    eventOf('menus', 'onHidden');

    for (const name of ['onClicked', 'onClosed', 'onButtonClicked']) {
        wire('notifications', name, chrome.notifications?.[name]);
    }

    for (const name of ['onAdded', 'onRemoved']) {
        wire('permissions', name, chrome.permissions?.[name]);
    }

    for (const name of ['onEnabled', 'onDisabled', 'onInstalled', 'onUninstalled']) {
        wire('management', name, chrome.management?.[name]);
    }

    const translateStorageChange = changesIndex => async args => {
        const changes = withoutShimKeys(args[changesIndex]);
        return Object.keys(changes).length ? [args.with(changesIndex, changes)] : [];
    };

    wire('storage', 'onChanged', chrome.storage?.onChanged, translateStorageChange(0));

    for (const area of ['local', 'sync', 'session']) {
        wire(`storage.${area}`, 'onChanged', chrome.storage?.[area]?.onChanged, translateStorageChange(0));
    }

    for (const name of ['onCreated', 'onChanged', 'onErased']) {
        wire('downloads', name, chrome.downloads?.[name]);
    }

    for (const name of ['onCreated', 'onUpdated', 'onRemoved']) {
        eventOf('contextualIdentities', name);
    }

    // a non-blocking subscription: Chromium gives blocking requests to policy-installed extensions only (docs/DESIGN-CHROME.md §4)
    if (isWorker && chrome.webRequest) {
        wire('webRequest', 'onBeforeRequest', chrome.webRequest.onBeforeRequest, null, [{urls: ['<all_urls>'], types: ['main_frame']}]);
    }

    // the namespaces

    const tabs = createNamespace(chrome.tabs, {
        ...events.tabs,
        UpdatePropertyName: UPDATE_PROPERTY_NAME,

        async query(queryInfo = {}) {
            const {cookieStoreId, openerTabId, ...rest} = queryInfo;

            if (cookieStoreId !== undefined && [cookieStoreId].flat().every(id => id !== DEFAULT_COOKIE_STORE_ID)) {
                return [];
            }

            // a pattern of a scheme Chromium does not know matches nothing there
            if (rest.url !== undefined) {
                rest.url = [rest.url].flat().filter(pattern => !pattern.startsWith('moz-extension:'));

                if (!rest.url.length) {
                    return [];
                }
            }

            let result;

            if (stash) {
                const {hidden, windowId, index, active, highlighted, currentWindow, lastFocusedWindow, ...native} = rest;
                const all = await stash.queryAll();
                const allowed = Object.keys(pickKeys(native, CHROME_QUERY_KEYS)).length
                    ? new Set((await chrome.tabs.query(pickKeys(native, CHROME_QUERY_KEYS))).map(tab => tab.id))
                    : null;
                let candidates = allowed ? all.filter(tab => allowed.has(tab.id)) : all;
                const isCurrentWindowId = windowId === chrome.windows.WINDOW_ID_CURRENT;
                const wantsFocused = isCurrentWindowId ? true : (currentWindow ?? lastFocusedWindow);

                if (wantsFocused !== undefined) {
                    const focusedWindowId = (await windows.getLastFocused()).id;
                    candidates = candidates.filter(tab => (tab.windowId === focusedWindowId) === Boolean(wantsFocused));
                }

                result = filterQuery(candidates, {
                    hidden,
                    windowId: isCurrentWindowId ? undefined : windowId,
                    index,
                    active,
                    highlighted,
                });
            } else {
                const nativeQuery = pickKeys(rest, CHROME_QUERY_KEYS);

                if (!hasNativeHide) {
                    delete nativeQuery.hidden;

                    if (rest.hidden === true) {
                        return [];
                    }
                }

                result = await chrome.tabs.query(nativeQuery);
            }

            if (openerTabId !== undefined) {
                result = result.filter(tab => tab.openerTabId === openerTabId);
            }

            return result.map(toFirefoxTab);
        },

        async get(tabId) {
            const tab = await chrome.tabs.get(tabId);

            if (stash?.isMarker(tab)) {
                throw new Error(`Invalid tab ID: ${tabId}`);
            }

            return await virtualize(tab);
        },

        async getCurrent() {
            const tab = await chrome.tabs.getCurrent();
            return tab && await virtualize(tab);
        },

        create(createProperties = {}) {
            return settled((async () => {
                const properties = pickKeys(createProperties, CREATE_TAB_PROPERTIES);

                if (stash && properties.index !== undefined && properties.windowId !== undefined) {
                    const visibleCount = (await chrome.tabs.query({windowId: properties.windowId})).length;

                    if (properties.index >= visibleCount) {
                        delete properties.index;
                    }
                }

                let tab = await chrome.tabs.create(properties);

                if (tab.active) {
                    await waitActivated(tab.id);
                }

                if (createProperties.muted) {
                    tab = await chrome.tabs.update(tab.id, {muted: true});
                }

                return await virtualize(tab);
            })());
        },

        update(tabId, updateProperties) {
            if (typeof tabId === 'object' && tabId !== null) {
                updateProperties = tabId;
                tabId = undefined;
            }

            return settled((async () => {
                const properties = pickKeys(updateProperties, UPDATE_TAB_PROPERTIES);

                if (stash && tabId !== undefined && (properties.active || properties.pinned || properties.highlighted)) {
                    await stash.show([tabId]);
                }

                const wasActive = properties.active && tabId !== undefined
                    ? (await chrome.tabs.get(tabId)).active
                    : true;

                if (!wasActive) {
                    activated.delete(tabId);
                }

                const tab = tabId === undefined
                    ? await chrome.tabs.update(properties)
                    : await chrome.tabs.update(tabId, properties);

                if (!wasActive) {
                    await waitActivated(tabId);
                }

                return tab && await virtualize(tab);
            })());
        },

        move: inWorker('move', (tabIds, moveProperties = {}) => {
            return settled((async () => {
                if (stash) {
                    const moved = (await stash.move(tabIds, moveProperties)).map(toFirefoxTab);
                    return Array.isArray(tabIds) ? moved : moved[0];
                }

                const properties = {...moveProperties, index: moveProperties.index ?? -1};
                const moved = [await chrome.tabs.move(tabIds, properties)].flat().map(toFirefoxTab);

                return Array.isArray(tabIds) ? moved : moved[0];
            })());
        }),

        remove(tabIds) {
            return settled(chrome.tabs.remove(tabIds));
        },

        discard(tabIds) {
            return settled((async () => {
                const ids = [tabIds ?? []].flat();
                const results = await Promise.allSettled(ids.map(id => chrome.tabs.discard(id)));
                const failed = results.find(({status}) => status === 'rejected');

                if (ids.length === 1 && failed) {
                    throw failed.reason;
                }
            })());
        },

        hide: inWorker('hide', tabIds => {
            const ids = [tabIds].flat();

            if (hasNativeHide) {
                return settled(chrome.tabs.hide(ids));
            }

            return settled(stash.hide(ids));
        }),

        show: inWorker('show', tabIds => {
            const ids = [tabIds].flat();

            if (hasNativeHide) {
                return settled(chrome.tabs.show(ids));
            }

            return settled(stash.show(ids));
        }),

        duplicate(tabId, properties = {}) {
            return settled((async () => virtualize(await chrome.tabs.duplicate(tabId, pickKeys(properties, new Set(['active', 'index']))))) ());
        },

        group(options) {
            return settled(chrome.tabs.group(options));
        },

        ungroup(tabIds) {
            return settled(chrome.tabs.ungroup(tabIds));
        },

        async sendMessage(tabId, message, options = {}) {
            return unwrapResponse(await chrome.tabs.sendMessage(tabId, message, options));
        },

        captureTab() {
            return Promise.reject(new Error('tabs.captureTab is not available in Chromium'));
        },

        warmup() {
            return Promise.resolve();
        },

        moveInSuccession() {
            return Promise.resolve();
        },
    });

    const windows = createNamespace(chrome.windows, {
        ...events.windows,

        async getAll(getInfo = {}) {
            const list = await chrome.windows.getAll({...getInfo, populate: false});
            const visible = list.filter(win => !stash?.isStashWindow(win.id));

            if (!getInfo.populate) {
                return visible;
            }

            const allTabs = stash ? await stash.queryAll() : (await chrome.tabs.query({})).map(tab => ({...tab}));
            const byWindow = Map.groupBy(allTabs.map(toFirefoxTab), tab => tab.windowId);

            return visible.map(win => ({...win, tabs: sortByWindowAndIndex(byWindow.get(win.id) ?? [])}));
        },

        async get(windowId, getInfo = {}) {
            if (stash?.isStashWindow(windowId)) {
                throw new Error(`Invalid window ID: ${windowId}`);
            }

            const win = await chrome.windows.get(windowId, {...getInfo, populate: false});

            if (getInfo.populate) {
                win.tabs = await tabs.query({windowId});
            }

            return win;
        },

        async getLastFocused(getInfo = {}) {
            let win = await chrome.windows.getLastFocused({...getInfo, populate: false});

            if (stash?.isStashWindow(win.id)) {
                win = await chrome.windows.get(stash.homeOf.get(win.id));
            }

            if (getInfo.populate) {
                win.tabs = await tabs.query({windowId: win.id});
            }

            return win;
        },

        getCurrent(getInfo = {}) {
            return windows.getLastFocused(getInfo);
        },

        create(createData = {}) {
            return settled((async () => {
                const win = await chrome.windows.create(pickKeys(createData, CREATE_WINDOW_PROPERTIES));
                win.tabs &&= win.tabs.map(toFirefoxTab);
                return win;
            })());
        },

        update(windowId, updateInfo = {}) {
            const properties = pickKeys(updateInfo, UPDATE_WINDOW_PROPERTIES);

            // only keys Chromium has no counterpart for (titlePreface): nothing changes, so a window that closed meanwhile
            // is no error (the Ardia app opens and closes windows of its own around the add-on)
            if (!Object.keys(properties).length) {
                return chrome.windows.get(windowId).catch(() => null);
            }

            return settled(chrome.windows.update(windowId, properties));
        },

        remove(windowId) {
            return settled(chrome.windows.remove(windowId));
        },
    });

    const sessionValues = (() => {
        if (hasNativeSessionValues) {
            return {};
        }

        const methods = ['getTabValue', 'setTabValue', 'removeTabValue', 'getWindowValue', 'setWindowValue', 'removeWindowValue'];

        if (!ownsState) {
            return Object.fromEntries(methods.map(method => [method, async (...args) => {
                const response = await chrome.runtime.sendMessage({[INTERNAL_MESSAGE_KEY]: 'sessions', method, args});
                return unwrapResponse(response)?.value;
            }]));
        }

        return {
            async getTabValue(tabId, key) {
                await store.ready;
                return store.getTabValue(tabId, key);
            },
            async setTabValue(tabId, key, value) {
                await store.ready;
                store.setTabValue(await chrome.tabs.get(tabId), key, value);
            },
            async removeTabValue(tabId, key) {
                await store.ready;
                store.removeTabValue(tabId, key);
            },
            async getWindowValue(windowId, key) {
                await store.ready;
                return store.getWindowValue(windowId, key);
            },
            async setWindowValue(windowId, key, value) {
                await store.ready;
                await chrome.windows.get(windowId);
                store.setWindowValue(windowId, key, value);
            },
            async removeWindowValue(windowId, key) {
                await store.ready;
                store.removeWindowValue(windowId, key);
            },
        };
    })();

    const sessions = createNamespace(chrome.sessions, sessionValues);

    // the pages ask the worker for the session values and the changes of the stash
    if (ownsState) {
        chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
            const kind = message?.[INTERNAL_MESSAGE_KEY];

            if (!kind || sender.id !== chrome.runtime.id) {
                return false;
            }

            const answer = stashReady.then(() => {
                if (kind === 'sessions') {
                    return sessionValues[message.method](...message.args).then(value => ({value}));
                } else if (kind === 'tabs') {
                    return tabs[message.method](...message.args);
                } else if (kind === 'reload') {
                    return runtime.reload();
                }

                throw new Error(`unknown request ${kind}`);
            });

            answer.then(sendResponse, e => sendResponse(wrapError(e)));

            return true;
        });
    } else if (chrome.runtime?.onMessage && typeof location === 'object'
        && isPageClosedByReload(location.href, chrome.runtime.getURL(''))) {
        // the worker is about to reload the add-on: an interface page that is not a tab closes itself
        chrome.runtime.onMessage.addListener((message, sender) => {
            if (message?.[INTERNAL_MESSAGE_KEY] === 'close-page' && sender.id === chrome.runtime.id) {
                window.close();
            }

            return false;
        });
    }

    const menuIdsWithoutItem = new Set;

    const menus = createNamespace(chrome.contextMenus, {
        ...events.menus,
        ContextType: MENU_CONTEXT_TYPE,
        ItemType: MENU_ITEM_TYPE,
        ACTION_MENU_TOP_LEVEL_LIMIT: chrome.contextMenus?.ACTION_MENU_TOP_LEVEL_LIMIT ?? 6,

        create(createProperties, callback) {
            const properties = toContextMenuProperties(createProperties);

            if (!properties || menuIdsWithoutItem.has(createProperties.parentId)) {
                menuIdsWithoutItem.add(createProperties.id);
                setTimeout(() => callback?.());
                return createProperties.id;
            }

            return chrome.contextMenus.create(properties, callback);
        },

        async update(id, updateProperties) {
            if (menuIdsWithoutItem.has(id)) {
                return;
            }

            const properties = toContextMenuProperties(updateProperties);

            if (properties) {
                await chrome.contextMenus.update(id, properties);
            }
        },

        async remove(id) {
            if (menuIdsWithoutItem.delete(id)) {
                return;
            }

            await chrome.contextMenus.remove(id);
        },

        async removeAll() {
            menuIdsWithoutItem.clear();
            await chrome.contextMenus.removeAll();
        },

        refresh() {
            return Promise.resolve();
        },
    });

    // chrome.action is per tab or global: the state of a window is drawn globally (docs/DESIGN-CHROME.md §4)
    // Ardia's action takes Firefox's windowId and svg icons; another Chromium refuses windowId in its schema, so the
    // first call asks once, and there the state of a window is drawn globally and an svg icon is the png of the add-on
    let firefoxAction;
    const browserHasFirefoxAction = () => firefoxAction ??= typeof chrome.action?.getTitle === 'function'
        ? Promise.resolve(chrome.action.getTitle({windowId: -1})).then(() => true, error => !/Unexpected property/i.test(String(error?.message ?? error)))
        : Promise.resolve(false);

    const actionCall = (method, translate = details => details, chromiumOnly = details => details) => async (details = {}) => {
        if (await browserHasFirefoxAction()) {
            return await chrome.action[method](translate(details));
        }

        return await chrome.action[method](chromiumOnly(translate(withoutKeys(details, ['windowId']))));
    };

    const browserAction = createNamespace(chrome.action, {
        ...events.browserAction,
        setTitle: actionCall('setTitle'),
        setPopup: actionCall('setPopup'),
        setBadgeText: actionCall('setBadgeText'),
        setBadgeTextColor: actionCall('setBadgeTextColor'),
        setBadgeBackgroundColor: actionCall('setBadgeBackgroundColor', details => ({
            ...details,
            color: details.color === 'transparent' ? [0, 0, 0, 0] : details.color,
        })),
        setIcon: actionCall(
            'setIcon',
            ({path, imageData, ...rest}) => imageData ? {...rest, imageData} : {...rest, path: withoutQuery(path)},
            ({path, imageData, ...rest}) => imageData ? {...rest, imageData} : {...rest, path: toPngIconPath(path)},
        ),
        enable: tabId => chrome.action.enable(Number.isInteger(tabId) ? tabId : undefined),
        disable: tabId => chrome.action.disable(Number.isInteger(tabId) ? tabId : undefined),
    });

    const notifications = createNamespace(chrome.notifications, {
        ...events.notifications,

        create(id, options) {
            if (typeof id === 'object') {
                options = id;
                id = undefined;
            }

            const properties = {
                type: 'basic',
                ...options,
                iconUrl: toPngIconPath(options.iconUrl) === PNG_ICONS ? PNG_ICONS[128] : options.iconUrl,
            };

            return id === undefined ? chrome.notifications.create(properties) : chrome.notifications.create(id, properties);
        },
    });

    const permissions = createNamespace(chrome.permissions, {
        ...events.permissions,

        async contains(request) {
            const {unknown, permissions: known} = toChromePermissions(request);
            return !unknown.length && await chrome.permissions.contains(known);
        },

        async request(request) {
            const {unknown, permissions: known} = toChromePermissions(request);
            return !unknown.length && await chrome.permissions.request(known);
        },

        async remove(request) {
            const {permissions: known} = toChromePermissions(request);
            return await chrome.permissions.remove(known);
        },
    });

    // the keys of the shim stay out of sight of the add-on (docs/DESIGN-CHROME.md §5)
    const storageArea = area => {
        const native = chrome.storage?.[area];

        return createNamespace(native, {
            ...events[`storage.${area}`],

            async get(keys) {
                const result = await native.get(keys);
                return keys === null || keys === undefined ? withoutShimKeys(result) : result;
            },

            async getKeys() {
                return (await native.getKeys()).filter(key => !isShimKey(key));
            },

            async clear() {
                const keys = typeof native.getKeys === 'function' ? await native.getKeys() : Object.keys(await native.get(null));
                await native.remove(keys.filter(key => !isShimKey(key)));
            },
        });
    };

    const storage = createNamespace(chrome.storage, {
        ...events.storage,
        local: storageArea('local'),
        sync: storageArea('sync'),
        session: storageArea('session'),
    });

    const DOWNLOAD_OPTIONS = new Set(['url', 'filename', 'conflictAction', 'saveAs', 'method', 'headers', 'body']);

    const downloads = createNamespace(chrome.downloads, {
        ...events.downloads,

        async download(options) {
            const url = await blobUrlToDataUrl(options.url);
            return await chrome.downloads.download(pickKeys({...options, url}, DOWNLOAD_OPTIONS));
        },
    });

    const runtime = createNamespace(chrome.runtime, {
        ...events.runtime,

        // the side panel of the Chromium build is Firefox's sidebar: STG knows its sidebar page by sidebar_action
        getManifest() {
            const manifest = chrome.runtime.getManifest();
            const sidebarAction = manifest.side_panel?.default_path
                ? {default_panel: chrome.runtime.getURL(manifest.side_panel.default_path), default_title: manifest.action?.default_title}
                : undefined;
            return {...manifest, browser_action: manifest.action, sidebar_action: sidebarAction};
        },

        getBrowserInfo() {
            return Promise.resolve(getBrowserInfo());
        },

        getBackgroundPage() {
            return Promise.resolve(null);
        },

        // the worker reloads the add-on: it closes the interface pages first, then writes what is pending, which would
        // die with it (docs/DESIGN-CHROME.md §6)
        async reload() {
            if (!ownsState) {
                await chrome.runtime.sendMessage({[INTERNAL_MESSAGE_KEY]: 'reload'});
                return;
            }

            await closePagesBeforeReload(chrome);
            await Promise.all([store?.flush(), flushLocalStorage()]);
            chrome.runtime.reload();
        },

        async sendMessage(...args) {
            return unwrapResponse(await chrome.runtime.sendMessage(...args));
        },
    });

    const unavailable = name => () => Promise.reject(new Error(`${name} is not available in Chromium`));

    const contextualIdentities = {
        ...events.contextualIdentities,
        query: () => Promise.resolve([]),
        get: unavailable('contextualIdentities.get'),
        create: unavailable('contextualIdentities.create'),
        update: unavailable('contextualIdentities.update'),
        remove: unavailable('contextualIdentities.remove'),
    };

    const webRequest = createNamespace(chrome.webRequest, events.webRequest ?? {});

    const overrides = {
        tabs,
        windows,
        sessions,
        menus,
        contextMenus: menus,
        browserAction,
        action: browserAction,
        notifications,
        permissions,
        storage,
        downloads,
        runtime,
        contextualIdentities,
        webRequest,
        tabGroups: createNamespace(chrome.tabGroups, events.tabGroups),
        commands: createNamespace(chrome.commands, events.commands),
        alarms: createNamespace(chrome.alarms, events.alarms),
        management: createNamespace(chrome.management, events.management),
        extensionTypes: chrome.extensionTypes ?? {ImageFormat: {JPEG: 'jpeg', PNG: 'png'}},
        types: {...chrome.types, LevelOfControl: {
            NOT_CONTROLLABLE: 'not_controllable',
            CONTROLLED_BY_OTHER_EXTENSIONS: 'controlled_by_other_extensions',
            CONTROLLABLE_BY_THIS_EXTENSION: 'controllable_by_this_extension',
            CONTROLLED_BY_THIS_EXTENSION: 'controlled_by_this_extension',
        }},
    };

    const browser = new Proxy(overrides, {
        get(own, name) {
            if (Object.hasOwn(own, name)) {
                return own[name];
            }

            return chrome[name];
        },
        has(own, name) {
            return Object.hasOwn(own, name) || name in chrome;
        },
    });

    return {
        browser,
        release: hub.release,
        ready: stashReady,
        mode: hasNativeHide ? 'native-hide' : 'stash-window',
    };
}
