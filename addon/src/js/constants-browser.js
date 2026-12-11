
export const MENU_ITEM_BUTTON = Object.freeze({
    LEFT: 0,
    MIDDLE: 1,
    RIGHT: 2,
});

export function getContainerIconUrl(icon) {
    return `resource://usercontext-content/${icon}.svg`;
}

// Firefox's own logo outside Firefox would be a broken image: the Chromium build uses a neutral tab icon
export const DEFAULT_FAVICON = globalThis.location?.protocol === 'chrome-extension:'
    ? '/icons/tab.svg'
    : 'chrome://branding/content/icon32.png';
