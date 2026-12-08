// an entry of the Chromium build: the bootstrap, then the script of the add-on (docs/DESIGN-CHROME.md §1)
module.exports = function entryLoader() {
    const params = new URLSearchParams(this.resourceQuery.slice(1));
    const script = JSON.stringify(params.get('script'));

    if (params.has('content-script')) {
        return `import {startContentScript} from './bootstrap.js';\nstartContentScript();\nimport(${script});\n`;
    }

    return `import {startAddon} from './bootstrap.js';\nawait startAddon(() => import(${script}));\n`;
};
