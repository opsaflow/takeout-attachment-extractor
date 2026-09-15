# Google Takeout Attachment Extractor

Extract the files inside a Gmail MBOX archive into an organized ZIP, entirely on your device.

**[Use the free browser tool](https://dioveo.com/tools/google-takeout-attachment-extractor)** — no signup, Gmail authorization or mailbox upload.

Built by [Dioveo](https://dioveo.com), which also handles ongoing Gmail attachment organization and cloud delivery. This repository contains the local extractor engine and a minimal standalone example. It does not contain the Dioveo application or require a Dioveo account.

## Features

- Scans mailbox bytes in chunks; decodes one email at a time in a Web Worker.
- Filters by file type, sender, filename or subject, and inclusive UTC dates.
- Optional SHA-256 deduplication of exact file contents within the filtered set.
- Optional filtering of small inline images (a heuristic, so genuine photos can be hidden).
- ZIP folders by sender/year, file type, or flat. Safe names and collision suffixes prevent overwriting.
- A CSV index links exported paths back to source email metadata. Spreadsheet formula prefixes are escaped.
- Direct-to-disk streaming with a writable stream; bounded Blob downloads elsewhere.
- Explicit notices for skipped emails and partial scans. Invalid MIME/base64 is rejected rather than silently exported.
- No archive-content networking, persistence, analytics or HTML rendering in the engine or standalone example.

## Run locally

Use Node.js 22 or newer:

```sh
npm install
npm test
npm run dev
```

Open the local address Vite prints. Choose a `.mbox` file, or use `fixtures/sample.mbox`, which contains fictional sample messages. Select PDFs or all files, optionally remove exact duplicates, then download. The standalone example uses Blob downloads; the hosted tool also supports direct-to-disk exports.

## Use the engine

```js
import { scanMailbox, filterAttachments } from './src/index.js'
import { exportMailbox } from './src/export.js'

// file is a local File/Blob. Run these operations inside a worker in a UI.
const result = await scanMailbox(file, {
  onProgress: ({ bytes, messages, attachments }) => {
    // Render local progress; do not send mailbox metadata to analytics.
  },
})
const rows = filterAttachments(result.attachments, {
  type: 'pdf',
  sender: 'example.com',
  after: '2026-01-01',
  before: '2026-12-31',
  deduplicate: true,
})
const blob = await exportMailbox(file, rows, {
  organization: 'sender-year',
  incomplete: result.partial || result.skipped > 0,
})
```

For large exports, pass `writable` (a WritableStream) and an optional AbortSignal. The caller owns the destination: close it only after successful export; abort it on failure or cancellation. `src/worker.js` demonstrates this with a FileSystemFileHandle obtained after the user chooses a destination.

The inventory stores metadata and source offsets, not decoded attachment bodies. Export reads only the messages needed for the selected files and verifies each decoded attachment's hash again.

## Limits and supported formats

- Standard Google Takeout MBOX/mboxrd archives; CRLF or LF and UTF-8 BOM are accepted. This is not a universal parser for every MBOX variant (for example, unescaped mboxcl bodies), PST or OST.
- Unzip Takeout ZIP/TGZ downloads before choosing the `.mbox`. One archive per scan.
- Individual encoded emails over **64 MiB** are skipped. Maximum **200,000 messages** / **100,000 attachments** per scan. Limits produce a partial-scan notice.
- Blob exports are capped at **250 MiB of selected attachment data** plus ZIP/index overhead. Streaming exports depend on disk space and browser support. These are safety ceilings, not a promise that every device can process files at the ceiling.
- Attached RFC822 messages stay as `.eml`; nested attachments inside them are not recursively extracted. Encrypted messages cannot be decrypted.
- Dates are taken from each email's Date header and normalized to UTC. Invalid or missing dates do not match date filters.
- Signature detection is only a small-inline-image heuristic. Everything is included by default.
- A ZIP is not a full email backup. Retain the MBOX and verify the result before deleting anything elsewhere.

## MIME byte preservation

`postal-mime` decodes MIME headers and structure. Its normal output normalizes line endings in quoted-printable/raw parts and calendar data. `src/mime.js` tracks payload ranges during parsing and restores exact decoded attachment bytes. It also rejects missing multipart terminators and malformed base64.

The adapter deliberately uses the node tree of **postal-mime 3.0.0**, which is pinned. Upgrades must preserve the encoding, binary, calendar, nested-message and malformed-input tests. ZIP writing uses [zip.js](https://github.com/gildas-lormeau/zip.js). Both dependencies have their own licenses.

## Privacy and security

Files are read with Blob slices. The worker never opens email HTML, follows embedded URLs or sends messages to a server. No email metadata is placed in download URLs. Source files are never edited. ZIP paths reject separators/control characters, and names that collide on case-insensitive filesystems receive suffixes. Parser errors exposed by the worker are generic, avoiding accidental disclosure of message contents.

Tests cover chunk boundaries, MIME encodings, byte preservation, duplicate/filter order, path safety, formula escaping, partial scans, ZIP integrity, streaming, cancellation and source verification.

MIT license. Issues and fixes are welcome; use synthetic examples when reporting bugs, never a real mailbox archive.
