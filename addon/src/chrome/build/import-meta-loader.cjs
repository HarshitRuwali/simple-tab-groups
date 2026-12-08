// import.meta.url of a bundled module keeps its query: the modules of the add-on read their options from it
const path = require('path');

module.exports = function importMetaLoader(source) {
    if (!source.includes('import.meta.url')) {
        return source;
    }

    const relative = path.relative(this.rootContext, this.resourcePath).split(path.sep).join('/');
    const url = JSON.stringify(`chrome-extension://bundle/${relative}${this.resourceQuery}`);

    return source.replaceAll('import.meta.url', url);
};
