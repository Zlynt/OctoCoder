// Checkpoints: the workspace as it was before a turn changed it, so a bad turn can be undone.
//
// Two mechanisms, chosen per workspace:
//  - Git snapshot (workspace inside a git repository): the whole working tree, including untracked
//    files, is written to a commit object using a temporary index. The user's real index, branches
//    and stash are never touched. The commit is kept alive by a ref under refs/octocoder/.
//    This also covers shell commands.
//  - File backups (anything else): the file tools (write_file, edit_file) copy each file the first
//    time they change it. Shell commands outside a git repository cannot be undone, and the
//    checkpoint is flagged `partial`.
//
// A checkpoint is created lazily, right before the first change in a turn, so read-only turns
// cost nothing. Git-ignored files are not in snapshots; the file tools back those up as well.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Chat, Checkpoint } from '@shared/types'
import { uid } from './store'

const IDENTITY = {
  GIT_AUTHOR_NAME: 'OctoCoder',
  GIT_AUTHOR_EMAIL: 'octocoder@localhost',
  GIT_COMMITTER_NAME: 'OctoCoder',
  GIT_COMMITTER_EMAIL: 'octocoder@localhost'
}

function git(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd: opts.cwd, env: { ...process.env, ...opts.env }, maxBuffer: 256 * 1024 * 1024, timeout: opts.timeout ?? 120000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args[0]} failed: ${String(stderr || err.message).trim()}`))
        else resolve(String(stdout))
      }
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

async function gitRoot(dir: string): Promise<string | null> {
  try {
    return path.resolve((await git(['rev-parse', '--show-toplevel'], { cwd: dir })).trim())
  } catch {
    return null
  }
}

/** The path with symlinks resolved, also for a file that does not exist yet (its folder is resolved instead). */
async function realish(p: string): Promise<string> {
  try {
    return await fsp.realpath(p)
  } catch {
    try {
      return path.join(await fsp.realpath(path.dirname(p)), path.basename(p))
    } catch {
      return path.resolve(p)
    }
  }
}

const isInside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

interface FileEntry {
  file: string
  /** Name of the copy in the checkpoint folder, or null if the file did not exist. */
  backup: string | null
}

export interface RestoreSummary {
  restored: number
  removed: number
  /** Git refs holding the state just before the restore, in case it was a mistake. */
  safetyRefs: string[]
  /** Checkpoints that could not cover everything (shell commands outside a git repository). */
  partial: boolean
}

export class CheckpointManager {
  private manifests = new Map<string, FileEntry[]>()
  private pending = new Map<string, Promise<{ checkpoint: Checkpoint; created: boolean }>>()

  /** @param dir folder for file backups; one subfolder per chat and checkpoint */
  constructor(private dir: string) {}

  private cpDir(chatId: string, cpId: string): string {
    return path.join(this.dir, chatId, cpId)
  }

  private ref(chatId: string, cpId: string): string {
    return `refs/octocoder/${chatId}/${cpId}`
  }

  /**
   * The checkpoint for this turn and workspace, created if it does not exist yet. Call it right
   * before something changes the workspace.
   * @param opaque the change is a shell command or other tool whose effects cannot be tracked file by file
   */
  ensure(
    owner: Chat,
    messageId: string,
    workspace: string,
    opaque: boolean
  ): Promise<{ checkpoint: Checkpoint; created: boolean }> {
    const key = `${owner.id}:${messageId}:${workspace}`
    const running = this.pending.get(key)
    if (running) return running.then((r) => ({ checkpoint: r.checkpoint, created: false }))
    const task = this.ensureNow(owner, messageId, workspace, opaque).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }

  private async ensureNow(owner: Chat, messageId: string, workspace: string, opaque: boolean) {
    const existing = owner.checkpoints?.find((c) => c.messageId === messageId && c.workspace === workspace)
    if (existing) {
      if (opaque && existing.kind === 'files' && !existing.partial) existing.partial = true
      return { checkpoint: existing, created: false }
    }
    const checkpoint: Checkpoint = {
      id: uid(),
      messageId,
      createdAt: Date.now(),
      workspace,
      kind: 'files',
      files: 0
    }
    const root = await gitRoot(workspace)
    // A repository at the home folder or the drive root (dotfiles) is far too big to snapshot every turn.
    if (root && root !== os.homedir() && root !== path.parse(root).root) {
      try {
        const commit = await this.snapshot(root)
        await git(['update-ref', this.ref(owner.id, checkpoint.id), commit], { cwd: root })
        checkpoint.kind = 'git'
      } catch (err) {
        console.error('Git checkpoint failed, falling back to file backups:', (err as Error).message)
      }
    }
    if (checkpoint.kind === 'files' && opaque) checkpoint.partial = true
    owner.checkpoints = [...(owner.checkpoints ?? []), checkpoint]
    return { checkpoint, created: true }
  }

  /** Writes the working tree (tracked and untracked, not ignored) to a commit and returns its hash. */
  private async snapshot(root: string): Promise<string> {
    const index = path.join(os.tmpdir(), `octocoder-index-${uid()}`)
    try {
      // Start from the real index so unchanged files are not hashed again.
      try {
        const real = (await git(['rev-parse', '--git-path', 'index'], { cwd: root })).trim()
        await fsp.copyFile(path.resolve(root, real), index)
      } catch {
        // no index yet: start empty
      }
      const env = { GIT_INDEX_FILE: index, ...IDENTITY }
      await git(['add', '-A', '--', '.'], { cwd: root, env, timeout: 60000 })
      const tree = (await git(['write-tree'], { cwd: root, env })).trim()
      return (
        await git(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'OctoCoder checkpoint'], { cwd: root, env })
      ).trim()
    } finally {
      await fsp.rm(index, { force: true })
    }
  }

  /** Saves a file's current content before a tool changes it. No-op when a git snapshot already has it. */
  async backupFile(checkpoint: Checkpoint, chatId: string, file: string): Promise<void> {
    if (checkpoint.kind === 'git') {
      const root = await gitRoot(checkpoint.workspace)
      const real = await realish(file)
      if (root && isInside(root, real)) {
        // Inside the snapshot, unless git ignores it.
        const ignored = await git(['check-ignore', '-q', '--', real], { cwd: root }).then(
          () => true,
          () => false
        )
        if (!ignored) return
      }
    }
    const dir = this.cpDir(chatId, checkpoint.id)
    const entries = await this.loadManifest(chatId, checkpoint.id)
    if (entries.some((e) => e.file === file)) return
    let backup: string | null = null
    try {
      if ((await fsp.stat(file)).isFile()) {
        backup = `${entries.length}.bak`
        await fsp.mkdir(dir, { recursive: true })
        await fsp.copyFile(file, path.join(dir, backup))
      }
    } catch {
      // the file does not exist yet: undoing means deleting it
    }
    entries.push({ file, backup })
    checkpoint.files = entries.length
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(entries))
  }

  private async loadManifest(chatId: string, cpId: string): Promise<FileEntry[]> {
    const key = `${chatId}/${cpId}`
    let entries = this.manifests.get(key)
    if (!entries) {
      try {
        entries = JSON.parse(await fsp.readFile(path.join(this.cpDir(chatId, cpId), 'manifest.json'), 'utf8')) as FileEntry[]
      } catch {
        entries = []
      }
      this.manifests.set(key, entries)
    }
    return entries
  }

  /** Puts the workspace back to how it was before the first of these checkpoints (given oldest first). */
  async restore(chatId: string, checkpoints: Checkpoint[]): Promise<RestoreSummary> {
    const summary: RestoreSummary = { restored: 0, removed: 0, safetyRefs: [], partial: checkpoints.some((c) => c.partial) }
    // Git snapshots hold the whole tree, so the oldest one per repository is enough.
    const seen = new Set<string>()
    for (const cp of checkpoints) {
      if (cp.kind !== 'git' || seen.has(cp.workspace)) continue
      seen.add(cp.workspace)
      const r = await this.restoreGit(chatId, cp)
      summary.restored += r.restored
      summary.removed += r.removed
      if (r.safetyRef) summary.safetyRefs.push(r.safetyRef)
    }
    // File backups: newest first, so each file ends up as the oldest copy.
    for (const cp of [...checkpoints].reverse()) {
      const r = await this.restoreFiles(chatId, cp)
      summary.restored += r.restored
      summary.removed += r.removed
    }
    return summary
  }

  private async restoreGit(chatId: string, cp: Checkpoint) {
    const root = await gitRoot(cp.workspace)
    if (!root) throw new Error(`${cp.workspace} is no longer a git repository, so its checkpoint cannot be restored`)
    const snapshot = (await git(['rev-parse', '--verify', this.ref(chatId, cp.id)], { cwd: root }).catch(() => '')).trim()
    if (!snapshot) throw new Error('The git snapshot for this checkpoint no longer exists')

    // What the tree looks like right now, kept as a way back.
    const now = await this.snapshot(root)
    const safetyRef = `refs/octocoder/${chatId}/undo-${Date.now()}`
    await git(['update-ref', safetyRef, now], { cwd: root })

    const diff = (await git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', snapshot, now], { cwd: root })).split('\0')
    const toRemove: string[] = []
    const toRestore: string[] = []
    for (let i = 0; i + 1 < diff.length; i += 2) {
      const [status, file] = [diff[i], diff[i + 1]]
      if (!status || !file) continue
      if (status === 'A') toRemove.push(file)
      else toRestore.push(file)
    }

    for (const file of toRemove) {
      const abs = path.join(root, file)
      await fsp.rm(abs, { force: true })
      await removeEmptyParents(path.dirname(abs), root)
    }
    if (toRestore.length) {
      const index = path.join(os.tmpdir(), `octocoder-index-${uid()}`)
      try {
        await git(['read-tree', snapshot], { cwd: root, env: { GIT_INDEX_FILE: index } })
        await git(['checkout-index', '-f', '-z', '--stdin'], {
          cwd: root,
          env: { GIT_INDEX_FILE: index },
          input: toRestore.join('\0') + '\0'
        })
      } finally {
        await fsp.rm(index, { force: true })
      }
    }
    return { restored: toRestore.length, removed: toRemove.length, safetyRef: `${safetyRef} (in ${root})` }
  }

  private async restoreFiles(chatId: string, cp: Checkpoint) {
    const entries = await this.loadManifest(chatId, cp.id)
    const dir = this.cpDir(chatId, cp.id)
    let restored = 0
    let removed = 0
    for (const e of [...entries].reverse()) {
      try {
        if (e.backup === null) {
          if (fs.existsSync(e.file)) {
            await fsp.rm(e.file, { force: true })
            removed++
          }
        } else {
          await fsp.mkdir(path.dirname(e.file), { recursive: true })
          await fsp.copyFile(path.join(dir, e.backup), e.file)
          restored++
        }
      } catch (err) {
        console.error(`Could not restore ${e.file}:`, (err as Error).message)
      }
    }
    return { restored, removed }
  }

  /** Forgets checkpoints: deletes their backups and git refs. */
  async drop(chatId: string, checkpoints: Checkpoint[], includeSafetyRefs = false): Promise<void> {
    const roots = new Map<string, string | null>()
    for (const cp of checkpoints) {
      this.manifests.delete(`${chatId}/${cp.id}`)
      await fsp.rm(this.cpDir(chatId, cp.id), { recursive: true, force: true })
      if (cp.kind !== 'git') continue
      if (!roots.has(cp.workspace)) roots.set(cp.workspace, await gitRoot(cp.workspace))
      const root = roots.get(cp.workspace)
      if (root) await git(['update-ref', '-d', this.ref(chatId, cp.id)], { cwd: root }).catch(() => undefined)
    }
    if (includeSafetyRefs) {
      for (const root of new Set([...roots.values()].filter((r): r is string => !!r))) {
        const refs = await git(['for-each-ref', '--format=%(refname)', `refs/octocoder/${chatId}/`], { cwd: root }).catch(() => '')
        for (const ref of refs.split('\n').filter(Boolean)) await git(['update-ref', '-d', ref], { cwd: root }).catch(() => undefined)
      }
      await fsp.rm(path.join(this.dir, chatId), { recursive: true, force: true })
    }
  }
}

async function removeEmptyParents(dir: string, root: string): Promise<void> {
  let current = dir
  while (isInside(root, current)) {
    try {
      await fsp.rmdir(current) // fails unless empty
    } catch {
      return
    }
    current = path.dirname(current)
  }
}
