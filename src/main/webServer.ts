// OctoCoder in a web browser: serves the app's own UI and carries window.octo over HTTP (calls are
// POSTs, events a server-sent stream). Whoever is signed in can do what the app can, including run
// commands, so it is off unless the user turns it on, listens on this computer only unless they allow
// the network, and every call needs the token.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WebAccess, WebAccessState } from '@shared/types'

const DEFAULTS: WebAccess = { enabled: false, lan: false, port: 4778 }
const COOKIE = 'octo_token'
const MAX_BODY = 200 * 1024 * 1024
const HEARTBEAT_MS = 25_000
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}

const same = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

export interface WebServerDeps {
  /** Where the choice and the token are kept. */
  file: string
  /** The built UI. */
  root: string
  /** Runs one call of window.octo. Throws for channels a browser may not use. */
  invoke(channel: string, args: unknown[]): Promise<unknown>
}

export class WebServer {
  private config: WebAccess & { token: string }
  private server?: http.Server
  private clients = new Set<http.ServerResponse>()
  private heartbeat?: NodeJS.Timeout
  private error?: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private deps: WebServerDeps) {
    let saved: Partial<WebAccess & { token: string }> = {}
    try {
      saved = JSON.parse(fs.readFileSync(deps.file, 'utf8'))
    } catch {
      // never turned on
    }
    this.config = { ...DEFAULTS, ...saved, token: saved.token || randomBytes(32).toString('hex') }
  }

  state(): WebAccessState {
    const { enabled, lan, port, token } = this.config
    const hosts = !this.server ? [] : ['127.0.0.1', ...(lan ? lanAddresses() : [])]
    return { enabled, lan, port, urls: hosts.map((h) => `http://${h}:${port}/#token=${token}`), error: this.error }
  }

  set(patch: Partial<WebAccess>): Promise<WebAccessState> {
    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled
    if (typeof patch.lan === 'boolean') this.config.lan = patch.lan
    const port = Math.round(Number(patch.port))
    if (port >= 1024 && port <= 65535) this.config.port = port
    this.save()
    return this.restart()
  }

  resetToken(): Promise<WebAccessState> {
    this.config.token = randomBytes(32).toString('hex')
    this.save()
    return this.restart() // drops the open streams of the old token
  }

  /** Starts, or stops, to match the choice. */
  restart(): Promise<WebAccessState> {
    const next = this.queue.then(async () => {
      await this.close()
      this.error = undefined
      if (this.config.enabled) await this.listen()
      return this.state()
    })
    this.queue = next.catch(() => {})
    return next
  }

  /** Sends an event of the app to every open page. */
  broadcast(channel: string, payload: unknown): void {
    if (!this.clients.size) return
    const data = `data: ${JSON.stringify({ channel, payload })}\n\n`
    for (const res of this.clients) res.write(data)
  }

  close(): Promise<void> {
    clearInterval(this.heartbeat)
    for (const res of this.clients) res.end()
    this.clients.clear()
    const server = this.server
    this.server = undefined
    if (!server) return Promise.resolve()
    server.closeAllConnections()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  private save(): void {
    fs.writeFileSync(this.deps.file, JSON.stringify(this.config, null, 2), { mode: 0o600 })
  }

  private listen(): Promise<void> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        console.error('Web access:', (err as Error).message)
        if (!res.headersSent) res.writeHead(400)
        res.end()
      })
    })
    return new Promise((resolve) => {
      server.once('error', (err) => {
        this.error = `Could not listen on port ${this.config.port}: ${err.message}`
        resolve()
      })
      server.listen(this.config.port, this.config.lan ? '0.0.0.0' : '127.0.0.1', () => {
        this.server = server
        this.save() // keep the token across restarts
        this.heartbeat = setInterval(() => this.clients.forEach((res) => res.write(': ping\n\n')), HEARTBEAT_MS)
        resolve()
      })
    })
  }

  private signedIn(req: http.IncomingMessage): boolean {
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`).exec(req.headers.cookie ?? '')?.[1]
    return !!cookie && same(cookie, this.config.token)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname.startsWith('/api/')) {
      // Another site must not be able to make the browser call here: same origin only.
      const origin = req.headers.origin
      if (origin && new URL(origin).host !== req.headers.host) return json(403, { error: 'Wrong origin' })
      if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) return json(415, { error: 'JSON only' })

      if (url.pathname === '/api/login' && req.method === 'POST') {
        const { token } = JSON.parse(await readBody(req, 1000))
        if (typeof token !== 'string' || !same(token, this.config.token)) return json(401, { error: 'Wrong token' })
        res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`)
        return json(200, {})
      }
      if (!this.signedIn(req)) return json(401, { error: 'Not signed in' })

      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
        res.write(': connected\n\n')
        this.clients.add(res)
        res.on('close', () => this.clients.delete(res))
        return
      }
      if (url.pathname === '/api/invoke' && req.method === 'POST') {
        const { channel, args, unset } = JSON.parse(await readBody(req, MAX_BODY))
        if (typeof channel !== 'string' || !Array.isArray(args)) return json(400, { error: 'Bad call' })
        // JSON turns undefined into null: put it back, the two can mean different things.
        for (const i of Array.isArray(unset) ? unset : []) args[i] = undefined
        try {
          return json(200, { result: await this.deps.invoke(channel, args) })
        } catch (err) {
          return json(200, { error: (err as Error).message || String(err) })
        }
      }
      return json(404, { error: 'Not found' })
    }

    // The UI itself holds nothing private, so it needs no token.
    if (req.method !== 'GET') return json(405, { error: 'Not allowed' })
    const file = path.join(this.deps.root, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname))
    if (!file.startsWith(this.deps.root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404)
      return void res.end(url.pathname === '/' ? 'The UI is not built yet: run "npm run build".' : 'Not found')
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' })
    fs.createReadStream(file).pipe(res)
  }
}

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > max) return req.destroy(new Error('The request is too large'))
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((i) => i.family === 'IPv4' && !i.internal)
    .map((i) => i.address)
}
