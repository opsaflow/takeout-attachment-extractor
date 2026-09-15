import { filterAttachments } from './src/index.js'
const get = id => document.getElementById(id)
let worker, result, url
get('file').onchange = () => {
  const file = get('file').files[0]
  if (!file) return
  worker?.terminate()
  result = undefined
  get('controls').disabled = true
  get('status').textContent = 'Reading your archive locally…'
  worker = new Worker(new URL('./src/worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = ({ data }) => {
    if (data.type === 'scanned') {
      result = data.result
      get('controls').disabled = false
      get('status').textContent = `${result.attachments.length} attachments found. ${result.skipped} emails skipped.${result.partial ? ' Partial scan: safety limit reached.' : ''}`
      get('summary').textContent = result.warnings.map(w => `Email ${w.number}: ${w.reason}`).join('\n')
    }
    if (data.type === 'error') { get('status').textContent = data.message; get('controls').disabled = !result }
    if (data.type === 'exported') {
      if (url) URL.revokeObjectURL(url)
      url = URL.createObjectURL(data.blob)
      const a = document.createElement('a'); a.href = url; a.download = 'gmail-attachments.zip'; a.click()
      get('status').textContent = 'ZIP ready.'; get('controls').disabled = false
    }
  }
  worker.onerror = event => { event.preventDefault(); get('status').textContent = 'The browser could not process this archive. Try a smaller file.' }
  worker.postMessage({ type: 'scan', file })
}
get('download').onclick = () => {
  const rows = filterAttachments(result.attachments, { type: get('type').value, deduplicate: get('dedupe').checked })
  if (!rows.length) { get('status').textContent = 'No matching files.'; return }
  get('controls').disabled = true; get('status').textContent = 'Creating ZIP…'
  worker.postMessage({ type: 'export', ids: rows.map(r => r.id), organization: 'sender-year' })
}
