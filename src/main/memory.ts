// Agent memory: notes an agent keeps between conversations. One Markdown file per agent
// (<memory folder>/<agent id>.md), one note per line starting with "- ". The whole file is
// added to the agent's system prompt each turn; the agent edits it with the remember/forget tools.

import fs from 'node:fs'
import path from 'node:path'
import { expandHome } from './tools'

/** Keeps the notes small enough to always fit in the prompt. */
export const MAX_MEMORY_CHARS = 8000
const MAX_NOTE_CHARS = 500

export class MemoryStore {
  constructor(private dir: () => string) {}

  private file(agentId: string): string {
    return path.join(path.resolve(expandHome(this.dir())), `${agentId.replace(/[^a-zA-Z0-9_-]/g, '_')}.md`)
  }

  read(agentId: string): string {
    try {
      return fs.readFileSync(this.file(agentId), 'utf8').trim()
    } catch {
      return ''
    }
  }

  write(agentId: string, text: string): void {
    const file = this.file(agentId)
    const clean = text.replace(/\r\n/g, '\n').trim()
    if (clean.length > MAX_MEMORY_CHARS * 2) throw new Error(`Memory is too long (limit ${MAX_MEMORY_CHARS * 2} characters)`)
    if (!clean) return void fs.rmSync(file, { force: true })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, clean + '\n')
  }

  rename(from: string, to: string): void {
    try {
      if (fs.existsSync(this.file(from)) && !fs.existsSync(this.file(to))) fs.renameSync(this.file(from), this.file(to))
    } catch {
      // not critical
    }
  }

  notes(agentId: string): string[] {
    return this.read(agentId)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  }

  /** Adds a note unless it is already there. Returns a message for the model. */
  add(agentId: string, note: string): string {
    const text = note.replace(/\s+/g, ' ').trim().replace(/^[-*]\s+/, '')
    if (!text) throw new Error('"note" is empty')
    if (text.length > MAX_NOTE_CHARS) throw new Error(`The note is too long (${text.length} characters, limit ${MAX_NOTE_CHARS}). Shorten it.`)
    const notes = this.notes(agentId)
    if (notes.some((n) => n.replace(/^[-*]\s+/, '').toLowerCase() === text.toLowerCase())) return 'Already remembered.'
    if (notes.join('\n').length + text.length > MAX_MEMORY_CHARS)
      throw new Error('Memory is full. Use forget to remove notes that are outdated or less important, then try again.')
    this.write(agentId, [...notes, `- ${text}`].join('\n'))
    return `Remembered. (${notes.length + 1} notes)`
  }

  /** Removes every note containing the text (case-insensitive). */
  forget(agentId: string, match: string): string {
    const needle = match.trim().toLowerCase()
    if (!needle) throw new Error('"match" is empty')
    const notes = this.notes(agentId)
    const kept = notes.filter((n) => !n.toLowerCase().includes(needle))
    if (kept.length === notes.length) return `No note contains "${match}".`
    this.write(agentId, kept.join('\n'))
    return `Forgot ${notes.length - kept.length} note${notes.length - kept.length > 1 ? 's' : ''}.`
  }
}

/** The system prompt section with an agent's notes. */
export function formatMemory(notes: string, canEdit: boolean): string {
  const how = canEdit
    ? "\nUse the remember tool to save lasting facts worth knowing in future conversations (the user's preferences, project conventions, decisions, where things are). Use forget to remove notes that are wrong or outdated. This is your only long-term memory: save notes with these tools, not in a file or any other memory of your own. Do not save secrets, or details that only matter for the current task."
    : ''
  if (!notes.trim() && !canEdit) return ''
  return `\n\n# Your memory\nNotes you saved in earlier conversations; they are shared by every chat with you.${how}\n${
    notes.trim() ? `<memory>\n${notes.trim()}\n</memory>` : '(No notes yet.)'
  }`
}
