/**
 * Runtime-agnostic API core shared by the Cloudflare Worker and the Vercel
 * functions. It only relies on Web standard APIs (Request / Response / crypto),
 * so the same code runs on Workers, Node 20+ and the test harness.
 */

import {
  compareVersions,
  getLatestRelease,
  normalizeVersion,
  type LatestRelease,
} from './update.js'
import { performSync, SyncError } from './sync.js'

export interface StoredState {
  data: unknown
  updatedAt: number
}

/** Last cross-instance sync outcome, shown read-only on the target instance. */
export interface SyncMeta {
  /** When the last sync that touched this instance ran. */
  lastSyncAt: number
  /** Whether that sync succeeded. */
  success: boolean
  /** Direction from the initiator's point of view: upload / download. */
  direction: 'upload' | 'download' | 'none'
  /** Optional failure message. */
  error?: string
}

export interface StateStore {
  kind: 'kv' | 'd1' | 'redis' | 'edgeone-blob' | 'file'
  getState(): Promise<StoredState | null>
  putState(data: unknown): Promise<number>
  /** Read the side-channel sync-status record, or null if never set. */
  getMeta(): Promise<SyncMeta | null>
  /** Persist the side-channel sync-status record. */
  putMeta(meta: SyncMeta): Promise<void>
}

export interface StoredAsset {
  bytes: Uint8Array<ArrayBuffer>
  contentType: string
}

export interface AssetStore {
  kind: 'r2' | 'kv' | 'blob' | 'edgeone-blob' | 'file'
  putAsset(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    contentType: string,
  ): Promise<{ key: string; url: string }>
  getAsset(key: string): Promise<StoredAsset | null>
  deleteAsset(key: string, url?: string): Promise<void>
}

export interface ApiConfig {
  adminPassword: string
  sessionSecret?: string
  state: StateStore | null
  assets: AssetStore | null
  stateMaxBytes?: number
  assetMaxBytes?: number
  tokenTtlMs?: number
  /** Actual runtime serving the API, e.g. `cloudflare-workers` / `vercel`. */
  runtime?: string
  /** Extra platform detail, e.g. `Cloudflare-Workers` or `v22.14.0`. */
  platform?: string
  /** Injectable version lookup for tests and private mirrors. */
  updateChecker?: (options: { force?: boolean }) => Promise<LatestRelease>
  /** Injectable fetch for cross-instance sync tests. */
  syncFetch?: typeof fetch
  /** Peer address from the Node server; when set it is the only trusted client IP. */
  clientIp?: string
  /** Trust X-Forwarded-* headers (set when running behind a reverse proxy). */
  trustProxy?: boolean
}

const DEFAULT_STATE_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_ASSET_MAX_BYTES = 6 * 1024 * 1024
const DEFAULT_TOKEN_TTL = 7 * 24 * 60 * 60 * 1000
const ALLOWED_IMAGE_TYPES = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/svg+xml', 'svg'],
  ['image/avif', 'avif'],
  ['image/x-icon', 'ico'],
  ['image/vnd.microsoft.icon', 'ico'],
])

const ASSET_FOLDERS = {
  icon: 'icons',
  icons: 'icons',
  wallpaper: 'wallpapers',
  wallpapers: 'wallpapers',
  avatar: 'avatars',
  avatars: 'avatars',
} as const

type AssetFolder = (typeof ASSET_FOLDERS)[keyof typeof ASSET_FOLDERS]

function parseAssetFolder(value: unknown): AssetFolder | null {
  if (typeof value !== 'string') return null
  const folder = ASSET_FOLDERS[value.trim().toLowerCase() as keyof typeof ASSET_FOLDERS]
  return folder ?? null
}

function newAssetKey(extension: string, folder: AssetFolder): string {
  return `${folder}/asset-${crypto.randomUUID().replaceAll('-', '')}.${extension}`
}

const encoder = new TextEncoder()

async function readBytesLimited(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: Uint8Array<ArrayBuffer> } | { ok: false; tooLarge: boolean }> {
  const declared = Number(request.headers.get('content-length') || '0')
  if (declared > maxBytes) return { ok: false, tooLarge: true }
  if (!request.body) return { ok: true, value: new Uint8Array(0) }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { ok: false, tooLarge: true }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, value: merged }
}

async function readJsonLimited(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const parsed = await readBytesLimited(request, maxBytes)
  if (!parsed.ok) return parsed
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(parsed.value)) }
  } catch {
    return { ok: false, tooLarge: false }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...headers,
    },
  })
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function sha256(value: string): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return new Uint8Array(digest)
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index]
  return diff === 0
}

export async function safePasswordEqual(input: string, expected: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(input), sha256(expected)])
  return bytesEqual(left, right)
}

function tokenSecret(config: ApiConfig): string {
  return config.sessionSecret?.trim() || `hares-nav:${config.adminPassword}`
}

async function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage],
  )
}

export async function createToken(
  config: ApiConfig,
): Promise<{ token: string; expiresAt: number }> {
  const ttl = config.tokenTtlMs ?? DEFAULT_TOKEN_TTL
  const now = Date.now()
  const expiresAt = now + ttl
  const payload = toBase64Url(
    encoder.encode(JSON.stringify({ sub: 'cloud-admin', iat: now, exp: expiresAt })),
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(tokenSecret(config), 'sign'),
    encoder.encode(payload),
  )
  return { token: `${payload}.${toBase64Url(new Uint8Array(signature))}`, expiresAt }
}

export async function verifyToken(token: string, config: ApiConfig): Promise<boolean> {
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return false
  try {
    const valid = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(tokenSecret(config), 'verify'),
      fromBase64Url(signature),
      encoder.encode(payload),
    )
    if (!valid) return false
    const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as {
      sub?: string
      exp?: number
    }
    return decoded.sub === 'cloud-admin' && typeof decoded.exp === 'number' && decoded.exp > Date.now()
  } catch {
    return false
  }
}

function bearerToken(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() ?? ''
}

async function requireAuth(request: Request, config: ApiConfig): Promise<Response | null> {
  const token = bearerToken(request)
  if (!token || !(await verifyToken(token, config))) {
    return json(401, { error: 'unauthorized', message: '登录状态无效或已过期' })
  }
  return null
}

export function isAppData(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.config)) return false
  return ['groups', 'items', 'searchEngines', 'gallery'].every((key) =>
    Array.isArray(value[key]),
  )
}

/** Keeps only the five persisted sections; legacy `users`, announcement and window-mode fields are dropped. */
export function sanitizeState(value: unknown): Record<string, unknown> | null {
  if (!isAppData(value)) return null
  const config = { ...(value.config as Record<string, unknown>) }
  delete config.showAnnouncement
  delete config.announcementText
  config.defaultOpenMode = config.defaultOpenMode === 'self' ? 'self' : 'new'
  const items = (value.items as unknown[])
    .filter(isRecord)
    .map((item) => {
      const next = { ...item }
      delete next.windowWidth
      delete next.windowHeight
      next.openMode = next.openMode === 'self' ? 'self' : 'new'
      return next
    })
  return {
    config,
    groups: (value.groups as unknown[]).filter(isRecord),
    items,
    searchEngines: (value.searchEngines as unknown[]).filter(isRecord),
    gallery: (value.gallery as unknown[]).filter(isRecord),
  }
}

export function publicState(
  data: unknown,
  options: { locked?: boolean } = {},
): Record<string, unknown> | null {
  const state = sanitizeState(data)
  if (!state) return null
  // The profile belongs to the administrator account and is only returned by
  // the authenticated `?full=1` endpoint. Public visits still get the rest of
  // the config (theme, site name, logo, ...) for rendering.
  const publicConfig = { ...(state.config as Record<string, unknown>) }
  delete publicConfig.adminName
  delete publicConfig.adminAvatar
  // Per-instance sync settings (incl. the remote admin password) must never be
  // exposed to public visitors.
  delete publicConfig.syncRemoteUrl
  delete publicConfig.syncPassword
  delete publicConfig.syncMode
  delete publicConfig.syncIncludeAssets
  if (options.locked) {
    // Public access is disabled: only expose the configuration needed for the
    // login screen (theme, name, logo, ...) and hide all navigation content.
    return {
      config: publicConfig,
      groups: [],
      items: [],
      searchEngines: [],
      gallery: [],
      locked: true,
    }
  }

  // Visitors must never receive hidden cards/groups, even though the admin
  // full-state endpoint still needs them. The browser already filters these
  // for rendering, but the public JSON itself must not contain the data.
  const groups = Array.isArray(state.groups) ? state.groups : []
  const items = Array.isArray(state.items) ? state.items : []
  const visibleGroups = groups.filter(
    (group) => isRecord(group) && !group.hidden,
  )
  const visibleGroupIds = new Set(
    visibleGroups
      .map((group) => (isRecord(group) && typeof group.id === 'string' ? group.id : null))
      .filter((id): id is string => Boolean(id)),
  )
  return {
    ...state,
    config: publicConfig,
    groups: visibleGroups,
    items: items.filter(
      (item) =>
        isRecord(item) &&
        !item.hidden &&
        typeof item.groupId === 'string' &&
        visibleGroupIds.has(item.groupId),
    ),
  }
}

function requestIp(request: Request, config: ApiConfig): string {
  // Only trust forwarding headers when the operator explicitly opted in (for
  // example when Docker sits behind a reverse proxy). Without TRUST_PROXY the
  // socket peer address is authoritative, so clients cannot spoof X-Forwarded-For.
  if (config.trustProxy) {
    const forwarded =
      request.headers.get('x-real-ip')?.trim() ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  if (config.clientIp) return config.clientIp
  const runtime = config.runtime ?? ''
  if (runtime === 'docker' || runtime === 'fnos') return 'local'
  if (runtime === 'cloudflare-workers') {
    return request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
  }
  if (runtime === 'vercel' || runtime === 'edgeone' || config.trustProxy) {
    return (
      request.headers.get('x-real-ip')?.trim() ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      'unknown'
    )
  }
  // Unknown runtime (tests and custom servers): accept platform headers.
  return (
    request.headers.get('cf-connecting-ip')?.trim() ||
    request.headers.get('x-real-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  )
}

const loginAttempts = new Map<string, { count: number; resetAt: number }>()
const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_ATTEMPTS = 8

function tooManyAttempts(ip: string): boolean {
  const now = Date.now()
  if (loginAttempts.size > 5000) {
    for (const [key, record] of loginAttempts) {
      if (record.resetAt <= now) loginAttempts.delete(key)
    }
  }
  const record = loginAttempts.get(ip)
  if (!record || record.resetAt <= now) {
    loginAttempts.set(ip, { count: 0, resetAt: now + LOGIN_WINDOW_MS })
    return false
  }
  return record.count >= LOGIN_MAX_ATTEMPTS
}

function recordFailedAttempt(ip: string) {
  const now = Date.now()
  const record = loginAttempts.get(ip)
  if (!record || record.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
    return
  }
  record.count += 1
}

function clearAttempts(ip: string) {
  loginAttempts.delete(ip)
}

function assetKey(value: string): string | null {
  let key: string
  try {
    key = decodeURIComponent(value)
  } catch {
    return null
  }
  if (!key || key.length > 200 || key.startsWith('/') || key.includes('\\') || key.includes('..')) {
    return null
  }
  // Blob stores prefix keys with a slash (`hares-panel/asset-...`).
  return /^[a-zA-Z0-9._/-]+$/.test(key) ? key : null
}

function contentTypeFromKey(key: string): string {
  const extension = key.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon',
  }
  return map[extension] ?? 'application/octet-stream'
}

function healthBody(config: ApiConfig, ok: boolean, storageError?: string) {
  return {
    app: 'hares-panel',
    version: 1,
    ok,
    runtime: config.runtime ?? null,
    platform: config.platform ?? null,
    storage: config.state?.kind ?? null,
    assets: config.assets?.kind ?? null,
    auth: Boolean(config.adminPassword),
    limits: {
      stateBytes: config.stateMaxBytes ?? DEFAULT_STATE_MAX_BYTES,
      assetBytes: config.assetMaxBytes ?? DEFAULT_ASSET_MAX_BYTES,
    },
    ...(storageError ? { storageError } : {}),
  }
}

async function handleHealth(config: ApiConfig): Promise<Response> {
  if (!config.state) {
    return json(200, healthBody(config, false))
  }
  try {
    await config.state.getState()
    return json(200, healthBody(config, true))
  } catch {
    return json(200, healthBody(config, false, 'storage_unavailable'))
  }
}

async function handleUpdate(request: Request, config: ApiConfig, url: URL): Promise<Response> {
  const requested = url.searchParams.get('current')?.trim() ?? ''
  const currentVersion = requested ? normalizeVersion(requested) : null
  const force = url.searchParams.get('force') === '1'
  if (force) {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
  }
  const updateChecker = config.updateChecker ?? getLatestRelease

  let latest: LatestRelease
  try {
    latest = await updateChecker({ force })
  } catch (error) {
    console.error('[hares-panel] update check failed', error)
    return json(502, {
      error: 'update_check_failed',
      message: '无法检查更新，请确认服务器可以访问 Docker Hub / GitHub 后重试',
    })
  }

  return json(200, {
    currentVersion,
    latestVersion: latest.latestVersion,
    latestTag: latest.latestTag,
    image: latest.image,
    source: latest.source,
    publishedAt: latest.publishedAt,
    checkedAt: latest.checkedAt,
    changelog: latest.changelog ?? null,
    updateAvailable: currentVersion
      ? compareVersions(latest.latestVersion, currentVersion) > 0
      : null,
  })
}

async function handleLogin(request: Request, config: ApiConfig): Promise<Response> {
  if (!config.state) {
    return json(503, { error: 'not_configured', message: '云端存储尚未配置' })
  }
  if (!config.adminPassword) {
    return json(503, { error: 'no_password', message: '尚未设置 ADMIN_PASSWORD 环境变量' })
  }
  const ip = requestIp(request, config)
  if (tooManyAttempts(ip)) {
    return json(429, { error: 'rate_limited', message: '尝试次数过多，请稍后再试' })
  }
  let password = ''
  const parsed = await readJsonLimited(request, 16 * 1024)
  if (!parsed.ok) {
    return parsed.tooLarge
      ? json(413, { error: 'too_large', message: '请求内容过大' })
      : json(400, { error: 'bad_request', message: '请求格式不正确' })
  }
  const body = parsed.value as { password?: unknown } | null
  password = typeof body?.password === 'string' ? body.password : ''
  if (!password || !(await safePasswordEqual(password, config.adminPassword))) {
    recordFailedAttempt(ip)
    return json(401, { error: 'invalid_password', message: '管理员密码不正确' })
  }
  clearAttempts(ip)
  const session = await createToken(config)
  return json(200, { ...session, storage: config.state.kind, assets: config.assets?.kind ?? null })
}

async function handleSessionRefresh(request: Request, config: ApiConfig): Promise<Response> {
  const unauthorized = await requireAuth(request, config)
  if (unauthorized) return unauthorized
  const session = await createToken(config)
  return json(200, session)
}

async function handleSync(request: Request, config: ApiConfig, url: URL): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' })
  const unauthorized = await requireAuth(request, config)
  if (unauthorized) return unauthorized

  const parsed = await readJsonLimited(request, 64 * 1024)
  if (!parsed.ok) {
    return parsed.tooLarge
      ? json(413, { error: 'too_large', message: '同步请求内容过大' })
      : json(400, { error: 'bad_request', message: '同步请求格式不正确' })
  }
  if (!isRecord(parsed.value)) {
    return json(400, { error: 'bad_request', message: '同步请求格式不正确' })
  }

  try {
    const result = await performSync(config, parsed.value, {
      localOrigin: url.origin,
      fetchImpl: config.syncFetch,
    })
    return json(200, result)
  } catch (error) {
    if (error instanceof SyncError) {
      if (config.state) {
        try {
          await config.state.putMeta({
            lastSyncAt: Date.now(),
            success: false,
            direction: 'none',
            error: error.message,
          })
        } catch {
          // Best effort: a failed status write must not change the response.
        }
      }
      return json(error.status, { error: error.code, message: error.message })
    }
    throw error
  }
}

async function handleSyncStatus(request: Request, config: ApiConfig): Promise<Response> {
  if (!config.state) {
    return json(503, { error: 'not_configured', message: '云端存储尚未配置' })
  }
  if (request.method === 'GET') {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    let meta: SyncMeta | null = null
    try {
      meta = await config.state.getMeta()
    } catch {
      return json(503, { error: 'storage_unavailable', message: '云端存储暂时不可用' })
    }
    return json(200, { meta })
  }
  if (request.method === 'POST') {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    const parsed = await readJsonLimited(request, 16 * 1024)
    if (!parsed.ok || !isRecord(parsed.value)) {
      return json(400, { error: 'bad_request', message: '同步状态格式不正确' })
    }
    const value = parsed.value
    const meta: SyncMeta = {
      lastSyncAt:
        typeof value.lastSyncAt === 'number' && Number.isFinite(value.lastSyncAt)
          ? value.lastSyncAt
          : Date.now(),
      success: value.success !== false,
      direction:
        value.direction === 'upload' || value.direction === 'download'
          ? value.direction
          : 'none',
      ...(typeof value.error === 'string' && value.error ? { error: value.error } : {}),
    }
    try {
      await config.state.putMeta(meta)
    } catch {
      return json(503, { error: 'storage_unavailable', message: '保存同步状态失败' })
    }
    return json(200, { meta })
  }
  return json(405, { error: 'method_not_allowed' })
}

async function handleState(request: Request, config: ApiConfig, url: URL): Promise<Response> {
  if (!config.state) {
    return json(503, { error: 'not_configured', message: '云端存储尚未配置' })
  }
  if (request.method === 'GET') {
    const full = url.searchParams.get('full') === '1'
    if (full) {
      const unauthorized = await requireAuth(request, config)
      if (unauthorized) return unauthorized
    }
    let stored: StoredState | null
    try {
      stored = await config.state.getState()
    } catch {
      return json(503, { error: 'storage_unavailable', message: '云端存储暂时不可用' })
    }
    if (!stored) return json(404, { error: 'empty', message: '服务端还没有数据' })
    if (full) {
      const data = sanitizeState(stored.data)
      if (!data) return json(500, { error: 'invalid_state', message: '服务端数据格式不正确' })
      return json(200, { data, updatedAt: stored.updatedAt })
    }
    const storedConfig = isRecord(stored.data) && isRecord(stored.data.config) ? stored.data.config : null
    const locked = storedConfig?.publicAccess === false
    const data = publicState(stored.data, { locked })
    if (!data) return json(500, { error: 'invalid_state', message: '服务端数据格式不正确' })
    return json(200, { data, updatedAt: stored.updatedAt, public: true, locked })
  }

  if (request.method === 'PUT') {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    const max = config.stateMaxBytes ?? DEFAULT_STATE_MAX_BYTES
    const parsed = await readJsonLimited(request, max)
    if (!parsed.ok) {
      return parsed.tooLarge
        ? json(413, { error: 'too_large', message: '导航数据超过大小限制' })
        : json(400, { error: 'bad_request', message: '请求格式不正确' })
    }
    const body = parsed.value as { data?: unknown } | null
    const data = sanitizeState(body?.data)
    if (!data) {
      return json(400, { error: 'invalid_state', message: '导航数据格式不正确' })
    }
    const serialized = JSON.stringify(data)
    if (encoder.encode(serialized).byteLength > max) {
      return json(413, { error: 'too_large', message: '导航数据超过大小限制' })
    }
    try {
      const updatedAt = await config.state.putState(data)
      return json(200, { updatedAt })
    } catch {
      return json(503, { error: 'storage_unavailable', message: '写入云端存储失败' })
    }
  }

  return json(405, { error: 'method_not_allowed' })
}

/**
 * Proxy for the Bing daily wallpaper API.
 *
 * Browsers cannot call the upstream Bing APIs directly in development because
 * they do not send `Access-Control-Allow-Origin`, so a cross-origin `fetch()`
 * is rejected. Proxying through our own origin removes the CORS check entirely
 * and keeps every deployment (Docker, Workers, Vercel, EdgeOne) on the same
 * code path.
 *
 * Only well-known Bing wallpaper providers are accepted for anonymous calls.
 * A non-allowlisted endpoint (e.g. a self-hosted instance) must either be
 * configured by the administrator as `config.bingWallpaperUrl` or be requested
 * with a valid admin token. Redirects are followed manually and re-validated on
 * every hop so the proxy cannot be pointed at internal services.
 */
const BING_ENDPOINT_HOSTS = [
  'api.bimg.cc',
  'bing.xinac.net',
  'bing.com',
  'cn.bing.com',
  'www.bing.com',
]

function isAllowlistedBingHost(hostname: string) {
  const host = hostname.toLowerCase()
  return BING_ENDPOINT_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

function isBlockedBingAddress(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|]$/g, '')
  if (!host || host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (/^169\.254\./.test(host)) return true
  if (/^(fe80:|fc00:|fd00:)/i.test(host)) return true
  return /^::ffff:(127\.|169\.254\.)/i.test(host)
}

async function isBingEndpointAllowed(
  endpoint: URL,
  request: Request,
  config: ApiConfig,
): Promise<boolean> {
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') return false
  if (isBlockedBingAddress(endpoint.hostname)) return false
  if (isAllowlistedBingHost(endpoint.hostname)) return true

  const token = bearerToken(request)
  if (token && (await verifyToken(token, config))) return true

  if (config.state) {
    try {
      const stored = await config.state.getState()
      const data = stored?.data
      if (
        isRecord(data) &&
        isRecord(data.config) &&
        typeof data.config.bingWallpaperUrl === 'string'
      ) {
        const configured = data.config.bingWallpaperUrl.trim()
        if (configured) {
          try {
            if (new URL(configured).toString() === endpoint.toString()) return true
          } catch {
            // Ignore a malformed configured URL: it simply is not allowed.
          }
        }
      }
    } catch {
      // If the stored config cannot be read, fall back to the allowlist only.
    }
  }
  return false
}

async function handleBingWallpaper(
  request: Request,
  config: ApiConfig,
  url: URL,
): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' })

  const DEFAULT_ENDPOINT = 'https://api.bimg.cc/today'
  const MAX_REDIRECTS = 3
  const MAX_JSON_BYTES = 256 * 1024

  const requested = url.searchParams.get('url')?.trim() ?? ''
  let endpoint: URL
  try {
    endpoint = new URL(requested || DEFAULT_ENDPOINT)
  } catch {
    return json(400, { error: 'bad_url', message: '壁纸接口地址格式不正确' })
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    return json(400, { error: 'bad_url', message: '壁纸接口地址只支持 http 或 https' })
  }
  if (!(await isBingEndpointAllowed(endpoint, request, config))) {
    return json(403, {
      error: 'endpoint_not_allowed',
      message: '该壁纸接口地址未被允许；请由管理员在设置中配置，或登录后再试',
    })
  }

  const fetcher = config.syncFetch ?? fetch
  let current = endpoint
  let upstream: Response | null = null
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      upstream = await fetcher(current.toString(), {
        redirect: 'manual',
        headers: { accept: 'application/json', 'user-agent': 'hares-panel/1' },
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      return json(502, { error: 'upstream_unreachable', message: '无法连接必应壁纸接口' })
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location')
      if (!location) break
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return json(502, { error: 'upstream_redirect', message: '必应壁纸接口重定向地址无效' })
      }
      if (!(await isBingEndpointAllowed(next, request, config))) {
        return json(403, {
          error: 'endpoint_not_allowed',
          message: '必应壁纸接口重定向到了不允许的地址',
        })
      }
      current = next
      upstream = null
      continue
    }
    break
  }
  if (!upstream) {
    return json(502, { error: 'upstream_redirect', message: '必应壁纸接口重定向次数过多' })
  }

  if (!upstream.ok) {
    return json(502, {
      error: 'upstream_failed',
      message: `必应壁纸接口返回 ${upstream.status}`,
    })
  }

  const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('json')) {
    // `format=jpg` style responses redirect straight to the image; the final URL
    // is what callers want.
    return json(200, { url: current.toString() }, { 'cache-control': 'public, max-age=1800' })
  }

  let text: string
  try {
    text = await upstream.text()
  } catch {
    return json(502, { error: 'upstream_bad_json', message: '必应壁纸接口返回了无法识别的数据' })
  }
  if (encoder.encode(text).byteLength > MAX_JSON_BYTES) {
    return json(502, { error: 'upstream_too_large', message: '必应壁纸接口返回的数据过大' })
  }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return json(502, { error: 'upstream_bad_json', message: '必应壁纸接口返回了无法识别的数据' })
  }

  let imageUrl = ''
  if (isRecord(payload) && typeof payload.url === 'string') {
    // bing.xinac.net returns { url: "https://..." }.
    imageUrl = payload.url
  } else if (
    isRecord(payload) &&
    Array.isArray(payload.data) &&
    payload.data.length > 0
  ) {
    // api.bimg.cc returns { code, msg, data: [{ url: "https://..." }, ...] }.
    const first = payload.data[0]
    imageUrl = isRecord(first) && typeof first.url === 'string' ? first.url : ''
  } else if (typeof payload === 'string') {
    // Some providers reply with the bare URL as a string.
    imageUrl = payload
  }
  if (!/^https?:\/\//i.test(imageUrl)) {
    return json(502, { error: 'upstream_no_image', message: '必应壁纸接口没有返回图片地址' })
  }

  // Bing rotates the image once per day; half an hour of caching is plenty.
  return json(200, { url: imageUrl }, { 'cache-control': 'public, max-age=1800' })
}

async function handleAssets(request: Request, config: ApiConfig, url: URL): Promise<Response> {
  if (!config.assets) {
    return json(503, { error: 'not_configured', message: '图床尚未配置' })
  }

  const rest = url.pathname.replace(/^\/api\/assets\/?/, '')

  if (!rest) {
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' })
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    let form: FormData
    try {
      form = await request.formData()
    } catch {
      return json(400, { error: 'bad_request', message: '无法读取上传内容' })
    }
    const file = form.get('file')
    if (!(file instanceof Blob)) {
      return json(400, { error: 'missing_file', message: '请选择要上传的图片' })
    }
    const contentType = (file.type || 'application/octet-stream').toLowerCase()
    const extension = ALLOWED_IMAGE_TYPES.get(contentType)
    if (!extension) {
      return json(415, { error: 'unsupported_type', message: '仅支持 PNG / JPEG / WebP / GIF / SVG / AVIF / ICO' })
    }
    const max = config.assetMaxBytes ?? DEFAULT_ASSET_MAX_BYTES
    if (file.size > max) {
      return json(413, { error: 'too_large', message: `图片不能超过 ${Math.round(max / 1024 / 1024)} MB` })
    }
    const rawCategory = form.get('category') ?? form.get('folder')
    const folder =
      rawCategory == null || rawCategory === ''
        ? 'icons'
        : parseAssetFolder(rawCategory)
    if (!folder) {
      return json(400, {
        error: 'bad_category',
        message: '图片分类只能是 icon、wallpaper 或 avatar',
      })
    }
    const key = newAssetKey(extension, folder)
    const bytes = new Uint8Array(await file.arrayBuffer())
    try {
      const stored = await config.assets.putAsset(key, bytes, contentType)
      return json(
        201,
        { key: stored.key, url: stored.url, size: bytes.byteLength, contentType },
      )
    } catch {
      return json(503, { error: 'asset_store_unavailable', message: '上传图片失败' })
    }
  }

  const key = assetKey(rest)
  if (!key) return json(400, { error: 'bad_key', message: '图片标识不正确' })

  if (request.method === 'GET' || request.method === 'HEAD') {
    try {
      const asset = await config.assets.getAsset(key)
      if (!asset) return json(404, { error: 'not_found' })
      const contentType = asset.contentType || contentTypeFromKey(key)
      const isSvg = contentType.toLowerCase().includes('svg')
      return new Response(request.method === 'HEAD' ? null : asset.bytes, {
        status: 200,
        headers: {
          ...SECURITY_HEADERS,
          'content-type': contentType,
          'content-length': String(asset.bytes.byteLength),
          'cache-control': 'public, max-age=31536000, immutable',
          // Uploaded SVG can contain script; when opened directly it must not
          // execute in our origin. `<img>` rendering ignores these headers.
          ...(isSvg
            ? {
                'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                'content-disposition': 'attachment; filename="asset.svg"',
              }
            : {}),
        },
      })
    } catch {
      return json(503, { error: 'asset_store_unavailable' })
    }
  }

  if (request.method === 'PUT') {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    const contentType = (request.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      return json(415, {
        error: 'unsupported_type',
        message: '仅支持 PNG / JPEG / WebP / GIF / SVG / AVIF / ICO',
      })
    }
    const max = config.assetMaxBytes ?? DEFAULT_ASSET_MAX_BYTES
    const parsed = await readBytesLimited(request, max)
    if (!parsed.ok) {
      return json(413, {
        error: 'too_large',
        message: `图片不能超过 ${Math.round(max / 1024 / 1024)} MB`,
      })
    }
    if (parsed.value.byteLength === 0) {
      return json(400, { error: 'bad_request', message: '图片内容为空' })
    }
    try {
      const stored = await config.assets.putAsset(key, parsed.value, contentType)
      return json(201, {
        key: stored.key,
        url: stored.url,
        size: parsed.value.byteLength,
        contentType,
      })
    } catch {
      return json(503, { error: 'asset_store_unavailable', message: '上传图片失败' })
    }
  }

  if (request.method === 'DELETE') {
    const unauthorized = await requireAuth(request, config)
    if (unauthorized) return unauthorized
    let publicUrl: string | undefined
    try {
      const body = (await request.json()) as { url?: unknown }
      publicUrl = typeof body.url === 'string' ? body.url : undefined
    } catch {
      publicUrl = undefined
    }
    try {
      await config.assets.deleteAsset(key, publicUrl)
      return json(200, { ok: true })
    } catch {
      return json(503, { error: 'asset_store_unavailable', message: '删除图片失败' })
    }
  }

  return json(405, { error: 'method_not_allowed' })
}

export async function handleApi(request: Request, config: ApiConfig): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'

  try {
    if (path === '/api/health') {
      if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' })
      return await handleHealth(config)
    }
    if (path === '/api/update') {
      if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' })
      return await handleUpdate(request, config, url)
    }
    if (path === '/api/login') {
      if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' })
      return await handleLogin(request, config)
    }
    if (path === '/api/session/refresh') {
      if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' })
      return await handleSessionRefresh(request, config)
    }
    if (path === '/api/sync') {
      return await handleSync(request, config, url)
    }
    if (path === '/api/sync/status') {
      return await handleSyncStatus(request, config)
    }
    if (path === '/api/wallpaper/bing') {
      return await handleBingWallpaper(request, config, url)
    }
    if (path === '/api/state') {
      return await handleState(request, config, url)
    }
    if (path === '/api/assets' || path.startsWith('/api/assets/')) {
      return await handleAssets(request, config, url)
    }
    return json(404, { error: 'not_found' })
  } catch (error) {
    console.error('[hares-nav] API error', error)
    return json(500, { error: 'internal_error', message: '服务器处理请求时出错' })
  }
}
