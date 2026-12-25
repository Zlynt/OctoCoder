// PDF files the user attaches to a message. They are kept as files in a "documents" folder inside the chat
// history folder, and the agent reads them by path with read_pdf. They are removed with the chat.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { MAX_IMAGE_BYTES, type Chat, type DocumentRef, type ImageUpload } from '@shared/types'

export class DocumentStore {
  constructor(private dir: () => string) {}

  /** Stores the PDFs sent by the renderer. Throws a message fit for the user if one is not a PDF. */
  saveUploads(uploads: ImageUpload[]): DocumentRef[] {
    const refs: DocumentRef[] = []
    try {
      for (const u of uploads) {
        if (!u || typeof u.data !== 'string') throw new Error('Invalid PDF')
        const bytes = Buffer.from(u.data, 'base64')
        const name = path.basename(u.name || 'document.pdf').slice(0, 120)
        if (!bytes.length) throw new Error(`${name} is empty`)
        if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${name} is too large (the limit is ${MAX_IMAGE_BYTES / 1048576} MB)`)
        if (bytes.subarray(0, 1024).toString('latin1').indexOf('%PDF-') === -1) throw new Error(`${name} is not a PDF file`)
        fs.mkdirSync(this.dir(), { recursive: true })
        const file = path.join(this.dir(), `${randomUUID()}.pdf`)
        fs.writeFileSync(file, bytes)
        refs.push({ name, path: file })
      }
    } catch (err) {
      this.remove(refs)
      throw err
    }
    return refs
  }

  remove(refs: DocumentRef[]): void {
    for (const r of refs) fs.rmSync(r.path, { force: true })
  }

  removeFromChat(chat: Chat): void {
    for (const m of chat.messages) if (m.role === 'user' && m.documents) this.remove(m.documents)
  }
}

/** What the model is told about attached PDFs. */
export function documentsNote(documents: DocumentRef[] | undefined): string {
  if (!documents?.length) return ''
  return (
    'The user attached these PDF files. Read them with the read_pdf tool (use its "pages" argument for long ones):\n' +
    documents.map((d) => `- ${d.name}: ${d.path}`).join('\n')
  )
}
