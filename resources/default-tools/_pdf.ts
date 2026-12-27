// Minimal PDF text extraction without dependencies (node:zlib only), for read_file.
// Handles Flate-compressed streams, object streams, ToUnicode maps and the usual text operators.
// It does not do OCR, so scanned PDFs (pictures of pages) yield no text. Encrypted PDFs are rejected.

import zlib from 'node:zlib'

type Obj = { dict: string; stream?: Buffer }

const latin1 = (b: Buffer): string => b.toString('latin1')

function inflate(data: Buffer): Buffer | null {
  try {
    return zlib.inflateSync(data)
  } catch {
    try {
      return zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
    } catch {
      return null
    }
  }
}

/** Reads all indirect objects, including those inside object streams. */
function parseObjects(buf: Buffer): Map<number, Obj> {
  const src = latin1(buf)
  const objs = new Map<number, Obj>()
  const re = /(\d+)\s+(\d+)\s+obj\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const num = Number(m[1])
    const start = m.index + m[0].length
    const streamAt = src.indexOf('stream', start)
    const endAt = src.indexOf('endobj', start)
    if (endAt === -1) break
    let dict: string
    let stream: Buffer | undefined
    if (streamAt !== -1 && streamAt < endAt && /^stream\r?\n|^stream\r(?!\n)/.test(src.slice(streamAt, streamAt + 8))) {
      dict = src.slice(start, streamAt)
      let from = streamAt + 6
      if (src[from] === '\r') from++
      if (src[from] === '\n') from++
      const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict)
      let to = -1
      if (lenMatch) {
        const cand = from + Number(lenMatch[1])
        if (/^\s*endstream/.test(src.slice(cand, cand + 12))) to = cand
      }
      if (to === -1) {
        to = src.indexOf('endstream', from)
        if (to === -1) to = endAt
        if (src[to - 1] === '\n') to--
        if (src[to - 1] === '\r') to--
      }
      stream = buf.subarray(from, to)
      re.lastIndex = Math.max(to, re.lastIndex)
    } else {
      dict = src.slice(start, endAt)
      re.lastIndex = endAt
    }
    objs.set(num, { dict, stream })
  }
  // Objects stored inside object streams.
  for (const o of [...objs.values()]) {
    if (!o.stream || !/\/Type\s*\/ObjStm/.test(o.dict)) continue
    const data = decode(o)
    if (!data) continue
    const text = latin1(data)
    const n = Number(/\/N\s+(\d+)/.exec(o.dict)?.[1] ?? 0)
    const first = Number(/\/First\s+(\d+)/.exec(o.dict)?.[1] ?? 0)
    const nums = text.slice(0, first).trim().split(/\s+/).map(Number)
    for (let i = 0; i < n; i++) {
      const id = nums[i * 2]
      const off = nums[i * 2 + 1]
      const next = i + 1 < n ? nums[(i + 1) * 2 + 1] : text.length - first
      if (!objs.has(id)) objs.set(id, { dict: text.slice(first + off, first + next) })
    }
  }
  return objs
}

/** The decoded bytes of a stream object (Flate and ASCIIHex are supported; others return null). */
function decode(o: Obj): Buffer | null {
  if (!o.stream) return null
  const filters = [...(/\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(o.dict)?.[1] ?? '').matchAll(/\/(\w+)/g)].map((x) => x[1])
  let data = o.stream
  for (const f of filters) {
    if (f === 'FlateDecode' || f === 'Fl') {
      const out = inflate(data)
      if (!out) return null
      data = predictor(out, o.dict)
    } else if (f === 'ASCIIHexDecode') {
      data = Buffer.from(latin1(data).replace(/[^0-9a-fA-F]/g, '').replace(/(..)/g, '$1'), 'hex')
    } else return null
  }
  return data
}

/** Undoes the PNG predictors used by cross-reference and object streams. */
function predictor(data: Buffer, dict: string): Buffer {
  const p = Number(/\/Predictor\s+(\d+)/.exec(dict)?.[1] ?? 1)
  if (p < 10) return data
  const cols = Number(/\/Columns\s+(\d+)/.exec(dict)?.[1] ?? 1)
  const row = cols + 1
  const rows = Math.floor(data.length / row)
  const out = Buffer.alloc(rows * cols)
  for (let r = 0; r < rows; r++) {
    const type = data[r * row]
    for (let c = 0; c < cols; c++) {
      const x = data[r * row + 1 + c]
      const left = c > 0 ? out[r * cols + c - 1] : 0
      const up = r > 0 ? out[(r - 1) * cols + c] : 0
      const ul = r > 0 && c > 0 ? out[(r - 1) * cols + c - 1] : 0
      let v = x
      if (type === 1) v = x + left
      else if (type === 2) v = x + up
      else if (type === 3) v = x + ((left + up) >> 1)
      else if (type === 4) {
        const pp = left + up - ul
        const pa = Math.abs(pp - left)
        const pb = Math.abs(pp - up)
        const pc = Math.abs(pp - ul)
        v = x + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul)
      }
      out[r * cols + c] = v & 255
    }
  }
  return out
}

type CMap = { bytes: number; map: Map<number, string> }

function hexToText(hex: string): string {
  const h = hex.replace(/\s/g, '')
  let s = ''
  for (let i = 0; i + 3 < h.length + 1 && i < h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4).padEnd(4, '0'), 16))
  return s
}

function parseToUnicode(text: string): CMap {
  const map = new Map<number, string>()
  let bytes = 1
  const space = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(text)
  if (space) bytes = Math.max(1, Math.round(space[1].length / 2))
  for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(m[1], 16), hexToText(m[2]))
  }
  for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16)
      const hi = Math.min(parseInt(m[2], 16), lo + 0xffff)
      if (m[3].startsWith('[')) {
        const items = [...m[3].matchAll(/<([0-9a-fA-F]*)>/g)]
        for (let c = lo; c <= hi && c - lo < items.length; c++) map.set(c, hexToText(items[c - lo][1]))
      } else {
        const base = hexToText(m[3].slice(1, -1))
        if (!base) continue
        for (let c = lo; c <= hi; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + (c - lo)))
      }
    }
  }
  return { bytes, map }
}

const ref = (s: string | undefined): number | null => {
  const m = s ? /(\d+)\s+\d+\s+R/.exec(s) : null
  return m ? Number(m[1]) : null
}

/** The dictionary text for /Key: either inline "<< ... >>" or the referenced object's dictionary. */
function entry(objs: Map<number, Obj>, dict: string, key: string): string | undefined {
  const m = new RegExp(`/${key}\\b\\s*`).exec(dict)
  if (!m) return undefined
  const rest = dict.slice(m.index + m[0].length)
  const r = /^(\d+)\s+\d+\s+R/.exec(rest)
  if (r) return objs.get(Number(r[1]))?.dict
  if (rest.startsWith('<<')) {
    let depth = 0
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === '<' && rest[i + 1] === '<') (depth++, i++)
      else if (rest[i] === '>' && rest[i + 1] === '>' && --depth === 0) return rest.slice(0, i + 2)
      else if (rest[i] === '>' && rest[i + 1] === '>') i++
    }
  }
  return rest.slice(0, 2000)
}

function pageList(objs: Map<number, Obj>): number[] {
  const root = [...objs.entries()].find(([, o]) => /\/Type\s*\/Catalog\b/.test(o.dict))
  const out: number[] = []
  const seen = new Set<number>()
  const walk = (id: number): void => {
    if (seen.has(id)) return
    seen.add(id)
    const o = objs.get(id)
    if (!o) return
    if (/\/Type\s*\/Pages\b/.test(o.dict) || /\/Kids\b/.test(o.dict)) {
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(o.dict)?.[1] ?? ''
      for (const k of kids.matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(k[1]))
    } else out.push(id)
  }
  const pagesRef = root ? ref(/\/Pages\s+(\d+\s+\d+\s+R)/.exec(root[1].dict)?.[1]) : null
  if (pagesRef) walk(pagesRef)
  if (!out.length) {
    for (const [id, o] of objs) if (/\/Type\s*\/Page\b/.test(o.dict)) out.push(id)
    out.sort((a, b) => a - b)
  }
  return out
}

function unescapeString(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_, e: string) => {
    if (e === 'n') return '\n'
    if (e === 'r') return '\r'
    if (e === 't') return '\t'
    if (e === 'b') return '\b'
    if (e === 'f') return '\f'
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 255)
    if (/^\r?\n$/.test(e)) return ''
    return e
  })
}

function showString(raw: string, hex: boolean, font: { cmap?: CMap } | undefined): string {
  let codes: number[]
  if (hex) {
    const h = raw.replace(/\s/g, '')
    const w = font?.cmap?.bytes ?? 1
    codes = []
    for (let i = 0; i < h.length; i += w * 2) codes.push(parseInt(h.slice(i, i + w * 2).padEnd(w * 2, '0'), 16))
  } else {
    const s = unescapeString(raw)
    const w = font?.cmap?.bytes ?? 1
    codes = []
    for (let i = 0; i < s.length; i += w) {
      let c = 0
      for (let j = 0; j < w; j++) c = (c << 8) | (s.charCodeAt(i + j) & 255)
      codes.push(c)
    }
  }
  const map = font?.cmap?.map
  return codes.map((c) => map?.get(c) ?? (c >= 32 || c === 9 ? String.fromCharCode(c) : '')).join('')
}

/** The text of a page, and the largest font size on each of its lines. */
function pageText(objs: Map<number, Obj>, id: number): { text: string; sizes: number[] } {
  const page = objs.get(id)!
  // Fonts of this page (and of parents, which may carry /Resources).
  const fonts = new Map<string, { cmap?: CMap }>()
  let resources = entry(objs, page.dict, 'Resources')
  if (!resources) {
    const parent = ref(/\/Parent\s+(\d+\s+\d+\s+R)/.exec(page.dict)?.[1])
    const p = parent ? objs.get(parent) : undefined
    if (p) resources = entry(objs, p.dict, 'Resources')
  }
  const fontDict = resources ? entry(objs, resources, 'Font') : undefined
  if (fontDict) {
    for (const f of fontDict.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
      const fo = objs.get(Number(f[2]))
      const tu = fo ? ref(/\/ToUnicode\s+(\d+\s+\d+\s+R)/.exec(fo.dict)?.[1]) : null
      const cm = tu ? objs.get(tu) : undefined
      const data = cm ? decode(cm) : null
      fonts.set(f[1], { cmap: data ? parseToUnicode(latin1(data)) : undefined })
    }
  }

  const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(page.dict)?.[1] ?? ''
  const parts: string[] = []
  for (const r of contents.matchAll(/(\d+)\s+\d+\s+R/g)) {
    const o = objs.get(Number(r[1]))
    const d = o ? decode(o) : null
    if (d) parts.push(latin1(d))
  }
  const ops = parts.join('\n')

  let out = ''
  let font: { cmap?: CMap } | undefined
  let lastY: number | null = null
  const tok = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<[0-9a-fA-F\s]*>|\[|\]|\/[^\s/<>[\]()]+|[-+]?\d*\.?\d+|[A-Za-z'"*]+/g
  const stack: string[] = []
  let arr: string[] | null = null
  const sizes: number[] = []
  let line = 0
  let fontSize = 0
  let scale = 1
  const newline = (): void => {
    if (out && !out.endsWith('\n')) {
      out += '\n'
      line++
    }
  }
  const show = (s: string): void => {
    if (s.trim()) sizes[line] = Math.max(sizes[line] ?? 0, fontSize * scale)
    line += s.split('\n').length - 1
    out += s
  }
  for (const m of ops.matchAll(tok)) {
    const t = m[0]
    if (t === '[') {
      arr = []
      continue
    }
    if (t === ']') {
      if (arr) {
        stack.push(`[${arr.join('\u0000')}`)
        arr = null
      }
      continue
    }
    const isOperand = /^[(</]|^[-+]?\d*\.?\d+$/.test(t)
    if (isOperand) {
      if (arr) arr.push(t)
      else stack.push(t)
      continue
    }
    switch (t) {
      case 'Tf': {
        const name = stack[stack.length - 2]
        font = name ? fonts.get(name.slice(1)) : undefined
        fontSize = Math.abs(Number(stack[stack.length - 1])) || 0
        break
      }
      case 'Tj':
      case "'":
      case '"': {
        if (t !== 'Tj') newline()
        const s = stack[stack.length - 1]
        if (s) show(showString(s.slice(1, -1), s[0] === '<', font))
        break
      }
      case 'TJ': {
        const a = stack[stack.length - 1]
        if (a?.startsWith('[')) {
          for (const item of a.slice(1).split('\u0000')) {
            if (item[0] === '(' || item[0] === '<') show(showString(item.slice(1, -1), item[0] === '<', font))
            else if (item && Number(item) < -200) out += ' '
          }
        }
        break
      }
      case 'Td':
      case 'TD': {
        const ty = Number(stack[stack.length - 1])
        if (Math.abs(ty) > 0.01) newline()
        else if (out && !/\s$/.test(out)) out += ' '
        break
      }
      case 'Tm': {
        const y = Number(stack[stack.length - 1])
        if (lastY === null || Math.abs(y - lastY) > 1) newline()
        else if (out && !/\s$/.test(out)) out += ' '
        lastY = y
        scale = Math.abs(Number(stack[stack.length - 3])) || 1 // the matrix's vertical scale
        break
      }
      case 'BT':
        scale = 1
        break
      case 'T*':
      case 'ET':
        newline()
        break
    }
    stack.length = 0
  }
  return { text: out.replace(/[ \t]+\n/g, '\n'), sizes }
}

/** Throws if the file is encrypted or not a PDF. */
function readPages(buf: Buffer): Array<{ text: string; sizes: number[] }> {
  if (!latin1(buf.subarray(0, 1024)).includes('%PDF-')) throw new Error('This is not a valid PDF file')
  const objs = parseObjects(buf)
  if ([...objs.values()].some((o) => /\/Encrypt\b/.test(o.dict) && /\/Type\s*\/XRef/.test(o.dict)) || /\/Encrypt\s+\d+\s+\d+\s+R/.test(latin1(buf.subarray(Math.max(0, buf.length - 2048))))) {
    throw new Error('The PDF is encrypted, so its text cannot be read')
  }
  return pageList(objs).map((id) => pageText(objs, id))
}

/** The text of each page of a PDF file. Throws if the file is encrypted or not a PDF. */
export function extractPdfPages(buf: Buffer): string[] {
  return readPages(buf).map((p) => p.text.trim())
}

/**
 * A PDF as Markdown: lines in a larger font than the body become headings, bullets become list items and
 * each page starts with a comment. Tables and columns are not rebuilt. Empty when there is no text.
 */
export function pdfToMarkdown(buf: Buffer): string {
  const pages = readPages(buf)
  // The body size is the one most of the text is written in.
  const chars = new Map<number, number>()
  for (const { text, sizes } of pages) {
    text.split('\n').forEach((l, i) => {
      const size = Math.round(sizes[i] ?? 0)
      if (size) chars.set(size, (chars.get(size) ?? 0) + l.trim().length)
    })
  }
  if (![...chars.values()].some(Boolean)) return ''
  const body = [...chars].sort((a, b) => b[1] - a[1])[0][0]
  const headings = [...chars.keys()].filter((s) => s >= body * 1.15).sort((a, b) => b - a)

  return pages
    .map(({ text, sizes }, n) => {
      const lines = text.split('\n').map((raw, i) => {
        const l = raw.trim()
        const level = headings.indexOf(Math.round(sizes[i] ?? 0))
        if (l && level !== -1 && l.length <= 120) return `\n${'#'.repeat(Math.min(level + 1, 4))} ${l}\n`
        return l.replace(/^[•◦▪▸‣●○■\x95]\s*/, '- ')
      })
      return `<!-- Page ${n + 1} of ${pages.length} -->\n${lines.join('\n')}`
    })
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
