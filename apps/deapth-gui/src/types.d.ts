/// <reference types="vite/client" />
declare module '*.svg?url' { const src: string; export default src }
interface Window {
  deapthDesktop?: {
    getVersion: () => Promise<{ version: string; platform: string }>
    listConnections: () => Promise<{ activeId: string | null; connections: Array<{ id: string; name: string; kind: string; url: string; hasTicket: boolean; version?: string }> }>
    saveConnection: (input: { id?: string; name?: string; url?: string; ticket?: string; version?: string }) => Promise<{ ok: boolean; id?: string; error?: string }>
    testConnection: (input: { url?: string; ticket?: string }) => Promise<{ ok: boolean; latency_ms?: number; version?: string; error?: string }>
    deleteConnection: (id: string) => Promise<{ ok: boolean }>
    activateConnection: (id: string | null) => Promise<{ ok: boolean; activeId: string | null }>
    getGatewayGrant: () => Promise<{ ok: boolean; grant?: { url: string; protocols: string[]; profile_id?: string; instance_id?: string }; error?: string }>
    restartGateway: () => Promise<{ ok: boolean; stopped?: boolean; pid?: number; error?: string }>
    artifactFetch: (path: string) => Promise<{ ok: boolean; mime?: string; base64?: string; error?: string }>
    probeUrl?: (url: string) => Promise<{ ok: boolean; status?: number }>
    startPreviewBridge?: (input: { origin: string; lease: string }) => Promise<{ ok: boolean; url?: string; error?: string }>
    importTheme: () => Promise<{ ok: boolean; canceled?: boolean; error?: string; theme?: { id: string; name: string; tokens: Record<string, string> } }>
    exportTheme: (theme: { id?: string; name?: string; tokens?: Record<string, string> }) => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
    listUiPlugins: () => Promise<{ ok: boolean; error?: string; plugins: Array<{ key: string; id: string; name: string; version?: string; description?: string; permissions?: string[]; contributes?: Record<string, unknown>; hasEntry?: boolean; path?: string }> }>
    getUiPluginEntry: (key: string) => Promise<{ ok: boolean; html?: string; name?: string; error?: string }>
    notify: (input: { title?: string; body?: string }) => Promise<{ ok: boolean; error?: string }>
    checkUpdates: (repo: string) => Promise<{ ok: boolean; current?: string; latest?: string; hasUpdate?: boolean; url?: string; notes?: string; publishedAt?: string; releaseError?: string; behind?: number | null; behindError?: string; error?: string }>
    runUpdate: () => Promise<{ ok: boolean; error?: string }>
    perfSelfTest: () => Promise<boolean>
    appMetrics: () => Promise<{ ok: boolean; metrics?: Array<{ type: string; pid: number; workingSetSizeKB: number }>; error?: string }>
    saveFile: (input: { defaultName?: string; content: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
    openPrivacy: (kind: string) => Promise<{ ok: boolean; error?: string }>
    runDoctor: () => Promise<{ ok: boolean; status?: number | null; stdout?: string; stderr?: string; error?: string }>
    showInFolder: (p: string) => Promise<{ ok: boolean; error?: string }>
    openExternal: (url: string) => Promise<boolean>
    openPath: (p: string) => Promise<{ ok: boolean; error?: string }>
    savePaste: (input: { text: string; seq?: number }) => Promise<{ ok: boolean; path?: string; lines?: number; error?: string }>
    saveClipboardImage: () => Promise<string | null>
    pickFiles: () => Promise<string[]>
    pathForFile: (file: File) => string
    browserShow: (opts: { url?: string; bounds?: { x: number; y: number; width: number; height: number } }) => Promise<{ ok: boolean; error?: string }>
    browserHide: () => Promise<{ ok: boolean }>
    browserAction: (action: 'back' | 'forward' | 'reload') => Promise<{ ok: boolean }>
    onMenuAction: (cb: (action: string) => void) => () => void
    onBrowserEvent: (cb: (ev: { type?: string; url?: string; title?: string; loading?: boolean; code?: number; desc?: string }) => void) => () => void
  }
}
