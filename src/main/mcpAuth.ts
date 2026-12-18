// OAuth for remote MCP servers (e.g. Linear's https://mcp.linear.app/mcp).
//
// The MCP SDK does the protocol work: discovery, dynamic client registration, PKCE, token
// exchange and refresh. This module supplies what it leaves to the host:
//   - McpAuthStore: per-server credentials (client registration, tokens, discovery state),
//     kept encrypted with the OS keychain when Electron's safeStorage is available.
//   - McpOAuthProvider: the SDK's OAuthClientProvider, backed by the store.
//   - runBrowserSignIn: opens the authorization page in the browser and catches the redirect
//     on a loopback port (http://127.0.0.1:<port>/callback).

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { safeStorage } from 'electron'
import {
  auth,
  extractWWWAuthenticateParams,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens
} from '@modelcontextprotocol/client'
import type { McpOAuthConfig, McpServerConfig } from '@shared/types'
import { explainKeychainAccess } from './keychainNotice'

const SIGN_IN_TIMEOUT = 5 * 60_000

interface AuthRecord {
  /** Server URL the credentials belong to; a changed URL discards them. */
  url: string
  /** Loopback port registered as the redirect URI. */
  port?: number
  client?: StoredOAuthClientInformation
  tokens?: StoredOAuthTokens
  discovery?: OAuthDiscoveryState
}

/** Credentials for every OAuth-authenticated MCP server, in one file outside the (shareable) MCP folder. */
export class McpAuthStore {
  private records: Record<string, AuthRecord> = {}

  constructor(private file: string) {
    this.read()
  }

  get(name: string, url: string): AuthRecord {
    const r = this.records[name]
    return r && r.url === url ? r : { url }
  }

  update(name: string, url: string, patch: Partial<AuthRecord>): void {
    this.records[name] = { ...this.get(name, url), ...patch, url }
    this.write()
  }

  delete(name: string): void {
    if (!(name in this.records)) return
    delete this.records[name]
    this.write()
  }

  /** Moves a server's credentials to a new name. Returns false (and changes nothing) if there is nothing to move. */
  rename(from: string, to: string): boolean {
    if (!(from in this.records) || to in this.records || from === to) return false
    this.records[to] = this.records[from]
    delete this.records[from]
    this.write()
    return true
  }

  private read(): void {
    try {
      const raw = fs.readFileSync(this.file)
      const data = JSON.parse(raw.toString('utf8')) as { encrypted?: string } | Record<string, AuthRecord>
      if (typeof data.encrypted === 'string') {
        explainKeychainAccess()
        this.records = JSON.parse(safeStorage.decryptString(Buffer.from(data.encrypted, 'base64')))
      } else {
        this.records = data as Record<string, AuthRecord>
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        console.error('Could not read MCP credentials; you may need to sign in again:', (err as Error).message)
      this.records = {}
    }
  }

  private write(): void {
    const json = JSON.stringify(this.records)
    // Nothing saved means nothing secret: no need for the keychain (and its password prompt).
    const encrypt = Object.keys(this.records).length > 0 && safeStorage.isEncryptionAvailable()
    if (encrypt) explainKeychainAccess()
    const body = encrypt
      ? JSON.stringify({ encrypted: safeStorage.encryptString(json).toString('base64') })
      : json
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, body, { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }
}

/** OAuth settings for a server, or null when it authenticates some other way (or not at all). */
export function oauthConfig(config: McpServerConfig): McpOAuthConfig | null {
  if (config.oauth === false || !config.url) return null
  // An explicit Authorization header (an API key, a personal token) means the user chose that instead.
  if (Object.keys(config.headers ?? {}).some((h) => h.toLowerCase() === 'authorization')) return null
  return config.oauth ?? {}
}

/** A free loopback port, picked by the OS. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

export class McpOAuthProvider implements OAuthClientProvider {
  /** Set while a browser sign-in is running; otherwise redirects are only recorded. */
  onRedirect?: (url: URL) => void
  /** True once the SDK has asked for a browser sign-in (no usable tokens). */
  redirectRequested = false
  private verifier = ''
  private expectedState = ''

  private constructor(
    private store: McpAuthStore,
    private name: string,
    private url: string,
    private options: McpOAuthConfig,
    private port: number
  ) {}

  /** Creates a provider, assigning (and remembering) a callback port the first time. */
  static async create(store: McpAuthStore, name: string, config: McpServerConfig): Promise<McpOAuthProvider> {
    const options = oauthConfig(config) ?? {}
    const url = config.url!
    let port = options.callbackPort ?? store.get(name, url).port
    if (!port) {
      port = await freePort()
      store.update(name, url, { port })
    }
    return new McpOAuthProvider(store, name, url, options, port)
  }

  get callbackPort(): number {
    return this.port
  }

  /** Moves to a new port when the old one is taken. The redirect URI changes, so the client re-registers. */
  async changePort(): Promise<void> {
    this.port = await freePort()
    this.store.update(this.name, this.url, { port: this.port, client: undefined })
  }

  get hasFixedPort(): boolean {
    return this.options.callbackPort !== undefined
  }

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'OctoCoder',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.options.clientSecret ? 'client_secret_post' : 'none',
      ...(this.options.scope ? { scope: this.options.scope } : {})
    }
  }

  state(): string {
    this.expectedState = randomBytes(16).toString('hex')
    return this.expectedState
  }

  checkState(state: string | null): boolean {
    return !!this.expectedState && state === this.expectedState
  }

  get signedIn(): boolean {
    return !!this.record().tokens
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    if (this.options.clientId) {
      return {
        client_id: this.options.clientId,
        ...(this.options.clientSecret ? { client_secret: this.options.clientSecret } : {})
      } as StoredOAuthClientInformation
    }
    return this.record().client
  }

  saveClientInformation(client: StoredOAuthClientInformation): void {
    if (!this.options.clientId) this.store.update(this.name, this.url, { client })
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.record().tokens
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.store.update(this.name, this.url, { tokens })
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.redirectRequested = true
    this.onRedirect?.(authorizationUrl)
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('No sign-in in progress')
    return this.verifier
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    this.store.update(this.name, this.url, { discovery })
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.record().discovery
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'verifier') {
      this.verifier = ''
      return
    }
    const patch: Partial<AuthRecord> = {}
    if (scope === 'all' || scope === 'client') patch.client = undefined
    if (scope === 'all' || scope === 'tokens') patch.tokens = undefined
    if (scope === 'all' || scope === 'discovery') patch.discovery = undefined
    this.store.update(this.name, this.url, patch)
  }

  private record(): AuthRecord {
    return this.store.get(this.name, this.url)
  }
}

const CALLBACK_PAGE = (title: string, detail: string) => `<!doctype html><meta charset="utf-8"><title>OctoCoder</title>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#18181b">
<div style="text-align:center"><h2>${title}</h2><p style="color:#71717a">${detail}</p></div></body>`

/** Listens on the provider's loopback port for the authorization redirect. */
async function listenForCallback(provider: McpOAuthProvider): Promise<{ server: http.Server; params: Promise<URLSearchParams> }> {
  let resolve!: (p: URLSearchParams) => void
  const params = new Promise<URLSearchParams>((r) => (resolve = r))
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const failed = url.searchParams.has('error') || !url.searchParams.get('code')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      failed
        ? CALLBACK_PAGE('Sign-in did not complete', 'Return to OctoCoder for details.')
        : CALLBACK_PAGE('Signed in', 'You can close this tab and return to OctoCoder.')
    )
    resolve(url.searchParams)
  })

  const listen = () =>
    new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(provider.callbackPort, '127.0.0.1', () => {
        server.off('error', fail)
        ok()
      })
    })
  try {
    await listen()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || provider.hasFixedPort) {
      throw new Error(`Cannot listen for the sign-in callback on port ${provider.callbackPort}: ${(err as Error).message}`)
    }
    await provider.changePort()
    await listen()
  }
  return { server, params }
}

/** Asks the server for its 401 challenge, which names the resource metadata and the scopes it wants. */
async function probeChallenge(url: string, headers: Record<string, string>) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
      signal: AbortSignal.timeout(15_000)
    })
    await res.body?.cancel().catch(() => {})
    return res.status === 401 ? extractWWWAuthenticateParams(res) : {}
  } catch {
    return {}
  }
}

/**
 * Runs the interactive authorization-code flow: opens the browser, waits for the redirect,
 * and exchanges the code for tokens (stored through the provider).
 */
export async function runBrowserSignIn(
  provider: McpOAuthProvider,
  config: McpServerConfig,
  openUrl: (url: string) => void | Promise<void>,
  signal: AbortSignal
): Promise<void> {
  const serverUrl = config.url!
  const { server, params } = await listenForCallback(provider)
  try {
    const { resourceMetadataUrl, scope } = await probeChallenge(serverUrl, config.headers ?? {})
    const options = { serverUrl, resourceMetadataUrl, scope: oauthConfig(config)?.scope ?? scope }

    provider.onRedirect = (url) => void openUrl(url.toString())
    // Always start a fresh authorization: the user asked to sign in, so skip any refresh attempt.
    const result = await auth(provider, { ...options, forceReauthorization: true })
    if (result === 'AUTHORIZED') return

    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error('Sign-in was cancelled'))
      if (signal.aborted) fail()
      signal.addEventListener('abort', fail, { once: true })
      setTimeout(() => reject(new Error('Sign-in timed out. Try again.')), SIGN_IN_TIMEOUT).unref()
    })
    const callback = await Promise.race([params, aborted])

    const error = callback.get('error')
    if (error) throw new Error(`The server refused the sign-in (${error}).`)
    if (!provider.checkState(callback.get('state')))
      throw new Error('The sign-in response did not match this request. Try again.')
    const code = callback.get('code')!
    const iss = callback.get('iss') ?? undefined
    if ((await auth(provider, { ...options, authorizationCode: code, iss })) !== 'AUTHORIZED')
      throw new Error('The server did not issue a token')
  } finally {
    provider.onRedirect = undefined
    server.close()
    server.closeAllConnections()
  }
}
