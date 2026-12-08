// localStorage for Chromium: the service worker has none, and the add-on shares its localStorage between the background
// and the pages; one copy in storage.local, loaded before the add-on starts and kept in step by storage.onChanged
// (docs/DESIGN-CHROME.md §5)

export const KEY_PREFIX = 'chromeShim:localStorage:';

const pendingWrites = new Set;

// the writes not yet done would die with the worker
export function flushLocalStorage() {
    return Promise.allSettled(pendingWrites);
}

export class ShimStorage {
    getItem(key) {
        return this[key] ?? null;
    }

    setItem(key, value) {
        this[key] = value;
    }

    removeItem(key) {
        delete this[key];
    }

    clear() {
        for (const key of Object.keys(this)) {
            delete this[key];
        }
    }

    key(index) {
        return Object.keys(this)[index] ?? null;
    }

    get length() {
        return Object.keys(this).length;
    }
}

export function createLocalStorage(initial, persist) {
    const data = new Map(Object.entries(initial));
    const target = Object.create(ShimStorage.prototype);
    const isOwnMethod = name => typeof name === 'symbol' || name in ShimStorage.prototype;

    const storage = new Proxy(target, {
        get(target, name, receiver) {
            if (isOwnMethod(name)) {
                return Reflect.get(target, name, receiver);
            }

            return data.get(name);
        },
        set(target, name, value, receiver) {
            if (isOwnMethod(name)) {
                return Reflect.set(target, name, value, receiver);
            }

            const text = String(value);
            data.set(name, text);
            persist(name, text);
            return true;
        },
        deleteProperty(target, name) {
            if (data.delete(name)) {
                persist(name, null);
            }

            return true;
        },
        has(target, name) {
            return data.has(name) || isOwnMethod(name);
        },
        ownKeys() {
            return [...data.keys()];
        },
        getOwnPropertyDescriptor(target, name) {
            if (!data.has(name)) {
                return undefined;
            }

            return {value: data.get(name), writable: true, enumerable: true, configurable: true};
        },
    });

    function applyExternalChange(name, value) {
        if (value === null || value === undefined) {
            data.delete(name);
        } else {
            data.set(name, value);
        }
    }

    return {storage, applyExternalChange};
}

export async function installLocalStorage(chrome) {
    const keys = typeof chrome.storage.local.getKeys === 'function'
        ? (await chrome.storage.local.getKeys()).filter(key => key.startsWith(KEY_PREFIX))
        : null;
    const stored = await chrome.storage.local.get(keys ?? null);
    const initial = {};

    for (const [key, value] of Object.entries(stored)) {
        if (key.startsWith(KEY_PREFIX)) {
            initial[key.slice(KEY_PREFIX.length)] = value;
        }
    }

    const {storage, applyExternalChange} = createLocalStorage(initial, (name, value) => {
        const key = KEY_PREFIX + name;
        const write = (value === null ? chrome.storage.local.remove(key) : chrome.storage.local.set({[key]: value}))
            .catch(e => console.error('[chrome shim] localStorage', name, e))
            .finally(() => pendingWrites.delete(write));
        pendingWrites.add(write);
    });

    chrome.storage.local.onChanged.addListener(changes => {
        for (const [key, {newValue}] of Object.entries(changes)) {
            if (key.startsWith(KEY_PREFIX)) {
                applyExternalChange(key.slice(KEY_PREFIX.length), newValue);
            }
        }
    });

    Object.defineProperty(globalThis, 'Storage', {value: ShimStorage, configurable: true, writable: true});
    Object.defineProperty(globalThis, 'localStorage', {value: storage, configurable: true, writable: true});
}
