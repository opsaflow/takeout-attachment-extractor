import { ArchiveMime } from './mime.js'

export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
export const MAX_ATTACHMENTS = 100000
export const MAX_MESSAGES = 200000
export const MEMORY_EXPORT_BYTES = 250 * 1024 * 1024
const envelope =
  /^From \S+ (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?(?:\s+\S+){1,3}\r?$/

// Scan bytes, not decoded text: offsets must also be right for non-UTF8 mail.
// Only an envelope-sized prefix of each line is retained, even for long base64.
export async function* messageRanges(
  file,
  { chunkSize = 1024 * 1024, onProgress = () => {} } = {}
) {
  let lineStart = 0,
    prefix = '',
    start = null,
    count = 0
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const bytes = new Uint8Array(
      await file.slice(offset, offset + chunkSize).arrayBuffer()
    )
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 10) {
        if (prefix.length < 1024) prefix += String.fromCharCode(bytes[i])
        continue
      }
      const line =
        lineStart === 0 ? prefix.replace(/^\xEF\xBB\xBF/, '') : prefix
      if (envelope.test(line)) {
        if (start !== null) yield { start, end: lineStart, number: count }
        else if (lineStart !== 0)
          throw new Error(
            'Choose a Google Takeout .mbox file. This file does not start with a mailbox message.'
          )
        start = offset + i + 1
        count++
      } else if (lineStart === 0) {
        throw new Error(
          'This is not a supported MBOX archive. Unzip your Takeout download first, then choose the .mbox file inside the Mail folder.'
        )
      }
      lineStart = offset + i + 1
      prefix = ''
    }
    onProgress(Math.min(offset + bytes.length, file.size))
  }
  if (start === null)
    throw new Error(
      'No mailbox messages found. Choose a non-empty .mbox file from Google Takeout.'
    )
  if (start < file.size) yield { start, end: file.size, number: count }
}

// Undo one level of mboxrd From-line quoting without changing binary MIME data.
export function unescapeMbox(bytes) {
  const removed = []
  for (let i = 0; i < bytes.length; i++) {
    if ((i === 0 || bytes[i - 1] === 10) && bytes[i] === 62) {
      let j = i
      while (bytes[j] === 62) j++
      if (
        bytes[j] === 70 &&
        bytes[j + 1] === 114 &&
        bytes[j + 2] === 111 &&
        bytes[j + 3] === 109 &&
        bytes[j + 4] === 32
      )
        removed.push(i)
    }
  }
  if (!removed.length) return bytes
  const out = new Uint8Array(bytes.length - removed.length)
  let previous = 0,
    target = 0
  for (const at of removed) {
    out.set(bytes.subarray(previous, at), target)
    target += at - previous
    previous = at + 1
  }
  out.set(bytes.subarray(previous), target)
  return out
}

export async function readMessage(file, range) {
  if (range.end - range.start > MAX_MESSAGE_BYTES) throw new Error('oversized')
  const bytes = unescapeMbox(
    new Uint8Array(await file.slice(range.start, range.end).arrayBuffer())
  )
  const mail = await new ArchiveMime({
    forceRfc822Attachments: true,
    maxNestingDepth: 50,
    maxHeadersSize: 256 * 1024,
  }).parse(bytes)
  if (
    !mail.headers.some((h) =>
      ['from', 'subject', 'date', 'content-type'].includes(h.key)
    )
  )
    throw new Error('invalid-message')
  return mail
}

export function fileCategory(name, mime = '') {
  if (/\.pdf$/i.test(name) || mime === 'application/pdf') return 'pdf'
  if (
    /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp|svg)$/i.test(name) ||
    mime.startsWith('image/')
  )
    return 'photos'
  if (
    /\.(docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods)$/i.test(name) ||
    mime.startsWith('text/')
  )
    return 'documents'
  return 'other'
}

export async function contentHash(content) {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', content)
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
}

export async function scanMailbox(
  file,
  {
    onProgress = () => {},
    maxAttachments = MAX_ATTACHMENTS,
    maxMessages = MAX_MESSAGES,
  } = {}
) {
  const attachments = [],
    warnings = [],
    hashes = new Set()
  let messages = 0,
    skipped = 0,
    partial = false
  const warn = (number, reason) => {
    if (warnings.length < 50) warnings.push({ number, reason })
  }
  for await (const range of messageRanges(file, {
    onProgress: (bytes) =>
      onProgress({ bytes, messages, attachments: attachments.length }),
  })) {
    if (messages >= maxMessages || attachments.length >= maxAttachments) {
      partial = true
      warn(
        range.number,
        'The browser safety limit was reached. Export a smaller date range from Takeout to process the remaining messages.'
      )
      break
    }
    messages++
    let mail
    try {
      mail = await readMessage(file, range)
    } catch (error) {
      skipped++
      warn(
        range.number,
        error.message === 'oversized'
          ? 'Email exceeds 64 MiB and was skipped.'
          : 'Email could not be read and was skipped.'
      )
      continue
    }
    const parsedDate = new Date(mail.date || '')
    const date = Number.isNaN(parsedDate.getTime())
      ? ''
      : parsedDate.toISOString().slice(0, 10)
    for (let index = 0; index < mail.attachments.length; index++) {
      if (attachments.length >= maxAttachments) {
        partial = true
        warn(
          range.number,
          'Attachment limit reached. Some files in this email were not indexed.'
        )
        break
      }
      const a = mail.attachments[index]
      const ext =
        {
          'application/pdf': '.pdf',
          'image/jpeg': '.jpg',
          'image/png': '.png',
          'message/rfc822': '.eml',
          'text/plain': '.txt',
        }[a.mimeType] || ''
      const name = (a.filename || `attachment-${index + 1}${ext}`).slice(0, 512)
      const size = a.content.byteLength
      const hash = await contentHash(a.content)
      attachments.push({
        id: attachments.length,
        range,
        index,
        name,
        size,
        hash,
        date,
        sender: (
          mail.from?.address ||
          mail.from?.name ||
          'Unknown sender'
        ).slice(0, 320),
        senderName: (mail.from?.name || '').slice(0, 320),
        subject: (mail.subject || '(No subject)').slice(0, 512),
        type: fileCategory(name, a.mimeType),
        mime: a.mimeType,
        duplicate: hashes.has(hash),
        likelySignature:
          a.mimeType.startsWith('image/') &&
          size < 100 * 1024 &&
          (a.disposition === 'inline' || Boolean(a.related)),
      })
      hashes.add(hash)
    }
  }
  return { attachments, messages, skipped, partial, warnings }
}

export function filterAttachments(
  rows,
  {
    type = 'all',
    sender = '',
    query = '',
    after = '',
    before = '',
    hideSignatures = false,
    deduplicate = false,
  } = {}
) {
  const seen = new Set()
  return rows.filter((row) => {
    if (type !== 'all' && row.type !== type) return false
    if (
      !`${row.sender} ${row.senderName || ''}`
        .toLowerCase()
        .includes(sender.trim().toLowerCase())
    )
      return false
    if (
      !`${row.name} ${row.subject}`
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    )
      return false
    if (after && (!row.date || row.date < after)) return false
    if (before && (!row.date || row.date > before)) return false
    if (hideSignatures && row.likelySignature) return false
    if (deduplicate && seen.has(row.hash)) return false
    seen.add(row.hash)
    return true
  })
}

export function safeName(value, fallback = 'file') {
  let name = String(value)
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
  // Keep names portable to filesystems whose limit is bytes, not characters.
  while (new TextEncoder().encode(name).length > 180)
    name = Array.from(name).slice(0, -1).join('')
  if (!name) name = fallback
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    name = `_${name}`
  return name.replace(/[.\s]+$/g, '') || fallback
}

export function exportPaths(rows, organization = 'sender-year') {
  const used = new Set(['attachment-index.csv', 'readme.txt'])
  return rows.map((row) => {
    const name = safeName(row.name)
    const folder =
      organization === 'sender-year'
        ? `${safeName(row.sender, 'unknown-sender')}/${row.date.slice(0, 4) || 'unknown-date'}/`
        : organization === 'type'
          ? `${row.type}/`
          : ''
    let path = folder + name,
      suffix = 2
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    while (used.has(path.toLowerCase()))
      path = `${folder}${stem} (${suffix++})${ext}`
    used.add(path.toLowerCase())
    return { ...row, path }
  })
}

// Treat untrusted mail fields as spreadsheet text, including formula prefixes.
function csvCell(value) {
  let text = String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ')
  if (/^\s*[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function attachmentCsv(rows) {
  return (
    '\ufeff' +
    [
      [
        'File in ZIP',
        'Original filename',
        'Sender',
        'Email date (UTC)',
        'Subject',
        'Bytes',
        'SHA-256',
      ],
      ...rows.map((r) => [
        r.path,
        r.name,
        r.sender,
        r.date,
        r.subject,
        r.size,
        r.hash,
      ]),
    ]
      .map((row) => row.map(csvCell).join(','))
      .join('\r\n') +
    '\r\n'
  )
}
