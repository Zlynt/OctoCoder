// Loads tools from TypeScript files in the tools folder chosen in Settings.
//
// Every top-level .ts/.js file (except *.d.ts and files starting with "_" or ".") is a tool
// module whose default export is a tool definition or an array of them. Each file is bundled
// with esbuild, so it can import helper files and npm packages from the folder. The folder is
// watched and tools reload automatically when files change.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { BuildFailure } from 'esbuild'
import type { FileError, ToolsState } from '@shared/types'
import { describeTools, expandHome, type Tool } from './tools'

// Loaded on first use, not at startup: esbuild reads ESBUILD_BINARY_PATH (which the main process
// sets for packaged apps, where the binary is unpacked next to app.asar) when it is first loaded.
let esbuild: typeof import('esbuild') | undefined
const loadEsbuild = () => (esbuild ??= require('esbuild') as typeof import('esbuild'))

const TOOL_FILE = /\.(ts|mts|cts|js|mjs|cjs)$/
const SEEDED_FILE = '.octocoder-defaults.json' // default files already offered to this folder
const HASHES_FILE = '.octocoder-hashes.json' // SHA-256 of each default file as last copied here
// Hashes of default files from earlier releases that were changed since. A copy in the user's
// folder matching one of these was never edited, so it is safe to replace with the new version.
const SHIPPED_BEFORE: Record<string, string[]> = {
  'read_file.ts': [
    'c17aa2a8624726f39e367392d8ce6c8913862d54e7e6bca6da4c51d5700f0887',
    '7bc4286b2de55da345b5f19219d7a645cde8580c44355be091484daf85ab1f7e'
  ],
  'write_file.ts': ['dc4f64a5c6dadeac1a525be76545d49de9e08491ad11b5ae50c506bf82c7d5c7'],
  'octocoder.d.ts': [
    '925578aa3f1753abf09c4a83f8cab62a73ec995d4467704f717dea5fe9c208dd',
    '5ba7d025cd3389de296d7d37c7728e3824946ebae81bf8b202e7a7a392192369'
  ],
  'README.md': [
    '87e743ece1a6336f764d1b46b76dc411b06466374ffca50ef724b8ae45c50b08',
    'be58cc7d216a6dab9d2cb98a64c7c8a6b6d86a66fc72b692206fc0b4da6d7ebb'
  ]
}

const sha256 = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const NAME = /^[a-zA-Z0-9_-]{1,64}$/
/** First line of tool files written by the create_tool tool: such a tool cannot approve itself (see validate). */
export const AGENT_TOOL_MARKER = '// octocoder:agent-created'

function isToolFile(name: string): boolean {
  return TOOL_FILE.test(name) && !/\.d\.[mc]?ts$/.test(name) && !name.startsWith('_') && !name.startsWith('.')
}

function describeBuildError(err: unknown): string {
  const failure = err as Partial<BuildFailure>
  if (Array.isArray(failure.errors) && failure.errors.length) {
    return failure.errors
      .map((e) => (e.location ? `${path.basename(e.location.file)}:${e.location.line}:${e.location.column}: ${e.text}` : e.text))
      .join('\n')
  }
  return (err as Error).message ?? String(err)
}

export class ToolLoader {
  private dir = ''
  private loaded: Tool[] = []
  private errs: FileError[] = []
  private watcher?: fs.FSWatcher
  private debounce?: NodeJS.Timeout
  private queue: Promise<void> = Promise.resolve()

  /**
   * @param defaultsDir folder with the tool files shipped with the app, copied into a new tools folder
   * @param onChange called after every (re)load
   */
  constructor(
    private defaultsDir: string,
    private onChange: (state: ToolsState) => void
  ) {}

  tools(): Tool[] {
    return this.loaded
  }

  state(): ToolsState {
    return { dir: this.dir, tools: describeTools(this.loaded), errors: this.errs }
  }

  /** Switches to a folder, seeding it with the default tools if it is new or empty. */
  async setDir(dir: string): Promise<void> {
    const resolved = path.resolve(expandHome(dir))
    if (resolved === this.dir) return
    this.watcher?.close()
    this.dir = resolved
    const isNew = !fs.existsSync(resolved) || fs.readdirSync(resolved).length === 0
    fs.mkdirSync(resolved, { recursive: true })
    if (isNew) this.copyDefaults()
    else this.syncDefaults()
    this.watch()
    await this.reload()
  }

  /** Copies default tool files that are missing from the folder; existing files are left alone. */
  async restoreDefaults(): Promise<void> {
    this.copyDefaults()
    await this.reload()
  }

  reload(): Promise<void> {
    this.queue = this.queue.then(() => this.loadAll())
    return this.queue
  }

  close(): void {
    this.watcher?.close()
    clearTimeout(this.debounce)
  }

  /**
   * For an existing folder: restores shared helper files that tools depend on (names starting with
   * "_" and .d.ts files) and adds default tools shipped since the folder was last seeded. Tools the
   * user deleted on purpose are not brought back (see restoreDefaults for that).
   */
  private syncDefaults(): void {
    const manifest = path.join(this.dir, SEEDED_FILE)
    let seeded: string[] = []
    try {
      seeded = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      if (!Array.isArray(seeded)) seeded = []
    } catch {
      // no manifest yet (folder from an older version): treat the user's current files as seeded
      seeded = fs.readdirSync(this.dir)
    }
    const known = new Set(seeded)
    const hashes = this.readHashes()
    for (const name of this.defaultFiles()) {
      const target = path.join(this.dir, name)
      if (fs.existsSync(target)) {
        known.add(name)
        this.upgradeIfUnedited(name, target, hashes)
        continue
      }
      const helper = !isToolFile(name)
      if (helper || !known.has(name)) {
        this.copyOne(name)
        known.add(name)
        hashes[name] = sha256(path.join(this.defaultsDir, name))
      }
    }
    this.writeManifest([...known])
    this.writeHashes(hashes)
  }

  private readHashes(): Record<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, HASHES_FILE), 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  private writeHashes(hashes: Record<string, string>): void {
    try {
      fs.writeFileSync(path.join(this.dir, HASHES_FILE), JSON.stringify(hashes, null, 2))
    } catch {
      // read-only folder: not critical
    }
  }

  /** Replaces a default file with the shipped version when the user never edited their copy. */
  private upgradeIfUnedited(name: string, target: string, hashes: Record<string, string>): void {
    try {
      const shipped = sha256(path.join(this.defaultsDir, name))
      const current = sha256(target)
      if (current === shipped) {
        hashes[name] = shipped
        return
      }
      const untouched = current === hashes[name] || (SHIPPED_BEFORE[name] ?? []).includes(current)
      if (!untouched) return
      this.copyOne(name)
      hashes[name] = shipped
    } catch (err) {
      console.error(`Cannot update default tool ${name}:`, (err as Error).message)
    }
  }

  private defaultFiles(): string[] {
    try {
      return fs.readdirSync(this.defaultsDir).filter((n) => fs.statSync(path.join(this.defaultsDir, n)).isFile())
    } catch (err) {
      console.error('Cannot read default tools:', (err as Error).message)
      return []
    }
  }

  private copyOne(name: string): void {
    try {
      fs.copyFileSync(path.join(this.defaultsDir, name), path.join(this.dir, name))
    } catch (err) {
      console.error(`Cannot copy default tool ${name}:`, (err as Error).message)
    }
  }

  private writeManifest(names: string[]): void {
    try {
      fs.writeFileSync(path.join(this.dir, SEEDED_FILE), JSON.stringify(names.sort(), null, 2))
    } catch {
      // read-only folder: not critical
    }
  }

  private copyDefaults(): void {
    const names = this.defaultFiles()
    const hashes = this.readHashes()
    for (const name of names) {
      const target = path.join(this.dir, name)
      if (!fs.existsSync(target)) {
        this.copyOne(name)
        hashes[name] = sha256(path.join(this.defaultsDir, name))
      } else this.upgradeIfUnedited(name, target, hashes)
    }
    this.writeManifest(names)
    this.writeHashes(hashes)
  }

  private watch(): void {
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_event, filename) => {
        if (filename && /(^|[/\\])(node_modules|\.git)([/\\]|$)/.test(filename)) return
        clearTimeout(this.debounce)
        this.debounce = setTimeout(() => void this.reload(), 250)
      })
      this.watcher.on('error', () => this.watcher?.close())
    } catch (err) {
      console.error('Cannot watch tools folder:', (err as Error).message)
    }
  }

  private async loadAll(): Promise<void> {
    const tools: Tool[] = []
    const errors: FileError[] = []
    let files: string[] = []
    try {
      files = fs.readdirSync(this.dir).filter(isToolFile).sort()
    } catch (err) {
      errors.push({ file: this.dir, message: (err as Error).message })
    }

    for (const file of files) {
      try {
        for (const def of await this.loadFile(path.join(this.dir, file))) {
          const tool = this.validate(def, file)
          const clash = tools.find((t) => t.name === tool.name)
          if (clash) throw new Error(`A tool named "${tool.name}" is already defined in ${clash.file}`)
          tools.push(tool)
        }
      } catch (err) {
        errors.push({ file, message: (err as Error).message })
      }
    }

    this.loaded = tools
    this.errs = errors
    this.onChange(this.state())
  }

  private async loadFile(file: string): Promise<unknown[]> {
    let code: string
    try {
      const result = await loadEsbuild().build({
        entryPoints: [file],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node22',
        write: false,
        logLevel: 'silent',
        external: ['electron']
      })
      code = result.outputFiles[0].text
    } catch (err) {
      throw new Error(describeBuildError(err))
    }
    const module = { exports: {} as Record<string, unknown> }
    // The user's own tool code, run like a CommonJS module.
    const run = new Function('module', 'exports', 'require', '__filename', '__dirname', code)
    run(module, module.exports, createRequire(file), file, path.dirname(file))
    const exported = module.exports.default ?? module.exports
    return Array.isArray(exported) ? exported : [exported]
  }

  private validate(def: unknown, file: string): Tool {
    const d = def as Partial<Tool> & { defaults?: { enabled?: boolean; autoApprove?: boolean } }
    if (!d || typeof d !== 'object') throw new Error('The default export must be a tool definition object')
    if (typeof d.name !== 'string' || !NAME.test(d.name))
      throw new Error(`"name" must be 1-64 letters, digits, "_" or "-" (got ${JSON.stringify(d.name)})`)
    if (d.name.startsWith('mcp__')) throw new Error('Tool names starting with "mcp__" are reserved for MCP tools')
    if (typeof d.description !== 'string' || !d.description.trim()) throw new Error(`"${d.name}": "description" is required`)
    if (typeof d.run !== 'function') throw new Error(`"${d.name}": "run" must be a function`)
    const parameters =
      d.parameters && typeof d.parameters === 'object' ? d.parameters : { type: 'object', properties: {} }
    const run = d.run
    // A tool an agent wrote cannot ask to run without approval; only the user can allow that, in Settings → Tools.
    let agentMade = false
    try {
      agentMade = fs.readFileSync(path.join(this.dir, file), 'utf8').startsWith(AGENT_TOOL_MARKER)
    } catch {
      // unreadable: treated as the user's own
    }
    return {
      name: d.name,
      description: d.description,
      parameters,
      defaults: { enabled: d.defaults?.enabled ?? true, autoApprove: agentMade ? false : (d.defaults?.autoApprove ?? false) },
      file,
      readOnly: d.readOnly === true ? true : undefined,
      backsUp: d.backsUp === true ? true : undefined,
      preview: typeof d.preview === 'function' ? (args, ctx) => d.preview!(args, ctx) : undefined,
      run: (args, ctx) => run(args, ctx)
    }
  }
}
