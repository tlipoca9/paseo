// Electron 44 Chromium provides native Web Crypto, TextEncoder, and TextDecoder,
// so the desktop ESM entry avoids bundling the 63 KB JS Buffer fallback.
export function polyfillCrypto(): void {}
