const path = require('path');
const CopyPlugin = require('copy-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const sveltePreprocess = require('svelte-preprocess');
const {
  LocalNerAssetsPlugin,
  getNerAssetCopyPatterns,
} = require('./scripts/extension-packaging');
const { renderTermsHtml } = require('./scripts/terms-html');
const { stripTesseractRemoteDefaults } = require('./scripts/strip-tesseract-remote-defaults-loader');
const { OCR_ASSETS } = require('./scripts/prepare-ocr-assets');

class TermsHtmlPlugin {
  constructor(options = {}) {
    this.rootDir = options.rootDir || __dirname;
  }

  apply(compiler) {
    compiler.hooks.thisCompilation.tap('TermsHtmlPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'TermsHtmlPlugin',
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS,
        },
        () => {
          const sourcePath = path.join(this.rootDir, 'TERMS.md');
          const markdown = compiler.inputFileSystem.readFileSync(sourcePath, 'utf8');
          const html = renderTermsHtml(markdown);
          compilation.emitAsset('TERMS.html', new compiler.webpack.sources.RawSource(html));
          compilation.fileDependencies.add(sourcePath);
        }
      );
    });
  }
}

module.exports = (_env = {}) => {
  const requirePreparedModel =
    process.env.NER_MODEL_ASSETS_REQUIRED === '1' || _env.requireNerModelAssets === true;
  const requirePreparedOcr =
    process.env.OCR_MODEL_ASSETS_REQUIRED === '1' || _env.requireOcrModelAssets === true;

  return {
    entry: {
      'background/service-worker': './src/background/service-worker.ts',
      'content/content-script': './src/content/content-script.ts',
      'content/clipboard-interceptor-page': './src/content/clipboard-interceptor-page.ts',
      'offscreen/offscreen': './src/offscreen/offscreen.ts',
      'system-check/system-check-offscreen': './src/system-check/system-check-offscreen.ts',
      'popup/popup': './src/popup/popup.ts',
      'options/options': './src/options/options.ts',
    },

    output: {
      path: path.resolve(__dirname, 'dist'),
      filename: '[name].js',
      clean: true,
    },

    resolve: {
      extensions: ['.svelte', '.ts', '.js', '.wasm'],
      conditionNames: ['svelte', 'browser', 'import', 'module', 'default'],
      mainFields: ['svelte', 'browser', 'module', 'main'],
    },

    module: {
      rules: [
        {
          // Transformers.js / ONNX Runtime Web / wasm-bindgen reference their
          // .wasm (and pthread worker) files via `new URL(..., import.meta.url)`.
          // Webpack would emit each referenced file as a hashed asset at the
          // dist root (~56 MB of duplicates). The runtime never uses those:
          // ner-provider.ts pins ORT to vendor/onnxruntime-web/* via wasmPaths,
          // and wasm-bridge.ts passes an explicit chrome.runtime.getURL for the
          // crate wasm. Disable URL parsing for these packages so the copies in
          // vendor/ and wasm/ (staged by CopyPlugin) stay the single source.
          test: /\.m?js$/,
          include: [
            path.resolve(__dirname, 'node_modules/@huggingface/transformers'),
            path.resolve(__dirname, 'node_modules/onnxruntime-web'),
            path.resolve(__dirname, 'node_modules/pdfjs-dist'),
            path.resolve(__dirname, 'crate/pkg'),
          ],
          parser: { url: false },
        },
        {
          // Strip Transformers.js's remote defaults (jsdelivr wasmPaths,
          // huggingface.co remoteHost). Chrome Web Store flags the CDN URL as
          // remotely hosted code even though ner-provider.ts overrides it.
          test: /transformers\.web(\.min)?\.js$/,
          include: path.resolve(__dirname, 'node_modules/@huggingface/transformers'),
          use: path.resolve(__dirname, 'scripts/strip-remote-defaults-loader.js'),
        },
        {
          // Strip tesseract.js's unused jsDelivr CDN fallback strings.
          // ocr-engine.ts always passes local chrome.runtime.getURL(...) paths.
          test: /\.m?js$/,
          include: path.resolve(__dirname, 'node_modules/tesseract.js'),
          use: path.resolve(__dirname, 'scripts/strip-tesseract-remote-defaults-loader.js'),
        },
        {
          test: /\.svelte$/,
          use: {
            loader: 'svelte-loader',
            options: {
              emitCss: true,
              compilerOptions: { runes: true },
              preprocess: sveltePreprocess({ typescript: true }),
            },
          },
        },
        {
          test: /\.ts$/,
          use: 'ts-loader',
          exclude: /node_modules/,
        },
        {
          test: /\.css$/,
          oneOf: [
            {
              // Overlay stylesheet is injected as a raw string into the
              // closed Shadow Root attached by the review overlay.
              include: path.resolve(__dirname, 'src/ui/overlay/overlay-styles.css'),
              use: [
                {
                  loader: 'css-loader',
                  options: { url: false, exportType: 'string' },
                },
              ],
            },
            {
              use: [MiniCssExtractPlugin.loader, { loader: 'css-loader', options: { url: false } }],
            },
          ],
        },
      ],
    },

    plugins: [
      new MiniCssExtractPlugin({
        filename: '[name].css',
      }),

      new LocalNerAssetsPlugin({
        rootDir: __dirname,
        requirePreparedModel,
      }),

      new TermsHtmlPlugin({ rootDir: __dirname }),

      // Copy static files to dist/
      new CopyPlugin({
        patterns: [
          { from: 'manifest.json', to: '.' },
          { from: 'LICENSE', to: '.' },
          { from: 'NOTICE', to: '.' },
          { from: 'TERMS.md', to: '.' },
          { from: 'THIRD_PARTY_NOTICES.md', to: '.' },
          { from: 'docs/assets/logo-privacy-guardrail-black.png', to: 'legal/logo-privacy-guardrail-black.png' },
          { from: 'src/assets', to: 'assets', globOptions: { ignore: ['**/.DS_Store'] } },
          { from: 'src/assets/fonts', to: 'fonts' },
          { from: 'src/ui/banner/de-anon-banner.css', to: 'ui/banner/' },
          // Copy the generated wasm-bindgen binary asset for runtime loading.
          {
            from: 'crate/pkg/privacy_guardrail_wasm_bg.wasm',
            to: 'wasm/[name][ext]',
            noErrorOnMissing: true,
          },
          {
            from: 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
            to: 'vendor/pdfjs/pdf.worker.min.mjs',
          },
          {
            from: 'node_modules/pdfjs-dist/cmaps',
            to: 'vendor/pdfjs/cmaps',
          },
          {
            from: 'node_modules/tesseract.js/dist/worker.min.js',
            to: 'vendor/tesseract/worker.min.js',
            transform: (content) => Buffer.from(stripTesseractRemoteDefaults(content.toString('utf8')), 'utf8'),
          },
          {
            from: 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
            to: 'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
          },
          ...OCR_ASSETS.map((asset) => ({
            from: path.join('generated', 'models', 'ocr', asset.name),
            to: 'models/ocr/[name][ext]',
            noErrorOnMissing: !requirePreparedOcr,
          })),
          ...getNerAssetCopyPatterns(__dirname),
        ],
      }),

      // Popup HTML
      new HtmlWebpackPlugin({
        template: 'src/popup/popup.html',
        filename: 'popup/popup.html',
        chunks: ['popup/popup'],
      }),

      // Options page HTML
      new HtmlWebpackPlugin({
        template: 'src/options/options.html',
        filename: 'options/options.html',
        chunks: ['options/options'],
      }),

      // Offscreen HTML
      new HtmlWebpackPlugin({
        template: 'src/offscreen/offscreen.html',
        filename: 'offscreen/offscreen.html',
        chunks: ['offscreen/offscreen'],
      }),

      // Lightweight passive system-check offscreen HTML
      new HtmlWebpackPlugin({
        template: 'src/system-check/system-check-offscreen.html',
        filename: 'system-check/system-check-offscreen.html',
        chunks: ['system-check/system-check-offscreen'],
      }),
    ],

    // Chrome extensions require specific settings
    optimization: {
      splitChunks: false, // Don't split — each entry must be self-contained
    },

    devtool: 'cheap-module-source-map',

    experiments: {
      asyncWebAssembly: true,
    },
  };
};
