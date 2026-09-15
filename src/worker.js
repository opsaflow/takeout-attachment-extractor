import { scanMailbox } from './index.js'
import { exportMailbox } from './export.js'

let archive,
  result,
  controller,
  busy = false
globalThis.onmessage = async ({ data }) => {
  if (data.type === 'cancel') {
    controller?.abort()
    return
  }
  if (busy) return
  busy = true
  let writable
  try {
    if (data.type === 'scan') {
      archive = data.file
      result = undefined
      let last = 0
      result = await scanMailbox(archive, {
        onProgress: (progress) => {
          if (Date.now() - last > 150) {
            globalThis.postMessage({ type: 'progress', ...progress })
            last = Date.now()
          }
        },
      })
      globalThis.postMessage({ type: 'scanned', result })
    } else if (data.type === 'export') {
      if (!result) throw new Error('Choose an archive and scan it first.')
      controller = new AbortController()
      const selected = new Set(data.ids)
      const rows = result.attachments.filter((row) => selected.has(row.id))
      if (data.handle) writable = await data.handle.createWritable()
      let last = 0
      const blob = await exportMailbox(archive, rows, {
        organization: data.organization,
        writable,
        signal: controller.signal,
        incomplete: result.partial || result.skipped > 0,
        onProgress: (done, total) => {
          if (done === total || Date.now() - last > 150) {
            globalThis.postMessage({ type: 'export-progress', done, total })
            last = Date.now()
          }
        },
      })
      controller.signal.throwIfAborted()
      if (writable) await writable.close()
      globalThis.postMessage({
        type: 'exported',
        blob: writable ? undefined : blob,
      })
    }
  } catch (error) {
    if (writable) {
      try {
        await writable.abort()
      } catch {
        /* Already aborted by the stream. */
      }
    }
    // Never send parser exceptions (which may quote private email) to telemetry.
    const message =
      data.type === 'scan'
        ? 'This file could not be read as a Google Takeout MBOX archive. Unzip the download first and choose the .mbox file inside Mail.'
        : error.name === 'AbortError'
          ? 'Export cancelled. No completed ZIP was saved.'
          : 'The ZIP could not be completed. The source archive may have changed, the disk may be full, or the browser ran out of memory. Try a smaller selection.'
    globalThis.postMessage({
      type: 'error',
      message,
      cancelled: error.name === 'AbortError',
    })
  } finally {
    busy = false
    controller = undefined
  }
}
