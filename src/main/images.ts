// Images in chats: the ones the user attaches and the ones tools return.
//
// The bytes live as files in an "images" folder inside the chat history folder; messages only hold
// a small reference (ImageRef). Images are checked and, when large, shrunk before they are stored,
// so a screenshot never blows past the limits of the model API (about 5 MB, a few thousand pixels).

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { nativeImage } from 'electron'
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, type Chat, type ImageRef, type ImageUpload, type Message } from '@shared/types'

/** Longest side kept. Models downscale larger images anyway, so this only saves bytes. */
const MAX_SIDE = 2048
/** Stored size we aim for: the API takes 5 MB of base64, which is about 3.75 MB of bytes. */
const TARGET_BYTES = 3.5 * 1024 * 1024

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const MIME_BY_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The image type of some bytes, from their first bytes (a wrong label or extension is not trusted). */
export function sniffImageType(buf: Uint8Array): string | undefined {
  const b = buf
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
    return 'image/webp'
  return undefined
}

/** Image type for a file name, or undefined if it is not an image the app accepts. */
export function imageTypeForFile(file: string): string | undefined {
  return MIME_BY_EXT[path.extname(file).slice(1).toLowerCase()]
}

export interface StoredImage {
  mimeType: string
  data: Buffer
}

/**
 * Checks an image and makes it small enough to send. Throws a message fit for the user if the
 * bytes are not an image the app accepts.
 */
export function prepareImage(input: Buffer): StoredImage {
  if (input.length === 0) throw new Error('The image is empty')
  if (input.length > MAX_IMAGE_BYTES) throw new Error(`The image is too large (${Math.round(input.length / 1048576)} MB, the limit is ${MAX_IMAGE_BYTES / 1048576} MB)`)
  const mimeType = sniffImageType(input)
  if (!mimeType || !(IMAGE_MIME_TYPES as readonly string[]).includes(mimeType))
    throw new Error('Only PNG, JPEG, GIF and WebP images are supported')

  const image = nativeImage.createFromBuffer(input)
  if (image.isEmpty()) {
    // The platform cannot decode it (some WebP/GIF files): fine to send as it is if it already fits.
    if (input.length > TARGET_BYTES) throw new Error('This image could not be read and is too large to send as it is')
    return { mimeType, data: input }
  }
  const { width, height } = image.getSize()
  if (Math.max(width, height) <= MAX_SIDE && input.length <= TARGET_BYTES) return { mimeType, data: input }

  // Shrink: first to MAX_SIDE, then in steps until it fits. JPEG stays JPEG; everything else becomes PNG
  // (an animated GIF or WebP keeps only its first frame).
  const asJpeg = mimeType === 'image/jpeg'
  let scale = Math.min(1, MAX_SIDE / Math.max(width, height))
  for (let attempt = 0; attempt < 6; attempt++) {
    const resized = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)), quality: 'best' }) : image
    const out = asJpeg ? resized.toJPEG(attempt === 0 ? 88 : 75) : resized.toPNG()
    if (out.length <= TARGET_BYTES) return { mimeType: asJpeg ? 'image/jpeg' : 'image/png', data: out }
    scale *= 0.7
  }
  throw new Error('This image is too large to send, even after shrinking it')
}

export class ImageStore {
  /** @param dir the folder for images (it may change when the user picks another chat folder) */
  constructor(private dir: () => string) {}

  private folder(): string {
    const dir = this.dir()
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  /** Stores an image (already checked by prepareImage, or checks it here). */
  save(bytes: Buffer, name?: string): ImageRef {
    const { mimeType, data } = prepareImage(bytes)
    const id = randomUUID()
    fs.writeFileSync(path.join(this.folder(), `${id}.${EXT[mimeType]}`), data)
    const ref: ImageRef = { id, mimeType }
    const label = name ? path.basename(name).slice(0, 120) : ''
    if (label) ref.name = label
    return ref
  }

  /** Stores images sent by the renderer. Throws for the first one that is not acceptable. */
  saveUploads(uploads: ImageUpload[] | undefined): ImageRef[] {
    const refs: ImageRef[] = []
    try {
      for (const u of uploads ?? []) {
        if (!u || typeof u.data !== 'string') throw new Error('Invalid image')
        refs.push(this.save(Buffer.from(u.data, 'base64'), u.name))
      }
    } catch (err) {
      this.remove(refs)
      throw err
    }
    return refs
  }

  /** Stores images returned by a tool (base64 data). Unusable ones are skipped; the reasons come back too. */
  saveBase64(images: Array<{ mimeType?: string; data: string }>): { refs: ImageRef[]; problems: string[] } {
    const refs: ImageRef[] = []
    const problems: string[] = []
    for (const img of images) {
      try {
        refs.push(this.save(Buffer.from(img.data, 'base64')))
      } catch (err) {
        problems.push((err as Error).message)
      }
    }
    return { refs, problems }
  }

  private fileFor(id: string): { file: string; mimeType: string } | null {
    if (!ID.test(id)) return null
    for (const ext of Object.keys(EXT).map((m) => EXT[m])) {
      const file = path.join(this.dir(), `${id}.${ext}`)
      if (fs.existsSync(file)) return { file, mimeType: MIME_BY_EXT[ext] }
    }
    return null
  }

  /** Where an image is stored, so an agent can name it when handing it to another one. */
  pathOf(id: string): string | null {
    return this.fileFor(id)?.file ?? null
  }

  load(id: string): StoredImage | null {
    const found = this.fileFor(id)
    if (!found) return null
    try {
      return { mimeType: found.mimeType, data: fs.readFileSync(found.file) }
    } catch {
      return null
    }
  }

  dataUrl(id: string): string | null {
    const img = this.load(id)
    return img ? `data:${img.mimeType};base64,${img.data.toString('base64')}` : null
  }

  remove(refs: ImageRef[] | undefined): void {
    for (const ref of refs ?? []) {
      const found = this.fileFor(ref.id)
      if (found) fs.rmSync(found.file, { force: true })
    }
  }

  /** Deletes the images of messages that are being removed. */
  removeFromMessages(messages: Message[]): void {
    for (const m of messages) if (m.role === 'user' || m.role === 'tool') this.remove(m.images)
  }

  removeFromChat(chat: Chat): void {
    this.removeFromMessages(chat.messages)
  }
}
