import PostalMime from 'postal-mime'

function hex(byte) {
  if (byte >= 48 && byte <= 57) return byte - 48
  if (byte >= 65 && byte <= 70) return byte - 55
  if (byte >= 97 && byte <= 102) return byte - 87
  return -1
}

function quotedPrintable(raw) {
  const out = new Uint8Array(raw.length)
  let n = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 61) {
      if (raw[i + 1] === 13 && raw[i + 2] === 10) {
        i += 2
        continue
      }
      if (raw[i + 1] === 10) {
        i++
        continue
      }
      const high = hex(raw[i + 1]),
        low = hex(raw[i + 2])
      if (high < 0 || low < 0) throw new Error('invalid-quoted-printable')
      out[n++] = high * 16 + low
      i += 2
    } else {
      // RFC 2045: unencoded whitespace at the end of a QP line is transport padding.
      if (raw[i] === 32 || raw[i] === 9) {
        let j = i
        while (raw[j] === 32 || raw[j] === 9) j++
        if (j === raw.length || raw[j] === 13 || raw[j] === 10) {
          i = j - 1
          continue
        }
      }
      out[n++] = raw[i]
    }
  }
  return out.slice(0, n).buffer
}

function validateBase64(raw) {
  let count = 0,
    padding = 0
  for (const b of raw) {
    if (b === 9 || b === 10 || b === 13 || b === 32) continue
    count++
    if (b === 61) {
      if (++padding > 2) throw new Error('invalid-base64')
      continue
    }
    if (
      padding ||
      !(
        (b >= 65 && b <= 90) ||
        (b >= 97 && b <= 122) ||
        (b >= 48 && b <= 57) ||
        b === 43 ||
        b === 47
      )
    )
      throw new Error('invalid-base64')
  }
  if (count % 4 !== 0) throw new Error('truncated-base64')
}

// postal-mime 4.0.8 normalizes calendar attachments and accepts lax base64.
// Track original payload ranges while its MIME/header parser runs, then validate
// and restore attachment bytes after parse. Pin that version: this adapter uses
// its node tree and is covered by binary, encoding and truncated-message fixtures.
export class ArchiveMime extends PostalMime {
  async processLine(line, lineBreak, isFinal) {
    let marker
    if (line[0] === 45 && line[1] === 45) {
      for (const boundary of [...this.boundaries].reverse()) {
        if (line.length < boundary.value.length + 2) continue
        if (!boundary.value.every((b, i) => line[i + 2] === b)) continue
        let end = boundary.value.length + 2
        const closed = line[end] === 45 && line[end + 1] === 45
        if (closed) end += 2
        if (!line.subarray(end).every((b) => b === 32 || b === 9)) continue
        marker = boundary
        if (closed) boundary.node.archiveClosed = true
        break
      }
    }
    const node = this.currentNode
    if (marker) {
      if (node.archiveStart !== undefined && node.state !== 'finished') {
        let end = line.byteOffset
        if (this.av[end - 1] === 10) {
          end--
          if (this.av[end - 1] === 13) end--
        }
        node.archiveEnd = end
      }
    } else if (node.state === 'body' && !node.contentType.multipart) {
      node.archiveStart ??= line.byteOffset
      node.archiveEnd = this.readPos
    }
    return super.processLine(line, lineBreak, isFinal)
  }

  async parse(input) {
    const mail = await super.parse(input)
    const payloads = []
    const visit = (node) => {
      if (node.contentType.multipart) {
        if (!node.archiveClosed) throw new Error('truncated-multipart')
      } else if (!this.isInlineTextNode(node)) {
        const raw =
          node.archiveStart === undefined
            ? new Uint8Array()
            : this.av.subarray(node.archiveStart, node.archiveEnd)
        const encoding = node.contentTransferEncoding.encoding
        let payload
        if (encoding === 'base64') {
          validateBase64(raw)
          payload = node.content
        } else if (encoding === 'quoted-printable')
          payload = quotedPrintable(raw)
        else if (['7bit', '8bit', 'binary', ''].includes(encoding))
          payload = raw.slice().buffer
        else throw new Error('unsupported-transfer-encoding')
        payloads.push(payload)
      }
      node.childNodes.forEach(visit)
    }
    visit(this.root)
    if (payloads.length !== this.attachments.length)
      throw new Error('attachment-mapping-failed')
    this.attachments.forEach((attachment, index) => {
      attachment.content = payloads[index]
    })
    return mail
  }
}
