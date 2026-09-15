import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  ZipReader,
  BlobReader,
  Uint8ArrayWriter,
  TextWriter,
} from '@zip.js/zip.js'
import {
  scanMailbox,
  messageRanges,
  unescapeMbox,
  filterAttachments,
  safeName,
  exportPaths,
  attachmentCsv,
  MAX_MESSAGE_BYTES,
  MEMORY_EXPORT_BYTES,
} from '../src/index.js'
import { exportMailbox } from '../src/export.js'

const sample = new Blob([
  await readFile(new URL('../fixtures/sample.mbox', import.meta.url)),
])
const sampleResult = await scanMailbox(sample)
function mailbox(body, headers = '') {
  return new Blob([
    `From sample@example.com Tue Sep 15 09:00:00 2026\r\nFrom: alice@example.com\r\nDate: Tue, 15 Sep 2026 09:00:00 +0000\r\nSubject: Test\r\n${headers}\r\n${body}`,
  ])
}
async function entries(blob) {
  const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false })
  const out = await reader.getEntries()
  return { reader, out }
}

test('reads a representative mailbox and keeps all seven attachments by default', () => {
  assert.equal(sampleResult.messages, 5)
  assert.equal(sampleResult.skipped, 0)
  assert.equal(sampleResult.attachments.length, 7)
  assert.equal(sampleResult.attachments[0].date, '2026-09-01')
  assert.equal(sampleResult.attachments[0].sender, 'billing@northwind.example')
})
test('finds envelopes across every small chunk size and preserves byte offsets', async () => {
  const reference = []
  for await (const row of messageRanges(sample)) reference.push(row)
  for (const chunkSize of [1, 7, 43, 128, 1023]) {
    const rows = []
    for await (const row of messageRanges(sample, { chunkSize })) rows.push(row)
    assert.deepEqual(rows, reference)
  }
})
test('handles LF, no final newline and BOM; rejects non-MBOX input and empty files', async () => {
  const raw = await sample.text()
  assert.equal(
    (
      await scanMailbox(
        new Blob(['\ufeff', raw.replace(/\r\n/g, '\n').trimEnd()])
      )
    ).attachments.length,
    7
  )
  await assert.rejects(scanMailbox(new Blob(['<html>not a mailbox</html>'])))
  await assert.rejects(scanMailbox(new Blob([])))
})
test('unescapes From quoting while preserving 8-bit bytes and nested quoting', () => {
  const raw = Uint8Array.from([
    255,
    10,
    ...new TextEncoder().encode('>From x\n>>From y\n>Other\n'),
  ])
  const expected = Uint8Array.from([
    255,
    10,
    ...new TextEncoder().encode('From x\n>From y\n>Other\n'),
  ])
  assert.deepEqual(unescapeMbox(raw), expected)
})
test('reads folded RFC2231 names, quoted-printable bytes and raw 8-bit attachments', async () => {
  const raw = mailbox(
    "--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment;\r\n filename*=utf-8''caf%C3%A9.txt\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=C3=A9=0A\r\n--b--\r\n",
    'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n'
  )
  const r = await scanMailbox(raw)
  assert.equal(r.attachments[0].name, 'café.txt')
  const zip = await exportMailbox(raw, r.attachments)
  const { reader, out } = await entries(zip)
  assert.equal(await out[0].getData(new TextWriter()), 'café\n')
  await reader.close()
  const data = Uint8Array.of(255, 128, 13, 10, 0, 10, 1)
  const binary = new Blob([
    'From x@example.com Tue Sep 15 09:00:00 2026\r\nFrom: x@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=raw.bin\r\nContent-Transfer-Encoding: binary\r\n\r\n',
    data,
    '\r\n--b--\r\n',
  ])
  const binaryResult = await scanMailbox(binary)
  const binaryZip = await entries(
    await exportMailbox(binary, binaryResult.attachments)
  )
  assert.deepEqual(await binaryZip.out[0].getData(new Uint8ArrayWriter()), data)
  await binaryZip.reader.close()
})
test('keeps attached messages as EML instead of mixing their files into the outer email', async () => {
  const file = mailbox(
    '--b\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename="forwarded.eml"\r\n\r\nFrom: inner@example.com\r\nSubject: Inner\r\n\r\nHello\r\n--b--\r\n',
    'Content-Type: multipart/mixed; boundary=b\r\n'
  )
  const r = await scanMailbox(file)
  assert.equal(r.attachments.length, 1)
  assert.equal(r.attachments[0].name, 'forwarded.eml')
})
test('reports truncated multipart and malformed base64 rather than exporting corrupt files', async () => {
  const headers = 'Content-Type: multipart/mixed; boundary=b\r\n'
  const part =
    '--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=test.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n'
  for (const body of [
    part + 'YWJj\r\n',
    part + 'YW!j\r\n--b--\r\n',
    part + 'YWJ\r\n--b--\r\n',
  ]) {
    const r = await scanMailbox(mailbox(body, headers))
    assert.equal(r.skipped, 1)
    assert.equal(r.attachments.length, 0)
  }
})
test('preserves calendar attachment charset and CRLF bytes', async () => {
  const data = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'
  const file = mailbox(
    '--b\r\nContent-Type: text/calendar\r\nContent-Disposition: attachment; filename=meeting.ics\r\n\r\n' +
      data +
      '\r\n--b--\r\n',
    'Content-Type: multipart/mixed; boundary=b\r\n'
  )
  const r = await scanMailbox(file)
  const zip = await entries(await exportMailbox(file, r.attachments))
  assert.equal(await zip.out[0].getData(new TextWriter()), data)
  await zip.reader.close()
})
test('deduplicates within the filtered selection, not before filtering', () => {
  const rows = sampleResult.attachments
  const filtered = filterAttachments(rows, {
    sender: 'northwind',
    after: '2026-09-08',
    deduplicate: true,
  })
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].name, 'invoice-reminder.pdf')
  assert.equal(
    filterAttachments(rows, { type: 'pdf', deduplicate: true }).length,
    2
  )
})
test('filters dates inclusively, excludes undated email only when date filters apply', () => {
  const rows = sampleResult.attachments
  assert.equal(
    filterAttachments(rows, { after: '2026-09-01', before: '2026-09-01' })
      .length,
    2
  )
  const unknown = { ...rows[0], date: '' }
  assert.equal(filterAttachments([unknown]).length, 1)
  assert.equal(filterAttachments([unknown], { after: '2026-01-01' }).length, 0)
  assert.equal(filterAttachments(rows, { query: 'Project handover' }).length, 2)
  assert.equal(filterAttachments(rows, { hideSignatures: true }).length, 6)
})
test('does not retain file bodies in the inventory', () => {
  for (const row of sampleResult.attachments) {
    assert.equal('content' in row, false)
    assert.match(row.hash, /^[a-f0-9]{64}$/)
  }
})
test('reports limits and invalid messages without claiming a complete scan', async () => {
  const limited = await scanMailbox(sample, { maxAttachments: 1 })
  assert.equal(limited.attachments.length, 1)
  assert.equal(limited.partial, true)
  assert.ok(limited.warnings.length)
  assert.equal((await scanMailbox(sample, { maxMessages: 1 })).partial, true)
  const bad = new Blob([
    'From x@example.com Tue Sep 15 09:00:00 2026\n\nnot an email\n',
    sample,
  ])
  const r = await scanMailbox(bad)
  assert.equal(r.skipped, 1)
  assert.equal(r.attachments.length, 7)
})
test('skips an oversized email and continues with the following valid email', async () => {
  const file = new Blob([
    'From x@example.com Tue Sep 15 09:00:00 2026\nFrom: x@example.com\n\n',
    new Uint8Array(MAX_MESSAGE_BYTES),
    '\n',
    sample,
  ])
  const r = await scanMailbox(file)
  assert.equal(r.skipped, 1)
  assert.equal(r.attachments.length, 7)
  assert.match(r.warnings[0].reason, /64 MiB/)
})
test('sanitizes traversal, device names and collisions without overwriting files', () => {
  assert.equal(safeName('../../CON'), '_.._CON')
  assert.equal(safeName('CON.txt'), '_CON.txt')
  assert.equal(safeName('...'), 'file')
  assert.equal(safeName('a\u202eb.pdf'), 'a_b.pdf')
  const rows = [
    'a.pdf',
    'A.pdf',
    'a (2).pdf',
    'README.txt',
    'attachment-index.csv',
  ].map((name) => ({ ...sampleResult.attachments[0], name }))
  const paths = exportPaths(rows, 'flat').map((r) => r.path)
  assert.equal(new Set(paths.map((p) => p.toLowerCase())).size, 5)
  assert.equal(paths[3], 'README (2).txt')
  assert.equal(paths[4], 'attachment-index (2).csv')
  assert.ok(
    exportPaths([{ ...rows[0], sender: '../../evil', name: '/tmp/evil' }])[0]
      .path.split('/')
      .every((s) => s !== '..')
  )
})
test('neutralizes spreadsheet formulas and quotes untrusted metadata', () => {
  const csv = attachmentCsv([
    {
      path: '=1+1',
      name: '@SUM(1)',
      sender: '\t+1',
      subject: 'a,"b"\nline',
      size: 1,
    },
  ])
  assert.ok(csv.includes('"\'=1+1"'))
  assert.ok(csv.includes('"\'@SUM(1)"'))
  assert.ok(csv.includes('a,""b"" line'))
})
test('exports byte-identical files, organized paths, context CSV and partial-scan notice', async () => {
  const rows = filterAttachments(sampleResult.attachments, {
    type: 'pdf',
    deduplicate: true,
  })
  const zip = await exportMailbox(sample, rows, { incomplete: true })
  const { reader, out } = await entries(zip)
  assert.equal(out.length, 4)
  assert.equal(
    out[0].filename,
    'billing@northwind.example/2026/invoice-2026-09.pdf'
  )
  assert.ok((await out[0].getData(new TextWriter())).startsWith('%PDF-1.4'))
  assert.ok(
    (await out[2].getData(new TextWriter())).includes('September invoice')
  )
  assert.match(await out[3].getData(new TextWriter()), /PARTIAL export/)
  for (const entry of out)
    await entry.getData(new Uint8ArrayWriter(), { checkSignature: true })
  await reader.close()
})
test('streams ZIP output and leaves closing or aborting the destination to the caller', async () => {
  const chunks = []
  let closed = false
  const writable = new WritableStream({
    write: (chunk) => chunks.push(chunk),
    close: () => {
      closed = true
    },
  })
  await exportMailbox(sample, sampleResult.attachments, { writable })
  assert.equal(writable.locked, false)
  assert.equal(closed, false)
  const { reader, out } = await entries(new Blob(chunks))
  assert.equal(out.length, 9)
  await reader.close()
  await writable.close()
  assert.equal(closed, true)
})
test('rejects oversized memory downloads, changed source data and cancelled exports', async () => {
  await assert.rejects(
    exportMailbox(sample, [
      { ...sampleResult.attachments[0], size: MEMORY_EXPORT_BYTES + 1 },
    ]),
    /250 MiB/
  )
  await assert.rejects(
    exportMailbox(sample, [{ ...sampleResult.attachments[0], hash: 'wrong' }]),
    /changed/
  )
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    exportMailbox(sample, sampleResult.attachments, {
      signal: controller.signal,
    }),
    { name: 'AbortError' }
  )
})

test('cancels a streaming export without committing the destination', async () => {
  const controller = new AbortController()
  let closed = false,
    aborted = false
  const writable = new WritableStream({
    write() {},
    close() {
      closed = true
    },
    abort() {
      aborted = true
    },
  })
  await assert.rejects(
    exportMailbox(sample, sampleResult.attachments, {
      writable,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    { name: 'AbortError' }
  )
  assert.equal(closed, false)
  assert.equal(writable.locked, false)
  await writable.abort()
  assert.equal(aborted, true)
})
