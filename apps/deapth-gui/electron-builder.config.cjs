// Deapth GUI packaging (G5) — run `electron-builder --config electron-builder.config.cjs` after building.
module.exports = {
  appId: 'com.anyforge.deapth',
  productName: 'Deapth',
  directories: { output: 'release' },
  files: ['dist/**', 'dist-electron/**', 'package.json'],
  // electron-builder skips the root node_modules of an extraResources set (its FileMatcher
  // always filters `relative === "node_modules"`), so the staged dependency tree (yaml, pino,
  // the pnpm .pnpm store…) is copied as its own resource entry — the bundled gateway needs it.
  extraResources: [
    { from: 'build/deapth', to: 'deapth' },
    { from: 'build/deapth/node_modules', to: 'deapth/node_modules' },
  ],
  mac: { category: 'public.app-category.developer-tools', target: ['dmg', 'zip'], icon: 'build/icon.icns', extendInfo: { NSMicrophoneUsageDescription: 'Deapth uses the microphone only when you start voice input.', NSScreenCaptureUsageDescription: 'Deapth uses screen capture only for the built-in browser preview and only when you choose it.', NSDocumentsFolderUsageDescription: 'Deapth reads and writes files you explicitly choose or bind to a workspace.', NSAppleEventsUsageDescription: 'Deapth opens files and folders in Finder when you ask it to.' } },
  // Auto-update feed is not configured yet (P1); provide a signed artifact URL before enabling.
  publish: null,
  win: { target: ['nsis'], icon: 'build/icon.ico' },
  linux: { target: ['AppImage'], icon: 'build/icon.png', category: 'Development' },
}

// To bundle a standalone runtime: `node apps/deapth-gui/scripts/stage-runtime.mjs` then add
// extraResources: [{ from: 'build/deapth', to: 'deapth' }] (version checked at spawn against app.getVersion()).
