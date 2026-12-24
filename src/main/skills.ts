// Agent skills: reusable instructions for a kind of work, kept as folders in the skills folder (Settings).
//
//   skills/
//     pdf-reports/
//       SKILL.md          ← front matter (name, description) and the instructions
//       template.html     ← anything else the skill needs; the agent reads it with its file tools
//
// Only the name and description of each skill go into the system prompt; the agent calls use_skill to load the rest
// when a request matches, so many skills cost little. This is the same SKILL.md format Claude Code uses, so a folder
// can be copied in either direction.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface Skill {
  name: string
  description: string
  /** The skill's folder. */
  dir: string
}

export interface LoadedSkill extends Skill {
  /** SKILL.md without its front matter. */
  body: string
  /** Other files in the folder (relative paths). */
  files: string[]
}

const MAX_BODY = 40_000
const MAX_FILES = 40
const README = `# Skills

Each skill is a folder with a SKILL.md file:

    my-skill/
      SKILL.md
      reference.md      (optional: anything the skill needs)

SKILL.md starts with a name and a description, then the instructions:

    ---
    name: my-skill
    description: What it does and when to use it (this is what the agent sees)
    ---

    # Steps
    1. ...

Agents see every skill's name and description, and load the instructions with use_skill when a request matches.
Folders that start with "." or "_" are ignored.
`

/** The front matter of a markdown file: simple "key: value" lines (quotes and ">" / "|" blocks understood). */
export function parseSkillFile(text: string): { front: Record<string, string>; body: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { front: {}, body: text.trim() }
  const front: Record<string, string> = {}
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let value = kv[2].trim()
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = []
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) parts.push(lines[++i].trim())
      value = parts.join(value.startsWith('>') ? ' ' : '\n').trim()
    } else if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1)
    front[kv[1].toLowerCase()] = value
  }
  return { front, body: text.slice(m[0].length).trim() }
}

export class SkillStore {
  constructor(
    private getDir: () => string,
    /** Skills that come with the app: copied into the folder once (see ensure). */
    private defaultsDir?: string
  ) {}

  private dir(): string {
    const d = this.getDir()
    return d.startsWith('~') ? path.join(os.homedir(), d.slice(1)) : d
  }

  /**
   * Creates the folder (with a short README on how to write a skill) if it does not exist, and copies in the
   * skills that come with the app. Each is copied once: one you delete or change stays that way.
   */
  ensure(): void {
    const dir = this.dir()
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'README.md'), README)
      }
      if (!this.defaultsDir) return
      const marker = path.join(dir, '.installed-defaults.json')
      let installed: string[] = []
      try {
        installed = JSON.parse(fs.readFileSync(marker, 'utf8'))
      } catch {
        // first time
      }
      const added: string[] = []
      for (const e of fs.readdirSync(this.defaultsDir, { withFileTypes: true })) {
        if (!e.isDirectory() || installed.includes(e.name)) continue
        const target = path.join(dir, e.name)
        if (!fs.existsSync(target)) fs.cpSync(path.join(this.defaultsDir, e.name), target, { recursive: true })
        added.push(e.name)
      }
      if (added.length) fs.writeFileSync(marker, JSON.stringify([...installed, ...added]))
    } catch {
      // unwritable: there are simply no skills
    }
  }

  /** Every skill, read from disk (cheap, and picks up changes without a restart). */
  list(): Skill[] {
    const root = this.dir()
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      return []
    }
    const skills: Skill[] = []
    const seen = new Set<string>()
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue
      const dir = path.join(root, e.name)
      let text: string
      try {
        text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')
      } catch {
        continue
      }
      const { front, body } = parseSkillFile(text)
      const name = (front.name || e.name).trim()
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      const description = (front.description || body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || '')
        .replace(/\s+/g, ' ')
        .trim()
      skills.push({ name, description, dir })
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name))
  }

  /** One skill with its instructions and the files next to them; undefined if there is none by that name. */
  load(name: string): LoadedSkill | undefined {
    const wanted = name.trim().toLowerCase()
    const skill = this.list().find((s) => s.name.toLowerCase() === wanted)
    if (!skill) return undefined
    let body = parseSkillFile(fs.readFileSync(path.join(skill.dir, 'SKILL.md'), 'utf8')).body
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY) + '\n[… the skill is longer; read SKILL.md for the rest]'
    return { ...skill, body, files: this.files(skill.dir) }
  }

  private files(dir: string): string[] {
    const out: string[] = []
    const walk = (current: string, depth: number) => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= MAX_FILES) return
        if (e.name.startsWith('.')) continue
        const full = path.join(current, e.name)
        if (e.isDirectory()) {
          if (depth < 3) walk(full, depth + 1)
        } else if (path.relative(dir, full) !== 'SKILL.md') out.push(path.relative(dir, full))
      }
    }
    walk(dir, 0)
    return out
  }
}

/** The system-prompt section: each skill's name and description, and how to use them. Empty when there are none. */
export function formatSkills(skills: Skill[]): string {
  if (!skills.length) return ''
  const lines: string[] = []
  let used = 0
  for (const s of skills) {
    const line = `- ${s.name}: ${s.description.slice(0, 300) || '(no description)'}`
    if (used + line.length > 6000) {
      lines.push(`- … and ${skills.length - lines.length} more (use_skill lists them)`)
      break
    }
    used += line.length
    lines.push(line)
  }
  return (
    '\n\n# Skills\nSkills are saved instructions for particular kinds of work. When a request matches a skill\'s description, ' +
    'call use_skill with its name before you start, then follow what it says. Do not guess a skill\'s contents from its name.\n' +
    `<skills>\n${lines.join('\n')}\n</skills>`
  )
}
