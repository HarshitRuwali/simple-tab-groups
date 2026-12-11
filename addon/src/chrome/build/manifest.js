// the manifest of the Chromium build, made from the Firefox one (docs/DESIGN-CHROME.md §7)

import {withoutKeys} from '../shim.js';

export const MINIMUM_CHROME_VERSION = '136';

const PNG_ICONS = {
    16: 'chrome/icons/icon-16.png',
    32: 'chrome/icons/icon-32.png',
    48: 'chrome/icons/icon-48.png',
    128: 'chrome/icons/icon-128.png',
};

const DROPPED_PERMISSIONS = new Set(['tabHide', 'contextualIdentities', 'cookies', 'webRequestBlocking', 'menus']);
const DROPPED_OPTIONAL_PERMISSIONS = new Set(['nativeMessaging', 'browserSettings']);
const COMMAND_NAMES = new Map([['_execute_browser_action', '_execute_action']]);
const DROPPED_COMMANDS = new Set(['_execute_sidebar_action']);

export function toChromeManifest(source) {
    const permissions = [];
    const hostPermissions = [];

    for (const permission of source.permissions ?? []) {
        if (permission === '<all_urls>' || permission.includes('://')) {
            hostPermissions.push(permission);
        } else if (!DROPPED_PERMISSIONS.has(permission)) {
            permissions.push(permission);
        }
    }

    permissions.push('contextMenus');

    if (source.sidebar_action) {
        permissions.push('sidePanel');
    }

    const commands = {};

    for (const [name, command] of Object.entries(source.commands ?? {})) {
        if (!DROPPED_COMMANDS.has(name)) {
            commands[COMMAND_NAMES.get(name) ?? name] = withoutKeys(command, ['suggested_key']);
        }
    }

    const action = withoutKeys(source.browser_action, ['browser_style', 'default_area', 'default_icon']);
    const contentScript = withoutKeys(source.content_scripts?.[0], ['css_origin']);
    const optionsUi = withoutKeys(source.options_ui, ['browser_style']);

    return {
        manifest_version: 3,
        name: source.name,
        short_name: source.short_name,
        description: source.description,
        version: source.version,
        homepage_url: source.homepage_url,
        minimum_chrome_version: MINIMUM_CHROME_VERSION,
        incognito: source.incognito,
        icons: PNG_ICONS,
        permissions,
        host_permissions: hostPermissions,
        optional_permissions: (source.optional_permissions ?? []).filter(permission => !DROPPED_OPTIONAL_PERMISSIONS.has(permission)),
        action: {...action, default_icon: PNG_ICONS},
        content_scripts: source.content_scripts ? [contentScript] : undefined,
        options_ui: optionsUi,
        background: {service_worker: 'background.js'},
        default_locale: source.default_locale,
        commands,
        side_panel: source.sidebar_action ? {default_path: source.sidebar_action.default_panel} : undefined,
    };
}
