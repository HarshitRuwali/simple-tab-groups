// the start of every script of the Chromium build: the browser namespace, the polyfills, then the add-on itself
// (docs/DESIGN-CHROME.md §1)

import {createBrowser, installWorkerPolyfills, INTERNAL_MESSAGE_KEY} from './shim.js';
import {installLocalStorage} from './local-storage.js';

const EXTENSION_START_TIME_KEY = '__ext_start_time';
const KEEP_ALIVE_INTERVAL = 25_000;
const DEBUG_MODE_KEY = 'Background/debugMode';
const DEBUG_ADDON_KEY = 'chromeShim:debugAddon';

export function installLanguagePolyfills() {
    for (const MapClass of [Map, WeakMap]) {
        MapClass.prototype.getOrInsert ??= function (key, value) {
            if (!this.has(key)) {
                this.set(key, value);
            }

            return this.get(key);
        };

        MapClass.prototype.getOrInsertComputed ??= function (key, callback) {
            if (!this.has(key)) {
                this.set(key, callback(key));
            }

            return this.get(key);
        };
    }
}

const START_ATTEMPTS = 60;
const START_RETRY_DELAY = 500;

// a worker started while the previous one is still going away may see its first calls refused ("No SW"): the steps
// before the add-on are repeated
async function retrying(step) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await step();
        } catch (e) {
            if (attempt >= START_ATTEMPTS) {
                throw e;
            }

            console.warn('[chrome shim] start step failed, retrying', e);
            await new Promise(resolve => setTimeout(resolve, START_RETRY_DELAY));
        }
    }
}

// a service worker takes the listeners of its errors only while it is evaluated the first time; the add-on adds its own
// later, so the first ones pass every error on to them
function installErrorRelay() {
    const relayed = new Map([['error', new Set], ['unhandledrejection', new Set]]);
    const addEventListener = self.addEventListener.bind(self);
    const removeEventListener = self.removeEventListener.bind(self);

    for (const [type, listeners] of relayed) {
        addEventListener(type, event => listeners.forEach(listener => listener.call(self, event)));
    }

    self.addEventListener = (type, listener, options) => relayed.has(type)
        ? relayed.get(type).add(listener)
        : addEventListener(type, listener, options);

    self.removeEventListener = (type, listener, options) => relayed.has(type)
        ? relayed.get(type).delete(listener)
        : removeEventListener(type, listener, options);
}

export async function startAddon(loadAddon) {
    const isWorker = typeof self.ServiceWorkerGlobalScope === 'function' && self instanceof self.ServiceWorkerGlobalScope;

    installLanguagePolyfills();

    if (isWorker) {
        installErrorRelay();
        installWorkerPolyfills();
    }

    const {browser, release, ready} = createBrowser(chrome, {isWorker});

    Object.defineProperty(globalThis, 'browser', {value: browser, configurable: true, writable: true});

    if (isWorker) {
        // every start of the worker is a start of the add-on: nothing of the previous worker lives on (docs/DESIGN-CHROME.md §6)
        await retrying(() => chrome.storage.session.remove(EXTENSION_START_TIME_KEY));

        setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_ALIVE_INTERVAL);
    }

    await retrying(() => installLocalStorage(chrome));
    await ready;

    // a switch of the shim turns the debug log of the add-on on through every reset of its storage
    if (isWorker && (await chrome.storage.local.get(DEBUG_ADDON_KEY))[DEBUG_ADDON_KEY]) {
        localStorage.setItem(DEBUG_MODE_KEY, JSON.stringify('manual'));
    }

    const loading = loadAddon();

    // every listeners.js of the add-on is evaluated in the first synchronous pass of its module graph
    await new Promise(resolve => setTimeout(resolve));
    release();

    await loading;
}

// the content script runs in the pages of the web: the browser namespace only, nothing is held
export function startContentScript() {
    installLanguagePolyfills();

    const {browser, release} = createBrowser(chrome, {isWorker: false});

    Object.defineProperty(globalThis, 'browser', {value: browser, configurable: true, writable: true});
    release();
}

export {INTERNAL_MESSAGE_KEY};
