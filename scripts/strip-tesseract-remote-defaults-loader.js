// Strips unused jsDelivr CDN fallback strings from tesseract.js so Chrome Web
// Store's static Manifest V3 remote-code scanner never flags dead defaults.
// Runtime code in src/offscreen/ocr-engine.ts always passes explicit local
// chrome.runtime.getURL(...) paths for workerPath, corePath, and langPath.

const CDN_URL_PATTERN = /https:\/\/cdn\.jsdelivr\.net\/npm\/[A-Za-z0-9@._/${}-]+/g;

function stripTesseractRemoteDefaults(source) {
  return source.replace(CDN_URL_PATTERN, '');
}

module.exports = function stripTesseractRemoteDefaultsLoader(source) {
  return stripTesseractRemoteDefaults(source);
};

module.exports.stripTesseractRemoteDefaults = stripTesseractRemoteDefaults;
