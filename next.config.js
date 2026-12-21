const path = require('node:path')

const isDev = process.env.NODE_ENV !== 'production'

/**
 * Content-Security-Policy (local-only data guarantee). Pages may load scripts, styles, fonts,
 * images and data only from the app itself — no CDNs, web fonts, analytics or third-party bank
 * widgets (bank data comes in from statement files you import). 'unsafe-inline' scripts are
 * required by Next's inline hydration payload; 'unsafe-eval' and ws: only in `next dev` (hot
 * reload).
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? ' ws: wss:' : ''}`,
  "frame-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ')

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
]

/** Offline OCR engine + language data (see outputFileTracingIncludes below). */
const ocrAssets = [
  './node_modules/tesseract.js/**/*',
  './node_modules/tesseract.js-core/package.json',
  './node_modules/tesseract.js-core/index.js',
  './node_modules/tesseract.js-core/*-lstm.js',
  './node_modules/tesseract.js-core/*-lstm.wasm',
  // tesseract.js 7.0.0's Node worker hands getCore() the boolean `lstmOnly` where it expects an
  // OEM number, so it always loads the full (legacy + LSTM) core for the CPU's SIMD level, even
  // with OEM 1. Ship those builds too, or OCR aborts with ENOENT on the missing .wasm.
  './node_modules/tesseract.js-core/tesseract-core{,-simd,-relaxedsimd}.{js,wasm}',
  './node_modules/@tesseract.js-data/eng/package.json',
  './node_modules/@tesseract.js-data/eng/4.0.0_best_int/**/*',
  './node_modules/{bmp-js,idb-keyval,is-url,node-fetch,whatwg-url,tr46,webidl-conversions,regenerator-runtime,wasm-feature-detect,zlibjs}/**/*',
]

/** @type {import('next').NextConfig} */
const nextConfig = {
  // App version for the sidebar footer, from package.json (the version electron-updater compares).
  env: { NEXT_PUBLIC_APP_VERSION: require('./package.json').version },
  // 'standalone' emits .next/standalone/server.js which the Electron main process launches
  // as the desktop app's local backend (bundling the accounting engine + PGlite).
  output: 'standalone',
  // This app lives in a subfolder with a parent lockfile; pin the tracing root so the
  // standalone bundle is rooted at this project, not the parent directory.
  outputFileTracingRoot: path.join(__dirname),
  experimental: {
    serverActions: {
      bodySizeLimit: '10mb',
    },
    // The middleware runs on every /api route, and Next gives the route only this much of a
    // request body (10 MB when not set): a larger backup being restored, QuickBooks file or
    // attachment arrived cut off and read as damaged. Keep equal to MAX_REQUEST_BODY_MB in
    // lib/net/requestBody.ts (lib/net/requestBody.test.ts checks it). Next copies a body this large
    // into memory before middleware or a route checks who sent it, so the multi-user proxy
    // (electron/hosting.js BODY_LIMITS) forwards a body over 1 MB from another computer only once
    // that computer has signed in.
    middlewareClientMaxBodySize: '256mb',
  },
  // PGlite ships a wasm/native asset; keep it external so Next traces it for standalone.
  // pdfjs-dist (QuickBooks PDF report import) loads its worker module at runtime; bundling it
  // breaks that lookup, so it is required from node_modules as-is.
  serverExternalPackages: ['@electric-sql/pglite', 'pdfjs-dist', 'tesseract.js'],
  // Receipt capture reads photos with offline OCR (lib/receipts/ocr.ts): tesseract.js starts a
  // worker thread that loads the WebAssembly engine and the bundled English language data from
  // node_modules at runtime, which file tracing can't see. Ship them with the receipt routes so
  // the packaged desktop app never needs to download anything (see ocrAssets for which engine
  // builds are shipped and why).
  outputFileTracingIncludes: {
    '/api/receipts': ocrAssets,
    '/api/receipts/**': ocrAssets,
  },
  // No "X-Powered-By: Next.js" fingerprint on a server that may be shared on the tailnet.
  poweredByHeader: false,
  // No image optimizer: /_next/image answers 404 instead of fetching the image it is asked for
  // with a request of its own, which carries none of the caller's headers (so the server could
  // not tell where it came from). The app does not use next/image; plain <img> is unaffected.
  images: { unoptimized: true },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }]
  },
}

module.exports = nextConfig
