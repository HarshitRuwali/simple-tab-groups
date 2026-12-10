// sessions.setTabValue / setWindowValue for Chromium: the values live in storage.local, keyed by the ids of this
// browser session, and are matched to the new ids after a restart (docs/DESIGN-CHROME.md §3)

export const STORAGE_KEY = 'chromeShim:sessionValues';
export const ALIVE_KEY = 'chromeShim:sessionValuesAlive';
export const TRACE_KEY = 'chromeShim:trace';

const VALUE_SAVE_DELAY = 50;
const LOAD_ATTEMPTS = 10;
const LOAD_RETRY_DELAY = 300;
const TRACK_SAVE_DELAY = 500;

export function createEmptyState() {
    return {tabs: {}, windows: {}};
}

// the stored records of the previous browser session → the live tabs of this one: a window takes the old window whose urls
// overlap it most, the tabs inside a pair of windows are matched by url in index order, the rest by url anywhere
export function matchSession(state, liveTabs) {
    const oldTabs = Object.entries(state.tabs).map(([id, record]) => ({id: Number(id), ...record}));
    const result = createEmptyState();
    const usedLive = new Set;
    const windowMap = new Map; // old window id → live window id

    const liveByWindow = groupBy(liveTabs, tab => tab.windowId);
    const oldByWindow = groupBy(oldTabs, tab => tab.windowId);

    // pair the windows by the overlap of their urls
    {
        const pairs = [];

        for (const [oldWindowId, olds] of oldByWindow) {
            const windowGroupId = state.windows[oldWindowId]?.values?.groupId;
            const groupOlds = windowGroupId ? olds.filter(old => old.values?.groupId === windowGroupId) : [];

            for (const [liveWindowId, lives] of liveByWindow) {
                const score = countUrlOverlap(olds, lives);

                if (score) {
                    pairs.push({oldWindowId, liveWindowId, score, groupScore: countUrlOverlap(groupOlds, lives)});
                }
            }
        }

        // a browser that gives every tab its own window ties every pair at one: the window's own group breaks the tie
        pairs.sort((a, b) => b.score - a.score || b.groupScore - a.groupScore || a.oldWindowId - b.oldWindowId);

        const takenLive = new Set;

        for (const {oldWindowId, liveWindowId} of pairs) {
            if (!windowMap.has(oldWindowId) && !takenLive.has(liveWindowId)) {
                windowMap.set(oldWindowId, liveWindowId);
                takenLive.add(liveWindowId);
            }
        }
    }

    const assign = (old, live) => {
        usedLive.add(live.id);
        result.tabs[live.id] = {
            url: live.url,
            windowId: live.windowId,
            index: live.index,
            hidden: old.hidden ?? false,
            values: old.values,
        };
    };

    // tabs inside the paired windows
    for (const [oldWindowId, liveWindowId] of windowMap) {
        const lives = (liveByWindow.get(liveWindowId) ?? []).toSorted(byIndex);
        const olds = oldByWindow.get(oldWindowId).toSorted(byIndex);
        const queues = groupBy(lives, tab => matchKey(tab.url));

        for (const old of olds) {
            const live = queues.get(matchKey(old.url))?.find(tab => !usedLive.has(tab.id));

            if (live) {
                assign(old, live);
                old.matched = true;
            }
        }
    }

    // the rest by url anywhere
    {
        const queues = groupBy(liveTabs.toSorted((a, b) => a.windowId - b.windowId || byIndex(a, b)), tab => matchKey(tab.url));

        for (const old of oldTabs.toSorted((a, b) => a.windowId - b.windowId || byIndex(a, b))) {
            if (!old.matched) {
                const live = queues.get(matchKey(old.url))?.find(tab => !usedLive.has(tab.id));

                if (live) {
                    assign(old, live);
                }
            }
        }
    }

    for (const [oldWindowId, liveWindowId] of windowMap) {
        const values = state.windows[oldWindowId]?.values;

        if (values) {
            result.windows[liveWindowId] = {values};
        }
    }

    return result;
}

// after a reload of the add-on the ids are the same: a record whose tab is still there with the same url stays as it is
export function keepLiveRecords(state, liveTabs) {
    const liveById = new Map(liveTabs.map(tab => [tab.id, tab]));
    const kept = createEmptyState();
    const stale = createEmptyState();

    for (const [id, record] of Object.entries(state.tabs)) {
        const live = liveById.get(Number(id));

        if (live && live.url === record.url) {
            kept.tabs[id] = {...record, windowId: live.windowId, index: live.index};
        } else {
            stale.tabs[id] = record;
        }
    }

    const liveWindowIds = new Set(liveTabs.map(tab => tab.windowId));

    for (const [id, record] of Object.entries(state.windows)) {
        if (liveWindowIds.has(Number(id)) && Object.values(stale.tabs).every(tab => tab.windowId !== Number(id))) {
            kept.windows[id] = record;
        } else {
            stale.windows[id] = record;
        }
    }

    return {kept, stale};
}

export function mergeStates(base, extra) {
    return {
        tabs: {...extra.tabs, ...base.tabs},
        windows: {...extra.windows, ...base.windows},
    };
}

export function urlOfTab(tab) {
    return tab.url || tab.pendingUrl || '';
}

const EMPTY_URLS = new Set(['', 'about:blank', 'about:newtab', 'about:home', 'chrome://newtab/', 'chrome://new-tab-page/']);

// a New Tab can come back under another empty address (Ardia restores one as about:blank)
export function matchKey(url) {
    return EMPTY_URLS.has(url ?? '') ? '' : url;
}

function byIndex(a, b) {
    return (a.index ?? 0) - (b.index ?? 0);
}

function groupBy(list, keyOf) {
    const map = new Map;

    for (const item of list) {
        const key = keyOf(item);
        const items = map.get(key);

        if (items) {
            items.push(item);
        } else {
            map.set(key, [item]);
        }
    }

    return map;
}

function countUrlOverlap(olds, lives) {
    const counts = new Map;

    for (const {url} of lives) {
        const key = matchKey(url);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    let score = 0;

    for (const {url} of olds) {
        const key = matchKey(url);
        const count = counts.get(key);

        if (count) {
            score++;
            counts.set(key, count - 1);
        }
    }

    return score;
}

export class SessionValueStore {
    #api;
    #state = createEmptyState();
    #saveTimer = null;
    tabsToHideAgain = []; // the tabs hidden when the browser quit or the add-on reloaded, shown by the browser since
    ready;

    constructor(api) {
        this.#api = api;
        this.ready = this.#loadRetrying();
    }

    // a worker started while the previous one is still going away may see its first calls refused
    async #loadRetrying() {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.#load();
            } catch (e) {
                if (attempt >= LOAD_ATTEMPTS) {
                    throw e;
                }

                await new Promise(resolve => setTimeout(resolve, LOAD_RETRY_DELAY));
            }
        }
    }

    #trace = false;

    #log(...args) {
        if (this.#trace) {
            console.debug('[chrome shim] session values', ...args);
        }
    }

    async #load() {
        const {[STORAGE_KEY]: stored = createEmptyState(), [TRACE_KEY]: trace = false} = await this.#api.storage.local.get([STORAGE_KEY, TRACE_KEY]);
        this.#trace = trace;
        const {[ALIVE_KEY]: alive = false} = await this.#api.storage.session.get(ALIVE_KEY);

        if (alive) {
            this.#state = stored;
            return;
        }

        // a new browser session or a reload of the add-on: wait until the restored tabs stop coming
        const liveTabs = await this.#waitStableTabs();
        const {kept, stale} = keepLiveRecords(stored, liveTabs);
        const freeTabs = liveTabs.filter(tab => !kept.tabs[tab.id]);
        const matched = matchSession(stale, freeTabs);

        this.#state = mergeStates(kept, matched);
        this.#log('load', JSON.stringify({kept: Object.keys(kept.tabs), stale: Object.keys(stale.tabs), matched: Object.keys(matched.tabs),
            hiddenStored: Object.entries(stored.tabs).filter(([, r]) => r.hidden).map(([id]) => id),
            hiddenLive: liveTabs.filter(t => t.hidden).map(t => t.id)}));
        {
            const liveHidden = new Set(liveTabs.filter(tab => tab.hidden).map(tab => tab.id));

            this.tabsToHideAgain = Object.entries(this.#state.tabs)
                .filter(([id, record]) => record.hidden && !liveHidden.has(Number(id)))
                .map(([id]) => Number(id));
        }

        await this.#api.storage.local.set({[STORAGE_KEY]: this.#state});
        await this.#api.storage.session.set({[ALIVE_KEY]: true});
    }

    async #waitStableTabs() {
        let previous = -1;
        let tabs = [];

        for (let attempt = 0; attempt < 20; attempt++) {
            tabs = await this.#api.tabs.query({});

            if (tabs.length && tabs.length === previous) {
                break;
            }

            previous = tabs.length;
            await new Promise(resolve => setTimeout(resolve, 250));
        }

        return tabs.map(tab => ({id: tab.id, windowId: tab.windowId, index: tab.index, hidden: tab.hidden ?? false, url: urlOfTab(tab)}));
    }

    #saveDue = Infinity;

    // a value is saved at once, the moves of a tab a little later; one write takes them all
    #scheduleSave(delay = VALUE_SAVE_DELAY) {
        const due = Date.now() + delay;

        if (due < this.#saveDue) {
            clearTimeout(this.#saveTimer);
            this.#saveDue = due;
            this.#saveTimer = setTimeout(() => this.flush(), delay);
        }
    }

    async flush() {
        this.#log('flush', Object.keys(this.#state.tabs).length);
        clearTimeout(this.#saveTimer);
        this.#saveTimer = null;
        this.#saveDue = Infinity;
        await this.#api.storage.local.set({[STORAGE_KEY]: this.#state});
    }

    getTabValue(tabId, key) {
        return structuredClone(this.#state.tabs[tabId]?.values[key]);
    }

    setTabValue(tab, key, value) {
        const record = this.#state.tabs[tab.id] ??= {url: '', windowId: tab.windowId, index: tab.index, hidden: false, values: {}};
        record.url = urlOfTab(tab) || record.url;
        record.windowId = tab.windowId;
        record.index = tab.index;
        record.hidden = tab.hidden ?? false;
        record.values[key] = structuredClone(value);
        this.#log('set', tab.id, key, JSON.stringify(value)?.slice(0, 40), record.url);
        this.#scheduleSave();
    }

    removeTabValue(tabId, key) {
        const record = this.#state.tabs[tabId];
        this.#log('remove', tabId, key, Boolean(record));

        if (record && Object.hasOwn(record.values, key)) {
            delete record.values[key];
            this.#scheduleSave();
        }
    }

    getWindowValue(windowId, key) {
        return structuredClone(this.#state.windows[windowId]?.values[key]);
    }

    setWindowValue(windowId, key, value) {
        const record = this.#state.windows[windowId] ??= {values: {}};
        record.values[key] = structuredClone(value);
        this.#scheduleSave();
    }

    removeWindowValue(windowId, key) {
        const record = this.#state.windows[windowId];

        if (record && Object.hasOwn(record.values, key)) {
            delete record.values[key];
            this.#scheduleSave();
        }
    }

    windowIdsWithValue(key) {
        return Object.entries(this.#state.windows)
            .filter(([, record]) => Object.hasOwn(record.values, key))
            .map(([id, record]) => [Number(id), record.values[key]]);
    }

    // the browser's view of a tab: its url, window, index and hidden state follow the tab
    trackTab(tab) {
        const record = this.#state.tabs[tab.id];

        if (record) {
            const url = urlOfTab(tab) || record.url;
            const hidden = tab.hidden ?? record.hidden ?? false;

            if (record.url !== url || record.windowId !== tab.windowId || record.index !== tab.index || record.hidden !== hidden) {
                Object.assign(record, {url, windowId: tab.windowId, index: tab.index, hidden});
                this.#scheduleSave(TRACK_SAVE_DELAY);
            }
        }
    }

    // the values of a closed window stay for the next browser session: Chromium closes the windows when it quits
    forgetTab(tabId, isWindowClosing) {
        this.#log('forget', tabId, isWindowClosing);

        if (!isWindowClosing && this.#state.tabs[tabId]) {
            delete this.#state.tabs[tabId];
            this.#scheduleSave();
        }
    }

    replaceTab(addedTabId, removedTabId) {
        const record = this.#state.tabs[removedTabId];

        if (record) {
            this.#state.tabs[addedTabId] = record;
            delete this.#state.tabs[removedTabId];
            this.#scheduleSave();
        }
    }
}
