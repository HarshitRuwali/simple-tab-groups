import path from 'path';
import process from 'process';
import webpack from 'webpack';
import MiniCssExtractPlugin from 'mini-css-extract-plugin';
import CopyWebpackPlugin from 'copy-webpack-plugin';
import { VueLoaderPlugin } from 'vue-loader';
import { fileURLToPath } from 'url';
import { toChromeManifest } from './src/chrome/build/manifest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function setPath(folderName) {
    return path.resolve(__dirname, folderName);
}

function copyPathObj(path) {
    if (typeof path === 'string') {
        return {
            from: path,
            to: path,
        };
    }

    return path;
}

const THIRD_PARTY_LIBRARIES = new Map([
    ['vue', '/js/vue.runtime.esm.js'],
]);

const firefoxConfig = {
    context: setPath('src'),
    entry: {
        'popup/popup': './popup/popup.js',
        'options/options': './options/options.js',
        'manage/manage': './manage/manage.js',
        'web/content-script': './web/content-script.js',
    },
    experiments: {
        outputModule: true,
    },
    output: {
        path: setPath('dist'),
        filename: '[name].js',
        module: true,
        chunkFormat: 'module',
    },
    externals: [
        function ({request}, callback) {
            if (request.startsWith('/js/')) {
                callback(null, request);
            } else if (THIRD_PARTY_LIBRARIES.has(request)) {
                callback(null, THIRD_PARTY_LIBRARIES.get(request));
            } else {
                callback();
            }
        },
    ],
    externalsType: 'module-import', // a static import stays an import, a dynamic import() stays an import()
    resolve: {
        extensions: ['.js', '.vue'],
    },
    watchOptions: {
        ignored: /node_modules/,
        poll: true,
    },
    stats: {
        // entrypoints: false,
        children: false,
    },
    devtool: false,
    optimization: {
        minimize: false,
    },
    performance: {
        maxEntrypointSize: 1024000,
        maxAssetSize: 1024000,
    },
    module: {
        rules: [
            {
                test: /\.vue$/,
                loader: 'vue-loader',
            },
            {
                test: /\.css$/,
                use: [
                    MiniCssExtractPlugin.loader,
                    'css-loader',
                ]
            },
        ],
    },
    plugins: [
        new VueLoaderPlugin(),

        new MiniCssExtractPlugin({
            // Options similar to the same options in webpackOptions.output
            // both options are optional
            filename: '[name].css',
            // chunkFilename: '[id].css',
        }),

        new CopyWebpackPlugin({
            patterns: [
                // folders
                'icons',
                'help',
                '_locales',
                'css',

                // js
                'js',
                'background.js',

                // css
                'web/content-script.css',

                // pages
                'popup/popup.html',
                'manage/manage.html',
                'options/options.html',

                // manifest
                'manifest.json',
            ].map(copyPathObj),
        }),
    ],
};

// the Chromium build: one MV3 bundle per script, the bootstrap first (docs/DESIGN-CHROME.md §7)
const CHROME_SCRIPTS = {
    'background': '../background.js',
    'popup/popup': '../popup/popup.js',
    'options/options': '../options/options.js',
    'manage/manage': '../manage/manage.js',
    'help/db-error-reinstall': '../help/db-error-reinstall.js',
    'help/dummy': '../help/dummy.js',
    'help/extensions-that-conflict-with-stg': '../help/extensions-that-conflict-with-stg.js',
    'help/open-in-container': '../help/open-in-container.js',
    'help/stg-debug': '../help/stg-debug.js',
    'help/stg-unsupported-url': '../help/stg-unsupported-url.js',
    'js/lang-translate-page': '../js/lang.js?translate-page',
};

const CHROME_HTML_REPLACEMENTS = [
    [/\s*<script type="module" src="\/js\/layer-to-load-vue\.js"><\/script>/g, ''],
    // the welcome animation is a screencast of Firefox's settings, with its logo: the Chromium build shows the text only
    [/\s*<picture>[\s\S]*?welcome-(?:light|dark)\.gif[\s\S]*?<\/picture>/g, ''],
    ['/js/lang.js?translate-page', '/js/lang-translate-page.js'],
];

// the style sheets of Firefox itself are not there
const CHROME_CSS_REPLACEMENTS = [
    [/@import "chrome:\/\/[^"]+";[^\n]*\n/g, ''],
];

const transformText = replacements => content => replacements
    .reduce((text, [search, replacement]) => text.replaceAll(search, replacement), content.toString());

function chromeEntry(script, ...flags) {
    const query = new URLSearchParams([...flags.map(flag => [flag, '']), ['script', script]]);
    return `./chrome/bootstrap.js?${query}`;
}

const chromeConfig = {
    context: setPath('src'),
    entry: {
        ...Object.fromEntries(Object.entries(CHROME_SCRIPTS).map(([name, script]) => [name, chromeEntry(script)])),
        'web/content-script': chromeEntry('../web/content-script.js', 'content-script'),
    },
    output: {
        path: setPath('dist-chrome'),
        clean: true,
        filename: '[name].js',
        publicPath: '',
        chunkLoading: false,
        wasmLoading: false,
    },
    target: ['web', 'es2024'],
    resolve: {
        extensions: ['.js', '.vue'],
        roots: [setPath('src')],
        alias: {
            vue$: setPath('src/js/vue.runtime.esm.js'),
        },
    },
    resolveLoader: {
        alias: {
            'chrome-entry-loader': setPath('src/chrome/build/entry-loader.cjs'),
            'import-meta-loader': setPath('src/chrome/build/import-meta-loader.cjs'),
        },
    },
    stats: {
        children: false,
    },
    devtool: false,
    optimization: {
        minimize: false,
        splitChunks: false,
        runtimeChunk: false,
    },
    performance: {
        hints: false,
    },
    module: {
        rules: [
            {
                resource: setPath('src/chrome/bootstrap.js'),
                resourceQuery: /script=/,
                loader: 'chrome-entry-loader',
            },
            {
                test: /\.js$/,
                loader: 'import-meta-loader',
            },
            {
                test: /\.vue$/,
                loader: 'vue-loader',
            },
            {
                test: /\.css$/,
                use: [
                    MiniCssExtractPlugin.loader,
                    'css-loader',
                ],
            },
        ],
    },
    plugins: [
        new VueLoaderPlugin(),

        new MiniCssExtractPlugin({
            filename: '[name].css',
        }),

        new webpack.optimize.LimitChunkCountPlugin({
            maxChunks: 1,
        }),

        new webpack.DefinePlugin({
            'process.env.NODE_ENV': JSON.stringify('production'),
        }),

        new CopyWebpackPlugin({
            patterns: [
                '_locales',
                {
                    from: 'css',
                    to: 'css',
                    transform: transformText(CHROME_CSS_REPLACEMENTS),
                },
                {
                    from: 'web/content-script.css',
                    to: 'web/content-script.css',
                    transform: transformText(CHROME_CSS_REPLACEMENTS),
                },
                'chrome/stash.html',
                'chrome/icons',
                {
                    from: 'icons',
                    to: 'icons',
                    transform: transformText([[/fill="context-fill /g, 'fill="']]),
                },
                {
                    from: 'help',
                    to: 'help',
                    globOptions: {ignore: ['**/*.js', '**/welcome-*.gif']},
                    transform: (content, absoluteFrom) => {
                        if (absoluteFrom.endsWith('.html')) {
                            return transformText(CHROME_HTML_REPLACEMENTS)(content);
                        } else if (absoluteFrom.endsWith('.css')) {
                            return transformText(CHROME_CSS_REPLACEMENTS)(content);
                        }

                        return content;
                    },
                },
                ...['popup/popup.html', 'manage/manage.html', 'options/options.html'].map(page => ({
                    from: page,
                    to: page,
                    transform: transformText(CHROME_HTML_REPLACEMENTS),
                })),
                {
                    from: 'manifest.json',
                    to: 'manifest.json',
                    transform: content => JSON.stringify(toChromeManifest(JSON.parse(content.toString())), null, 4),
                },
            ].map(copyPathObj),
        }),
    ],
};

export default (env = {}) => (env.target ?? process.env.TARGET) === 'chrome' ? chromeConfig : firefoxConfig;
