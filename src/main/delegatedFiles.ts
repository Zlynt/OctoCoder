// Images and PDFs an agent hands to the agent it delegates to.

import fs from 'node:fs'
import path from 'node:path'
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, PDF_MIME, type Chat, type DocumentRef, type ImageRef, type ImageUpload } from '@shared/types'
import type { DocumentStore } from './documents'
import { sniffImageType, type ImageStore } from './images'
import { resolvePath } from './tools'

/** The "files" argument of a delegation: paths, without blanks or repeats. */
export function fileArgs(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error('"files" must be a list of file paths')
  const files = [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))]
  if (files.length > MAX_IMAGES_PER_MESSAGE) throw new Error(`At most ${MAX_IMAGES_PER_MESSAGE} files can be handed over at once`)
  return files
}

/** The name the user gave each attachment of a chat, by stored path (stored files are named by id). */
function attachmentNames(chat: Chat, images: ImageStore): Map<string, string> {
  const names = new Map<string, string>()
  for (const m of chat.messages) {
    if (m.role === 'user') for (const d of m.documents ?? []) names.set(d.path, d.name)
    if (m.role !== 'user' && m.role !== 'tool') continue
    for (const ref of m.images ?? []) {
      const file = ref.name && images.pathOf(ref.id)
      if (file) names.set(file, ref.name!)
    }
  }
  return names
}

/**
 * Copies the files into the stores, for the sub-agent's first message. The copies belong to its chat, so
 * deleting or rewinding one chat leaves the other's files alone. Nothing is kept if any file is refused.
 */
export function copyFiles(
  files: string[],
  from: { chat: Chat; workspaceDir: string },
  stores: { images: ImageStore; documents: DocumentStore }
): { images: ImageRef[]; documents: DocumentRef[] } {
  const names = attachmentNames(from.chat, stores.images)
  const pictures: Array<{ bytes: Buffer; name: string }> = []
  const pdfs: ImageUpload[] = []
  for (const given of files) {
    const file = resolvePath(given, from.workspaceDir)
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) throw new Error(`There is no file at ${given}`)
    if (stat.size > MAX_IMAGE_BYTES) throw new Error(`${given} is too large (the limit is ${MAX_IMAGE_BYTES / 1048576} MB)`)
    const bytes = fs.readFileSync(file)
    const name = names.get(file) ?? path.basename(file)
    if (sniffImageType(bytes)) pictures.push({ bytes, name })
    else if (bytes.subarray(0, 1024).includes('%PDF-')) pdfs.push({ name, mimeType: PDF_MIME, data: bytes.toString('base64') })
    else throw new Error(`${given} is not an image (PNG, JPEG, GIF, WebP) or a PDF. Put the text of other files in "context", or name them there.`)
  }
  const images: ImageRef[] = []
  try {
    for (const p of pictures) images.push(stores.images.save(p.bytes, p.name))
    return { images, documents: stores.documents.saveUploads(pdfs) }
  } catch (err) {
    stores.images.remove(images)
    throw err
  }
}
