import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {installLanguagePolyfills} from '../src/chrome/bootstrap.js';
import {matchSession, keepLiveRecords, SessionValueStore, STORAGE_KEY, ALIVE_KEY} from '../src/chrome/session-values.js';
import {buildVirtualTabs, planMove, filterQuery} from '../src/chrome/tab-stash.js';
import {
    createBrowser,
    toContextMenuProperties,
    toChromePermissions,
    toFirefoxTab,
    withoutShimKeys,
    EventHub,
    DEFAULT_COOKIE_STORE_ID,
    INTERNAL_MESSAGE_KEY,
    isPageClosedByReload,
} from '../src/chrome/shim.js';
import {createLocalStorage, KEY_PREFIX} from '../src/chrome/local-storage.js';
import {STASH_PAGE} from '../src/chrome/tab-stash.js';
import {toChromeManifest} from '../src/chrome/build/manifest.js';

installLanguagePolyfills();

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function createEvent() {
    const listeners = new Set;

    return {
        listeners,
        addListener(listener) {
            listeners.add(listener);
        },
        removeListener(listener) {
            listeners.delete(listener);
        },
        hasListener(listener) {
            return listeners.has(listener);
        },
        fire(...args) {
            let result;

            for (const listener of listeners) {
                result = listener(...args);
            }

            return result;
        },
    };
}

function createStorageArea() {
    const data = new Map;
    const onChanged = createEvent();

    return {
        data,
        onChanged,
        async get(keys) {
            if (keys === null || keys === undefined) {
                return Object.fromEntries(data);
            }

            return Object.fromEntries([keys].flat().filter(key => data.has(key)).map(key => [key, structuredClone(data.get(key))]));
        },
        async getKeys() {
            return [...data.keys()];
        },
        async set(items) {
            for (const [key, value] of Object.entries(items)) {
                data.set(key, structuredClone(value));
            }
        },
        async remove(keys) {
            [keys].flat().forEach(key => data.delete(key));
        },
    };
}

// a Chromium: tabs, windows and storage, enough for the shim
function createChrome({tabs = [], withHide = false, local = createStorageArea(), session = createStorageArea(), windowTypes = {}} = {}) {
    const state = {tabs: tabs.map(tab => ({hidden: false, active: false, pinned: false, ...tab}))};
    const events = {};
    const event = name => events[name] ??= createEvent();

    const chrome = {
        state,
        events,
        runtime: {
            id: 'own-id',
            getURL: path => `chrome-extension://own-id/${path}`,
            getManifest: () => ({action: {default_title: 'STG'}}),
            onMessage: event('runtime.onMessage'),
            onMessageExternal: event('runtime.onMessageExternal'),
            sent: [],
            async sendMessage(message) {
                this.sent.push(message);
            },
            reloads: [],
            reload() {
                chrome.runtime.reloads.push({tabs: state.tabs.map(tab => tab.url), local: structuredClone(Object.fromEntries(local.data))});
            },
            async getContexts() {
                return [
                    {contextType: 'BACKGROUND', documentUrl: 'chrome-extension://own-id/background.js', tabId: -1},
                    ...state.tabs.filter(tab => tab.url.startsWith('chrome-extension://own-id/'))
                        .map(tab => ({contextType: 'TAB', documentUrl: tab.url, tabId: tab.id})),
                ];
            },
        },
        storage: {local, session, sync: createStorageArea(), onChanged: event('storage.onChanged')},
        windows: {
            WINDOW_ID_CURRENT: -2,
            getAll: async ({windowTypes: types} = {}) => [...new Set(state.tabs.map(tab => tab.windowId))]
                .map(id => ({id, type: windowTypes[id] ?? 'normal'}))
                .filter(win => !types || types.includes(win.type)),
            get: async id => ({id, type: 'normal'}),
            getLastFocused: async () => ({id: state.tabs[0]?.windowId, type: 'normal'}),
            onCreated: event('windows.onCreated'),
            onRemoved: event('windows.onRemoved'),
            onFocusChanged: event('windows.onFocusChanged'),
        },
        tabs: {
            TAB_ID_NONE: -1,
            async query(queryInfo = {}) {
                return state.tabs.filter(tab => Object.entries(queryInfo).every(([key, value]) => tab[key] === value)).map(tab => ({...tab}));
            },
            async get(id) {
                const tab = state.tabs.find(tab => tab.id === id);

                if (!tab) {
                    throw new Error(`No tab with id: ${id}.`);
                }

                return {...tab};
            },
            async create({windowId, url = 'chrome://newtab/'}) {
                const tab = {id: Math.max(0, ...state.tabs.map(tab => tab.id)) + 1, windowId, url, hidden: false, active: true, pinned: false,
                    index: state.tabs.filter(tab => tab.windowId === windowId).length};
                state.tabs.push(tab);
                return {...tab};
            },
            async remove(ids) {
                const removed = new Set([ids].flat());
                // the browser takes the page down a moment after the call
                setTimeout(() => state.tabs = state.tabs.filter(tab => !removed.has(tab.id)), 20);
            },
            async move(ids, {index}) {
                const moved = [ids].flat().map(id => ({...state.tabs.find(tab => tab.id === id), index}));
                return Array.isArray(ids) ? moved : moved[0];
            },
            onCreated: event('tabs.onCreated'),
            onUpdated: event('tabs.onUpdated'),
            onActivated: event('tabs.onActivated'),
            onHighlighted: event('tabs.onHighlighted'),
            onMoved: event('tabs.onMoved'),
            onAttached: event('tabs.onAttached'),
            onDetached: event('tabs.onDetached'),
            onRemoved: event('tabs.onRemoved'),
            onReplaced: event('tabs.onReplaced'),
            onZoomChange: event('tabs.onZoomChange'),
        },
        contextMenus: {
            created: [],
            create(properties, callback) {
                this.created.push(properties);
                setTimeout(() => callback?.());
                return properties.id;
            },
            onClicked: event('contextMenus.onClicked'),
        },
        permissions: {
            contains: async () => true,
            onAdded: event('permissions.onAdded'),
            onRemoved: event('permissions.onRemoved'),
        },
    };

    if (withHide) {
        // the rules of Firefox: the active and the pinned tabs are not hidden, the result is the ids hidden
        chrome.tabs.hide = async ids => {
            const hidden = [];

            for (const tab of state.tabs.filter(tab => ids.includes(tab.id) && !tab.active && !tab.pinned && !tab.hidden)) {
                tab.hidden = true;
                hidden.push(tab.id);
                chrome.tabs.onUpdated.fire(tab.id, {hidden: true}, {...tab});
            }

            return hidden;
        };
        chrome.tabs.show = async ids => {
            const shown = [];

            for (const tab of state.tabs.filter(tab => ids.includes(tab.id) && tab.hidden)) {
                tab.hidden = false;
                shown.push(tab.id);
                chrome.tabs.onUpdated.fire(tab.id, {hidden: false}, {...tab});
            }

            return shown;
        };
    }

    return chrome;
}

describe('session values: matching the records of the previous browser session', () => {
    test('a window takes its tabs by url in index order, duplicates one by one', () => {
        const state = {
            tabs: {
                1: {url: 'https://a/', windowId: 10, index: 0, values: {groupId: 'g1'}},
                2: {url: 'https://b/', windowId: 10, index: 1, values: {groupId: 'g1'}},
                3: {url: 'https://b/', windowId: 10, index: 2, values: {groupId: 'g2'}},
            },
            windows: {10: {values: {groupId: 'g1'}}},
        };
        const live = [
            {id: 101, url: 'https://a/', windowId: 7, index: 0},
            {id: 102, url: 'https://b/', windowId: 7, index: 1},
            {id: 103, url: 'https://b/', windowId: 7, index: 2},
        ];

        const result = matchSession(state, live);

        assert.deepEqual(result.tabs[101].values, {groupId: 'g1'});
        assert.deepEqual(result.tabs[102].values, {groupId: 'g1'});
        assert.deepEqual(result.tabs[103].values, {groupId: 'g2'});
        assert.deepEqual(result.windows[7].values, {groupId: 'g1'});
    });

    test('a New Tab that comes back under another empty address still anchors its window', () => {
        const state = {
            tabs: {
                1: {url: 'chrome://newtab/', windowId: 1, index: 0, values: {groupId: 'ga'}},
                2: {url: 'https://a1/', windowId: 1, index: 1, values: {groupId: 'ga'}},
                3: {url: 'https://b1/', windowId: 1, index: 2, values: {groupId: 'gb'}},
            },
            windows: {1: {values: {groupId: 'ga'}}},
        };
        const live = [
            {id: 11, url: 'about:blank', windowId: 50, index: 0},
            {id: 12, url: 'https://b1/', windowId: 52, index: 0},
            {id: 13, url: 'https://a1/', windowId: 54, index: 0},
        ];

        const result = matchSession(state, live);

        assert.equal(result.windows[50]?.values.groupId, 'ga');
        assert.equal(result.windows[52], undefined);
        assert.deepEqual(result.tabs[11].values, {groupId: 'ga'});
        assert.deepEqual(result.tabs[13].values, {groupId: 'ga'});
        assert.deepEqual(result.tabs[12].values, {groupId: 'gb'});
    });

    test('when every live tab has a window of its own, the window takes the one holding its own group', () => {
        const state = {
            tabs: {
                1: {url: 'https://g1/', windowId: 1, index: 0, values: {groupId: 'gg'}},
                2: {url: 'https://a1/', windowId: 1, index: 1, values: {groupId: 'ga'}},
                3: {url: 'https://a2/', windowId: 1, index: 2, values: {groupId: 'ga'}},
                4: {url: 'https://b1/', windowId: 1, index: 3, values: {groupId: 'gb'}},
            },
            windows: {1: {values: {groupId: 'ga'}}},
        };
        const live = [
            {id: 11, url: 'https://b1/', windowId: 50, index: 0},
            {id: 12, url: 'https://g1/', windowId: 52, index: 0},
            {id: 13, url: 'https://a1/', windowId: 54, index: 0},
            {id: 14, url: 'https://a2/', windowId: 56, index: 0},
        ];

        const result = matchSession(state, live);

        assert.equal(result.windows[54]?.values.groupId, 'ga');
        assert.equal(result.windows[50], undefined);
        assert.deepEqual(result.tabs[11].values, {groupId: 'gb'});
        assert.deepEqual(result.tabs[14].values, {groupId: 'ga'});
    });

    test('two windows pair by the overlap of their urls, not by their order', () => {
        const state = {
            tabs: {
                1: {url: 'https://x/', windowId: 1, index: 0, values: {groupId: 'gx'}},
                2: {url: 'https://shared/', windowId: 1, index: 1, values: {groupId: 'gx'}},
                3: {url: 'https://y/', windowId: 2, index: 0, values: {groupId: 'gy'}},
                4: {url: 'https://shared/', windowId: 2, index: 1, values: {groupId: 'gy'}},
            },
            windows: {1: {values: {groupId: 'gx'}}, 2: {values: {groupId: 'gy'}}},
        };
        const live = [
            {id: 11, url: 'https://y/', windowId: 50, index: 0},
            {id: 12, url: 'https://shared/', windowId: 50, index: 1},
            {id: 13, url: 'https://x/', windowId: 60, index: 0},
            {id: 14, url: 'https://shared/', windowId: 60, index: 1},
        ];

        const result = matchSession(state, live);

        assert.equal(result.windows[50].values.groupId, 'gy');
        assert.equal(result.windows[60].values.groupId, 'gx');
        assert.equal(result.tabs[12].values.groupId, 'gy');
        assert.equal(result.tabs[14].values.groupId, 'gx');
    });

    test('a record without a live tab is dropped, a live tab without a record gets nothing, the hidden flag travels', () => {
        const state = {
            tabs: {
                1: {url: 'https://gone/', windowId: 1, index: 0, values: {groupId: 'g'}},
                2: {url: 'https://kept/', windowId: 1, index: 1, hidden: true, values: {groupId: 'g'}},
            },
            windows: {},
        };
        const result = matchSession(state, [
            {id: 5, url: 'https://kept/', windowId: 9, index: 0},
            {id: 6, url: 'https://new/', windowId: 9, index: 1},
        ]);

        assert.deepEqual(Object.keys(result.tabs), ['5']);
        assert.equal(result.tabs[5].hidden, true);
    });

    test('after a reload of the add-on a record stays with its tab while the url is the same', () => {
        const state = {
            tabs: {
                1: {url: 'https://a/', windowId: 1, index: 0, values: {groupId: 'g'}},
                2: {url: 'https://old/', windowId: 1, index: 1, values: {groupId: 'g'}},
            },
            windows: {1: {values: {groupId: 'g'}}},
        };
        const {kept, stale} = keepLiveRecords(state, [
            {id: 1, url: 'https://a/', windowId: 1, index: 0},
            {id: 2, url: 'https://other/', windowId: 1, index: 1},
        ]);

        assert.deepEqual(Object.keys(kept.tabs), ['1']);
        assert.deepEqual(Object.keys(stale.tabs), ['2']);
        assert.deepEqual(Object.keys(stale.windows), ['1']);
    });
});

describe('session values: the store', () => {
    test('values are kept per tab and window, saved to storage.local, removed', async () => {
        const chrome = createChrome({tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}]});
        const store = new SessionValueStore(chrome);
        await store.ready;

        store.setTabValue(await chrome.tabs.get(1), 'groupId', 'g1');
        store.setWindowValue(1, 'groupId', 'g1');
        assert.equal(store.getTabValue(1, 'groupId'), 'g1');
        assert.equal(store.getWindowValue(1, 'groupId'), 'g1');

        await store.flush();
        assert.equal(chrome.storage.local.data.get(STORAGE_KEY).tabs[1].values.groupId, 'g1');

        store.removeTabValue(1, 'groupId');
        assert.equal(store.getTabValue(1, 'groupId'), undefined);
        assert.equal(chrome.storage.session.data.get(ALIVE_KEY), true);
    });

    test('a stored value of a tab is a copy: changing the object read does not change the store', async () => {
        const chrome = createChrome({tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}]});
        const store = new SessionValueStore(chrome);
        await store.ready;

        const value = {list: [1]};
        store.setTabValue(await chrome.tabs.get(1), 'thumbnail', value);
        value.list.push(2);
        store.getTabValue(1, 'thumbnail').list.push(3);

        assert.deepEqual(store.getTabValue(1, 'thumbnail'), {list: [1]});
    });

    test('a new browser session matches the stored records to the new tabs and lists the tabs that were hidden', async () => {
        const local = createStorageArea();
        await local.set({[STORAGE_KEY]: {
            tabs: {
                1: {url: 'https://a/', windowId: 1, index: 0, hidden: false, values: {groupId: 'g1'}},
                2: {url: 'https://b/', windowId: 1, index: 1, hidden: true, values: {groupId: 'g2'}},
            },
            windows: {1: {values: {groupId: 'g1'}}},
        }});
        const chrome = createChrome({local, tabs: [
            {id: 31, windowId: 30, index: 0, url: 'https://a/'},
            {id: 32, windowId: 30, index: 1, url: 'https://b/'},
        ]});

        const store = new SessionValueStore(chrome);
        await store.ready;

        assert.equal(store.getTabValue(31, 'groupId'), 'g1');
        assert.equal(store.getTabValue(32, 'groupId'), 'g2');
        assert.equal(store.getWindowValue(30, 'groupId'), 'g1');
        assert.deepEqual(store.tabsToHideAgain, [32]);
    });

    test('after a reload of the add-on the tabs the browser showed are listed to hide again', async () => {
        const local = createStorageArea();
        await local.set({[STORAGE_KEY]: {
            tabs: {
                1: {url: 'https://a/', windowId: 1, index: 0, hidden: true, values: {groupId: 'g'}},
                2: {url: 'https://b/', windowId: 1, index: 1, hidden: true, values: {groupId: 'g'}},
                3: {url: 'https://c/', windowId: 1, index: 2, hidden: false, values: {groupId: 'h'}},
            },
            windows: {},
        }});
        const chrome = createChrome({local, tabs: [
            {id: 1, windowId: 1, index: 0, url: 'https://a/', hidden: false},
            {id: 2, windowId: 1, index: 1, url: 'https://b/', hidden: true},
            {id: 3, windowId: 1, index: 2, url: 'https://c/', hidden: false},
        ]});

        const store = new SessionValueStore(chrome);
        await store.ready;

        assert.equal(store.getTabValue(1, 'groupId'), 'g');
        assert.deepEqual(store.tabsToHideAgain, [1]);
    });

    test('a closing window keeps the values of its tabs for the next session, a closed tab loses them', async () => {
        const chrome = createChrome({tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}, {id: 2, windowId: 1, index: 1, url: 'https://b/'}]});
        const store = new SessionValueStore(chrome);
        await store.ready;

        store.setTabValue(await chrome.tabs.get(1), 'groupId', 'g');
        store.setTabValue(await chrome.tabs.get(2), 'groupId', 'g');
        store.forgetTab(1, false);
        store.forgetTab(2, true);

        assert.equal(store.getTabValue(1, 'groupId'), undefined);
        assert.equal(store.getTabValue(2, 'groupId'), 'g');
    });
});

describe('tab stash: the virtual windows of a Chromium without tabs.hide', () => {
    const isMarker = tab => tab.url === 'marker';
    const homeOf = new Map([[200, 100]]);
    const real = [
        {id: 1, windowId: 100, index: 0, url: 'https://v1/'},
        {id: 2, windowId: 100, index: 1, url: 'https://v2/'},
        {id: 9, windowId: 200, index: 0, url: 'marker'},
        {id: 3, windowId: 200, index: 1, url: 'https://h1/'},
        {id: 4, windowId: 200, index: 2, url: 'https://h2/'},
    ];

    test('a hidden tab shows in its home window after the visible tabs, the marker page is not a tab', () => {
        const virtual = buildVirtualTabs(real, homeOf, isMarker);

        assert.deepEqual(virtual.map(tab => [tab.id, tab.windowId, tab.index, tab.hidden]), [
            [1, 100, 0, false],
            [2, 100, 1, false],
            [3, 100, 2, true],
            [4, 100, 3, true],
        ]);
        assert.equal(virtual.find(tab => tab.id === 3).active, false);
    });

    test('a query by hidden and by window reads the virtual view', () => {
        const virtual = buildVirtualTabs(real, homeOf, isMarker);

        assert.deepEqual(filterQuery(virtual, {hidden: true}).map(tab => tab.id), [3, 4]);
        assert.deepEqual(filterQuery(virtual, {windowId: 100, hidden: false}).map(tab => tab.id), [1, 2]);
        assert.deepEqual(filterQuery(virtual, {windowId: 200}).map(tab => tab.id), []);
    });

    test('a move keeps a visible tab among the visible ones and a hidden tab among the hidden ones', () => {
        assert.deepEqual(planMove({hidden: false, virtualIndex: 1, visibleCount: 2}), {index: 1});
        assert.deepEqual(planMove({hidden: false, virtualIndex: 5, visibleCount: 2}), {index: -1});
        assert.deepEqual(planMove({hidden: true, virtualIndex: 3, visibleCount: 2}), {index: 2});
        assert.deepEqual(planMove({hidden: true, virtualIndex: 0, visibleCount: 2}), {index: 1});
        assert.deepEqual(planMove({hidden: true, virtualIndex: -1, visibleCount: 2}), {index: -1});
    });
});

describe('the browser namespace over chrome', () => {
    test('a tab reads as Firefox describes it', () => {
        const tab = toFirefoxTab({id: 1, url: '', pendingUrl: 'https://p/'});

        assert.equal(tab.url, 'https://p/');
        assert.equal(tab.hidden, false);
        assert.equal(tab.cookieStoreId, DEFAULT_COOKIE_STORE_ID);
    });

    test('menus: Firefox contexts map to Chromium ones, an item without any is not created', () => {
        assert.deepEqual(toContextMenuProperties({id: 'a', title: 'A', contexts: ['browser_action', 'page'], icons: {16: 'x'}}),
            {id: 'a', title: 'A', contexts: ['action', 'page']});
        assert.equal(toContextMenuProperties({id: 'b', contexts: ['tab', 'bookmark']}), null);
    });

    test('menus: a browser with tab menus (Ardia) keeps the tab context and the item icons', () => {
        assert.deepEqual(toContextMenuProperties({id: 'a', title: 'A', contexts: ['tab'], icons: {16: 'icons/x.svg'}}, true),
            {id: 'a', title: 'A', contexts: ['tab'], icons: {16: 'icons/x.svg'}});
        assert.deepEqual(toContextMenuProperties({id: 'b', contexts: ['tab', 'bookmark', 'link']}, true),
            {id: 'b', contexts: ['tab', 'link']});
        assert.equal(toContextMenuProperties({id: 'c', contexts: ['bookmark']}, true), null);
        assert.deepEqual(toContextMenuProperties({id: 'd', parentId: 'a', icons: {16: 'x.png'}}, true), {id: 'd', parentId: 'a', icons: {16: 'x.png'}});
    });

    test('permissions: a Firefox-only permission is never granted, menus is contextMenus', () => {
        assert.deepEqual(toChromePermissions({permissions: ['menus', 'bookmarks']}).permissions.permissions, ['contextMenus', 'bookmarks']);
        assert.deepEqual(toChromePermissions({permissions: ['browserSettings']}).unknown, ['browserSettings']);
    });

    test('the keys of the shim stay out of sight', () => {
        assert.deepEqual(withoutShimKeys({'chromeShim:x': 1, groups: []}), {groups: []});
    });

    test('the events wait for the release and come in their order', async () => {
        const {promise: ready, resolve} = Promise.withResolvers();
        const hub = new EventHub(ready);
        const seen = [];
        const event = {dispatch: args => seen.push(args[0])};

        hub.feed(event, [1]);
        hub.feed(event, [2], async args => {
            await wait(5);
            return [args];
        });
        hub.feed(event, [3]);
        await wait(10);
        assert.deepEqual(seen, []);

        hub.release();
        resolve();
        await hub.settle();
        assert.deepEqual(seen, [1, 2, 3]);
    });

    test('tabs.hide of the browser is used when it has one, with its events before the call resolves', async () => {
        const chrome = createChrome({withHide: true, tabs: [
            {id: 1, windowId: 1, index: 0, url: 'https://a/', active: true},
            {id: 2, windowId: 1, index: 1, url: 'https://b/'},
        ]});
        const {browser, release, ready, mode} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        const events = [];
        browser.tabs.onUpdated.addListener((tabId, changeInfo) => events.push([tabId, changeInfo.hidden]));

        assert.equal(mode, 'native-hide');
        assert.deepEqual(await browser.tabs.hide([1, 2]), [2]);
        assert.deepEqual(events, [[2, true]]);
        assert.deepEqual((await browser.tabs.query({hidden: true})).map(tab => tab.id), [2]);
    });

    const actionChrome = firefoxAction => {
        const chrome = createChrome({withHide: true, tabs: []});
        chrome.action = {
            calls: [],
            async getTitle(details) {
                if (!firefoxAction && 'windowId' in details) {
                    throw new Error("Error at parameter 'details': Unexpected property: 'windowId'.");
                }
                throw new Error(`No window with id: ${details.windowId}.`);
            },
            async setIcon(details) { this.calls.push(['setIcon', details]); },
            async setTitle(details) { this.calls.push(['setTitle', details]); },
        };
        return chrome;
    };

    test('in Ardia a window keeps its own action icon and title, svg included', async () => {
        const chrome = actionChrome(true);
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await browser.browserAction.setTitle({title: 'Alpha', windowId: 7});
        await browser.browserAction.setIcon({path: 'data:image/svg+xml;base64,PHN2Zy8+', windowId: 7});
        await browser.browserAction.setIcon({path: 'icons/icon.svg?nocache'});
        assert.deepEqual(chrome.action.calls, [
            ['setTitle', {title: 'Alpha', windowId: 7}],
            ['setIcon', {path: 'data:image/svg+xml;base64,PHN2Zy8+', windowId: 7}],
            ['setIcon', {path: 'icons/icon.svg'}],
        ]);
    });

    test('in another Chromium the action is global and an svg icon is the png of the add-on', async () => {
        const chrome = actionChrome(false);
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await browser.browserAction.setTitle({title: 'Alpha', windowId: 7});
        await browser.browserAction.setIcon({path: 'data:image/svg+xml;base64,PHN2Zy8+', windowId: 7});
        assert.deepEqual(chrome.action.calls[0], ['setTitle', {title: 'Alpha'}]);
        assert.equal(chrome.action.calls[1][1].windowId, undefined);
        assert.notEqual(chrome.action.calls[1][1].path, 'data:image/svg+xml;base64,PHN2Zy8+');
    });

    test('getManifest names the side panel as the sidebar, so the sidebar page knows itself', async () => {
        const chrome = createChrome({withHide: true, tabs: []});
        chrome.runtime.getManifest = () => ({action: {default_title: 'STG'}, side_panel: {default_path: 'popup/popup.html#sidebar'}});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        assert.deepEqual(browser.runtime.getManifest().sidebar_action, {default_panel: 'chrome-extension://own-id/popup/popup.html#sidebar', default_title: 'STG'});
        chrome.runtime.getManifest = () => ({action: {default_title: 'STG'}});
        assert.equal(browser.runtime.getManifest().sidebar_action, undefined);
    });

    test('a query of another container finds nothing, a query of the default one finds every tab', async () => {
        const chrome = createChrome({withHide: true, tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}]});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        assert.deepEqual(await browser.tabs.query({cookieStoreId: 'firefox-container-1'}), []);
        assert.equal((await browser.tabs.query({cookieStoreId: DEFAULT_COOKIE_STORE_ID})).length, 1);
        assert.deepEqual(await browser.tabs.query({url: 'moz-extension://*/page.html'}), []);
    });

    test('the session values of Firefox live in the store of the worker', async () => {
        const chrome = createChrome({withHide: true, tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}]});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await browser.sessions.setTabValue(1, 'groupId', 'g');
        await browser.sessions.setWindowValue(1, 'groupId', 'g');
        assert.equal(await browser.sessions.getTabValue(1, 'groupId'), 'g');
        assert.equal(await browser.sessions.getWindowValue(1, 'groupId'), 'g');
        await browser.sessions.removeTabValue(1, 'groupId');
        assert.equal(await browser.sessions.getTabValue(1, 'groupId'), undefined);
    });

    test('windows.update with only a title preface changes nothing and does not fail for a window that closed', async () => {
        const chrome = createChrome({withHide: true, tabs: [{id: 1, windowId: 1, index: 0, url: 'https://a/'}]});
        const updates = [];
        chrome.windows.get = async id => {
            if (id !== 1) {
                throw new Error(`No window with id: ${id}.`);
            }

            return {id, type: 'normal'};
        };
        chrome.windows.update = async (id, properties) => updates.push([id, properties]);
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        assert.deepEqual(await browser.windows.update(1, {titlePreface: 'A - '}), {id: 1, type: 'normal'});
        assert.equal(await browser.windows.update(7, {titlePreface: ''}), null);
        assert.deepEqual(updates, []);
    });

    test('a Firefox menu item lands in contextMenus, its children skipped with it', async () => {
        const chrome = createChrome({withHide: true});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await new Promise(resolve => browser.menus.create({id: 'tab-root', title: 'T', contexts: ['tab']}, resolve));
        await new Promise(resolve => browser.menus.create({id: 'tab-child', parentId: 'tab-root', title: 'C', contexts: ['all']}, resolve));
        await new Promise(resolve => browser.menus.create({id: 'action', title: 'A', contexts: ['browser_action']}, resolve));

        assert.deepEqual(chrome.contextMenus.created.map(item => [item.id, item.contexts]), [['action', ['action']]]);
    });
});

describe('runtime.reload: no page of the interface lives through it (docs/DESIGN-CHROME.md §6)', () => {
    const page = path => `chrome-extension://own-id/${path}`;

    test('the pages kept are the help pages and the stash markers, the interface pages are closed', () => {
        const base = page('');

        assert.ok(isPageClosedByReload(page('popup/popup.html'), base));
        assert.ok(isPageClosedByReload(page('options/options.html#backup'), base));
        assert.ok(isPageClosedByReload(page('manage/manage.html'), base));
        assert.ok(!isPageClosedByReload(page('help/stg-unsupported-url.html?url=x'), base));
        assert.ok(!isPageClosedByReload(page(STASH_PAGE), base));
        assert.ok(!isPageClosedByReload('https://a/popup/popup.html', base));
    });

    test('the worker closes the interface pages, waits until they are gone, writes what is pending, then reloads', async () => {
        const chrome = createChrome({withHide: true, windowTypes: {2: 'popup'}, tabs: [
            {id: 1, windowId: 1, index: 0, url: 'https://a/', active: true},
            {id: 2, windowId: 1, index: 1, url: page('options/options.html')},
            {id: 3, windowId: 1, index: 2, url: page('help/stg-unsupported-url.html?url=x')},
            {id: 4, windowId: 2, index: 0, url: page('popup/popup.html')},
        ]});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await browser.sessions.setTabValue(1, 'groupId', 'g');
        await browser.runtime.reload();

        assert.equal(chrome.runtime.reloads.length, 1);
        const [{tabs, local}] = chrome.runtime.reloads;
        assert.deepEqual(tabs, ['https://a/', page('help/stg-unsupported-url.html?url=x')]);
        assert.equal(local[STORAGE_KEY].tabs[1].values.groupId, 'g');
        assert.deepEqual(chrome.runtime.sent, [{[INTERNAL_MESSAGE_KEY]: 'close-page'}]);
    });

    test('a normal window holding only interface pages gets a new tab first, so it stays open', async () => {
        const chrome = createChrome({withHide: true, tabs: [
            {id: 1, windowId: 1, index: 0, url: page('options/options.html'), active: true},
            {id: 2, windowId: 2, index: 0, url: 'https://a/', active: true},
        ]});
        const {browser, release, ready} = createBrowser(chrome, {isWorker: true});
        await ready;
        release();

        await browser.runtime.reload();

        assert.deepEqual(chrome.runtime.reloads[0].tabs, ['https://a/', 'chrome://newtab/']);
        assert.deepEqual(chrome.state.tabs.map(tab => tab.windowId).sort(), [1, 2]);
    });

    test('a page hands the reload to the worker', async () => {
        const chrome = createChrome({withHide: true});
        const {browser} = createBrowser(chrome, {isWorker: false});

        await browser.runtime.reload();

        assert.deepEqual(chrome.runtime.sent, [{[INTERNAL_MESSAGE_KEY]: 'reload'}]);
        assert.equal(chrome.runtime.reloads.length, 0);
    });
});

describe('localStorage for the worker', () => {
    test('a value is a string, kept and written through, deleted and listed', () => {
        const writes = [];
        const {storage, applyExternalChange} = createLocalStorage({a: '1'}, (name, value) => writes.push([name, value]));

        storage.b = 2;
        storage.setItem('c', 'x');
        delete storage.a;
        applyExternalChange('d', '"from a page"');

        assert.equal(storage.b, '2');
        assert.equal(storage.getItem('c'), 'x');
        assert.equal(storage.getItem('a'), null);
        assert.deepEqual(Object.keys(storage).sort(), ['b', 'c', 'd']);
        assert.deepEqual(writes, [['b', '2'], ['c', 'x'], ['a', null]]);
        assert.ok(KEY_PREFIX.startsWith('chromeShim:'));
    });
});

describe('the manifest of the Chromium build', () => {
    const source = JSON.parse(fs.readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8'));
    const manifest = toChromeManifest(source);

    test('MV3 with a service worker and the action', () => {
        assert.equal(manifest.manifest_version, 3);
        assert.deepEqual(manifest.background, {service_worker: 'background.js'});
        assert.equal(manifest.action.default_popup, source.browser_action.default_popup);
        assert.ok(manifest.commands._execute_action);
        assert.equal(manifest.commands._execute_browser_action, undefined);
        assert.equal(manifest.commands._execute_sidebar_action, undefined);
        assert.equal(manifest.sidebar_action, undefined);
    });

    test('the Firefox sidebar is the side panel, with its permission', () => {
        assert.deepEqual(manifest.side_panel, {default_path: source.sidebar_action.default_panel});
        assert.ok(manifest.permissions.includes('sidePanel'));
        assert.equal(toChromeManifest({...source, sidebar_action: undefined}).side_panel, undefined);
        assert.ok(!toChromeManifest({...source, sidebar_action: undefined}).permissions.includes('sidePanel'));
    });

    test('no permission Chromium does not know, the hosts apart', () => {
        const firefoxOnly = ['tabHide', 'contextualIdentities', 'menus', 'webRequestBlocking', 'browserSettings', 'nativeMessaging', '<all_urls>'];

        for (const permission of [...manifest.permissions, ...manifest.optional_permissions]) {
            assert.ok(!firefoxOnly.includes(permission), permission);
        }

        assert.ok(manifest.permissions.includes('contextMenus'));
        assert.ok(manifest.permissions.includes('tabs'));
        assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
    });

    test('every icon is a png in the build', () => {
        for (const file of [...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)]) {
            assert.match(file, /\.png$/);
            assert.ok(fs.existsSync(new URL(`../src/${file}`, import.meta.url)), file);
        }
    });
});

describe('the Chromium bundle', () => {
    const dist = new URL('../dist-chrome/', import.meta.url);
    const built = fs.existsSync(dist);
    // npm run test-chrome builds the bundle first: there a missing bundle fails the check instead of skipping it
    const required = process.env.npm_lifecycle_event === 'test-chrome';

    test('no eval and no new Function: the CSP of MV3 forbids them', {skip: !built && !required && 'no dist-chrome: npm run test-chrome builds it and runs this check'}, () => {
        assert.ok(built, 'dist-chrome is missing');
        const files = fs.readdirSync(dist, {recursive: true}).filter(file => file.endsWith('.js'));
        assert.ok(files.length > 0);

        for (const file of files) {
            const code = fs.readFileSync(new URL(file.split(path.sep).join('/'), dist), 'utf8');
            assert.doesNotMatch(code, /new Function\s*\(|(?<![\w.$])eval\s*\(/, file);
        }
    });

    test('the welcome page has no screencast of Firefox', {skip: !built && !required && 'no dist-chrome: npm run test-chrome builds it and runs this check'}, () => {
        assert.ok(built, 'dist-chrome is missing');
        const welcome = fs.readFileSync(new URL('help/welcome.html', dist), 'utf8');
        assert.doesNotMatch(welcome, /<picture|welcome-(?:light|dark)\.gif/);
        assert.match(welcome, /__MSG_helpPageWelcomeDescription__/);
        assert.deepEqual(fs.readdirSync(new URL('help/', dist)).filter(file => /^welcome-.*\.gif$/.test(file)), []);
    });
});
