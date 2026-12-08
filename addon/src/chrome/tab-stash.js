// tabs.hide for a Chromium without it: a hidden tab lives in a minimized stash window of its home window, and every
// read and event shows it in its home window with hidden: true, after the visible tabs (docs/DESIGN-CHROME.md §2)

export const STASH_PAGE = 'chrome/stash.html';
export const HOME_KEY = '__chromeStashKey';
export const STASH_KEY = '__chromeStashFor';
export const LINKS_KEY = 'chromeShim:stashLinks';

// the virtual view of the windows: the visible tabs keep their index, the hidden ones follow them in the stash order
export function buildVirtualTabs(realTabs, homeOf, isMarker) {
    const visibleCount = new Map;
    const stashPosition = new Map;

    for (const tab of realTabs.toSorted((a, b) => a.index - b.index)) {
        if (!homeOf.has(tab.windowId)) {
            visibleCount.set(tab.windowId, (visibleCount.get(tab.windowId) ?? 0) + 1);
        } else if (!isMarker(tab)) {
            const position = stashPosition.get(tab.windowId)?.size ?? 0;
            stashPosition.getOrInsertComputed(tab.windowId, () => new Map).set(tab.id, position);
        }
    }

    const result = [];

    for (const tab of realTabs) {
        if (isMarker(tab)) {
            continue;
        }

        const homeWindowId = homeOf.get(tab.windowId);

        if (homeWindowId === undefined) {
            result.push({...tab, hidden: false});
        } else {
            result.push({
                ...tab,
                windowId: homeWindowId,
                index: (visibleCount.get(homeWindowId) ?? 0) + stashPosition.get(tab.windowId).get(tab.id),
                hidden: true,
                active: false,
                highlighted: false,
                selected: false,
            });
        }
    }

    return sortByWindowAndIndex(result);
}

export function sortByWindowAndIndex(tabs) {
    const windowOrder = new Map;

    for (const tab of tabs) {
        if (!windowOrder.has(tab.windowId)) {
            windowOrder.set(tab.windowId, windowOrder.size);
        }
    }

    return tabs.toSorted((a, b) => windowOrder.get(a.windowId) - windowOrder.get(b.windowId) || a.index - b.index);
}

// a move in the virtual window → the real window and index: a hidden tab stays among the hidden ones, a visible tab among
// the visible ones
export function planMove({hidden, virtualIndex, visibleCount, markerCount = 1}) {
    if (hidden) {
        if (virtualIndex === -1) {
            return {index: -1};
        }

        return {index: Math.max(0, virtualIndex - visibleCount) + markerCount};
    }

    if (virtualIndex === -1 || virtualIndex >= visibleCount) {
        return {index: -1};
    }

    return {index: Math.max(0, virtualIndex)};
}

export function filterQuery(tabs, query) {
    return tabs.filter(tab => Object.entries(query).every(([key, value]) => {
        if (value === undefined) {
            return true;
        }

        if (key === 'index') {
            return tab.index === value;
        }

        return tab[key] === value;
    }));
}

export class TabStash {
    #api;
    #store;
    #emit;
    #pageUrl;
    homeOf = new Map; // stash window id → home window id
    stashOf = new Map; // home window id → stash window id
    #creating = new Map;
    transit = new Set;
    removedByStash = new Set;

    constructor(api, store, emit) {
        this.#api = api;
        this.#store = store;
        this.#emit = emit;
        this.#pageUrl = api.runtime.getURL(STASH_PAGE);
    }

    isMarker = tab => (tab.url || tab.pendingUrl || '').startsWith(this.#pageUrl);

    isStashWindow(windowId) {
        return this.homeOf.has(windowId);
    }

    async init() {
        const windows = await this.#api.windows.getAll({populate: true});
        const liveIds = new Set(windows.map(win => win.id));
        const homeByKey = new Map;

        for (const [windowId, key] of this.#store.windowIdsWithValue(HOME_KEY)) {
            if (liveIds.has(windowId)) {
                homeByKey.set(key, windowId);
            }
        }

        const orphanStashes = [];

        this.#persistLinks();

        for (const win of windows) {
            if (!win.tabs.some(this.isMarker)) {
                continue;
            }

            const key = this.#store.getWindowValue(win.id, STASH_KEY);
            const homeWindowId = homeByKey.get(key);

            if (homeWindowId !== undefined) {
                this.#link(homeWindowId, win.id);
            } else {
                orphanStashes.push(win);
            }
        }

        // a stash whose home did not come back gives its tabs to a normal window, still hidden
        for (const win of orphanStashes) {
            const home = windows.find(other => other.type === 'normal' && !other.tabs.some(this.isMarker));

            if (!home) {
                continue;
            }

            const stashWindowId = await this.ensureStash(home.id);
            const tabIds = win.tabs.filter(tab => !this.isMarker(tab)).map(tab => tab.id);

            if (tabIds.length) {
                await this.#api.tabs.move(tabIds, {windowId: stashWindowId, index: -1});
            }

            await this.#api.windows.remove(win.id).catch(() => {});
        }
    }

    // the pages read the links the worker keeps in storage.session
    async loadLinks() {
        const {[LINKS_KEY]: links = []} = await this.#api.storage.session.get(LINKS_KEY);

        this.#setLinks(links);

        this.#api.storage.session.onChanged.addListener(changes => {
            if (changes[LINKS_KEY]) {
                this.#setLinks(changes[LINKS_KEY].newValue ?? []);
            }
        });
    }

    #setLinks(links) {
        this.homeOf.clear();
        this.stashOf.clear();

        for (const [stashWindowId, homeWindowId] of links) {
            this.homeOf.set(stashWindowId, homeWindowId);
            this.stashOf.set(homeWindowId, stashWindowId);
        }
    }

    #persistLinks() {
        this.#api.storage.session.set({[LINKS_KEY]: [...this.homeOf]}).catch(() => {});
    }

    #link(homeWindowId, stashWindowId) {
        this.homeOf.set(stashWindowId, homeWindowId);
        this.stashOf.set(homeWindowId, stashWindowId);
        this.#persistLinks();
    }

    unlinkHome(homeWindowId) {
        const stashWindowId = this.stashOf.get(homeWindowId);
        this.stashOf.delete(homeWindowId);
        this.homeOf.delete(stashWindowId);
        this.#persistLinks();
        return stashWindowId;
    }

    forgetStash(stashWindowId) {
        this.stashOf.delete(this.homeOf.get(stashWindowId));
        this.homeOf.delete(stashWindowId);
        this.#persistLinks();
    }

    async ensureStash(homeWindowId) {
        const existing = this.stashOf.get(homeWindowId);

        if (existing !== undefined) {
            return existing;
        }

        return await this.#creating.getOrInsertComputed(homeWindowId, async () => {
            try {
                const key = crypto.randomUUID();
                const win = await this.#api.windows.create({
                    url: `${this.#pageUrl}#${key}`,
                    focused: false,
                    state: 'minimized',
                    type: 'normal',
                });

                this.#link(homeWindowId, win.id);
                this.#store.setWindowValue(homeWindowId, HOME_KEY, key);
                this.#store.setWindowValue(win.id, STASH_KEY, key);

                return win.id;
            } finally {
                this.#creating.delete(homeWindowId);
            }
        });
    }

    async virtualize(tabs) {
        if (!tabs.some(tab => this.isStashWindow(tab.windowId))) {
            return tabs.map(tab => ({...tab, hidden: false}));
        }

        const all = await this.#api.tabs.query({});
        const virtual = new Map(buildVirtualTabs(all, this.homeOf, this.isMarker).map(tab => [tab.id, tab]));

        return tabs.map(tab => virtual.get(tab.id) ?? {...tab, hidden: false});
    }

    async virtualizeOne(tab) {
        const [result] = await this.virtualize([tab]);
        return result;
    }

    async queryAll() {
        const all = await this.#api.tabs.query({});
        return buildVirtualTabs(all, this.homeOf, this.isMarker);
    }

    async #markTransit(tabIds, action) {
        tabIds.forEach(id => this.transit.add(id));

        try {
            return await action();
        } finally {
            setTimeout(() => tabIds.forEach(id => this.transit.delete(id)), 2000);
        }
    }

    // the rules of Firefox: the active, the pinned and the hidden tabs are not hidden; the result is the ids it hid
    async hide(tabIds) {
        const tabs = await Promise.all(tabIds.map(id => this.#api.tabs.get(id).catch(() => null)));
        const eligible = tabs.filter(tab => tab && !tab.active && !tab.pinned && !this.isStashWindow(tab.windowId) && !this.isMarker(tab));
        const byWindow = Map.groupBy(eligible, tab => tab.windowId);
        const hiddenIds = [];

        for (const [homeWindowId, windowTabs] of byWindow) {
            const stashWindowId = await this.ensureStash(homeWindowId);
            const ids = windowTabs.toSorted((a, b) => a.index - b.index).map(tab => tab.id);

            await this.#markTransit(ids, () => this.#api.tabs.move(ids, {windowId: stashWindowId, index: -1}));
            hiddenIds.push(...ids);
        }

        await this.#announce(hiddenIds, true);

        return hiddenIds;
    }

    async show(tabIds) {
        const tabs = await Promise.all(tabIds.map(id => this.#api.tabs.get(id).catch(() => null)));
        const stashed = tabs.filter(tab => tab && this.isStashWindow(tab.windowId));
        const byWindow = Map.groupBy(stashed, tab => tab.windowId);

        for (const [stashWindowId, windowTabs] of byWindow) {
            const ids = windowTabs.toSorted((a, b) => a.index - b.index).map(tab => tab.id);
            await this.#markTransit(ids, () => this.#api.tabs.move(ids, {windowId: this.homeOf.get(stashWindowId), index: -1}));
        }

        const shownIds = stashed.map(tab => tab.id);

        await this.#announce(shownIds, false);

        return shownIds;
    }

    // the onUpdated {hidden} of Firefox, after the session store has learned the real window of each tab
    async #announce(tabIds, hidden) {
        const realTabs = await Promise.all(tabIds.map(id => this.#api.tabs.get(id)));

        realTabs.forEach(tab => this.#store.trackTab(tab));

        for (const tab of await this.virtualize(realTabs)) {
            this.#emit(tab.id, {hidden}, tab);
        }
    }

    pendingCreations() {
        return Promise.allSettled(this.#creating.values());
    }

    // tabs.move in the virtual windows
    async move(tabIds, {windowId, index = -1}) {
        tabIds = [tabIds].flat();

        const all = await this.queryAll();
        const byId = new Map(all.map(tab => [tab.id, tab]));
        const moved = [];
        let virtualIndex = index;

        for (const tabId of tabIds) {
            const tab = byId.get(tabId);

            if (!tab) {
                throw new Error(`Invalid tab ID: ${tabId}`);
            }

            const targetWindowId = windowId ?? tab.windowId;
            const visibleCount = all.filter(other => other.windowId === targetWindowId && !other.hidden).length;
            const {index: realIndex} = planMove({hidden: tab.hidden, virtualIndex, visibleCount});
            const realWindowId = tab.hidden ? await this.ensureStash(targetWindowId) : targetWindowId;
            const moveOne = () => this.#api.tabs.move(tabId, {windowId: realWindowId, index: realIndex});
            const result = [await (tab.hidden ? this.#markTransit([tabId], moveOne) : moveOne())].flat()[0];

            moved.push(result);

            if (virtualIndex !== -1) {
                virtualIndex++;
            }
        }

        return await this.virtualize(moved);
    }

    async removeStashOf(homeWindowId) {
        const stashWindowId = this.unlinkHome(homeWindowId);

        if (stashWindowId === undefined) {
            return [];
        }

        const tabs = await this.#api.tabs.query({windowId: stashWindowId}).catch(() => []);
        const removedTabs = tabs.filter(tab => !this.isMarker(tab));

        removedTabs.forEach(tab => this.removedByStash.add(tab.id));
        await this.#api.windows.remove(stashWindowId).catch(() => {});

        return removedTabs;
    }
}
