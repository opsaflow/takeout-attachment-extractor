import {
  ZipWriter,
  BlobWriter,
  Uint8ArrayReader,
  TextReader,
} from '@zip.js/zip.js'
import {
  readMessage,
  exportPaths,
  attachmentCsv,
  contentHash,
  MEMORY_EXPORT_BYTES,
} from './index.js'

export async function exportMailbox(
  file,
  rows,
  {
    organization = 'sender-year',
    writable,
    signal,
    onProgress = () => {},
    incomplete = false,
  } = {}
) {
  if (!rows.length) throw new Error('Select at least one attachment.')
  if (
    !writable &&
    rows.reduce((sum, row) => sum + row.size, 0) > MEMORY_EXPORT_BYTES
  )
    throw new Error(
      'Select less than 250 MiB per ZIP in this browser, or use desktop Chrome or Edge to save larger ZIPs directly to disk.'
    )
  const paths = exportPaths(rows, organization)
  const writer = new ZipWriter(writable || new BlobWriter('application/zip'), {
    level: 0,
    useWebWorkers: false,
    preventClose: Boolean(writable),
  })
  let currentStart = -1,
    mail,
    completed = 0
  for (const row of paths) {
    signal?.throwIfAborted()
    if (row.range.start !== currentStart) {
      mail = await readMessage(file, row.range)
      currentStart = row.range.start
    }
    const attachment = mail.attachments[row.index]
    if (!attachment || (await contentHash(attachment.content)) !== row.hash)
      throw new Error(
        'The archive changed or an attachment could not be verified. Choose the original archive and scan it again.'
      )
    await writer.add(
      row.path,
      new Uint8ArrayReader(new Uint8Array(attachment.content)),
      { signal }
    )
    onProgress(++completed, paths.length)
  }
  await writer.add(
    'attachment-index.csv',
    new TextReader(attachmentCsv(paths)),
    { signal }
  )
  await writer.add(
    'README.txt',
    new TextReader(
      `Created locally with Dioveo's Google Takeout Attachment Extractor.\n\n${paths.length} selected files are included. attachment-index.csv maps them to their source emails. Dates use UTC. Filenames are made safe and collisions receive a numeric suffix. Exact duplicates and likely inline signature images are excluded only when you choose those filters.\n${incomplete ? '\nNOTICE: The scan skipped messages or reached a safety limit. This is a PARTIAL export of the attachments that could be indexed; it is not a complete mailbox backup.\n' : ''}\nThis ZIP contains the selected attachments, not the original email bodies. Your MBOX file was not changed.\nhttps://dioveo.com/tools/google-takeout-attachment-extractor\n`
    ),
    { signal }
  )
  signal?.throwIfAborted()
  return writer.close()
}
