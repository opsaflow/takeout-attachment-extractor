# Google Takeout Attachment Extractor

Extract the attachments in a Gmail MBOX archive into an organized ZIP, processed in your browser.

**[Try it: the free browser tool](https://dioveo.com/tools/google-takeout-attachment-extractor)**. No signup, Gmail authorization or mailbox upload.

Made by Dioveo (https://dioveo.com), which bulk downloads Gmail and Outlook attachments. The extractor is free and needs no account.

This repository contains the local extractor engine and a minimal standalone example. It does not contain the Dioveo application or require a Dioveo account.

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

Open the local address Vite prints. Choose a `.mbox` file, or use `fixtures/sample.mbox`, which contains fictional sample messages. Choose a file type (the example offers PDFs, Photos and Documents, or no type filter), optionally remove exact duplicates, then download. The standalone example uses Blob downloads; the hosted tool also supports direct-to-disk exports.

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

The inventory stores metadata and source offsets, not decoded attachment bodies. Export re-parses only the messages needed for the selected files and verifies the hash of the decoded attachment again.

## How it works

1. **Streaming MBOX parse.** `messageRanges()` in `src/index.js` slices the file into 1 MiB Blob chunks and scans bytes, not decoded text, for `From ` envelope lines. Only the first 1024 characters of a line are kept, so long base64 lines do not grow memory.
2. **Message split.** The same function yields a byte range per email. `unescapeMbox()` in `src/index.js` removes one level of mboxrd `>From ` quoting from a message, and `readMessage()` slices the message out of the file and rejects it above the size limit.
3. **MIME parse.** `readMessage()` parses the message with `ArchiveMime` in `src/mime.js`, a subclass of postal-mime that records payload ranges, validates multipart terminators, base64 and quoted-printable, and restores the original attachment bytes (see "MIME byte preservation").
4. **Filters.** `filterAttachments()` in `src/index.js` applies file type, sender, filename or subject text, inclusive UTC date bounds and the optional small-inline-image heuristic.
5. **Exact deduplication.** `scanMailbox()` stores a SHA-256 hash with the attachment row (`contentHash()` in `src/index.js`). `filterAttachments()` with `deduplicate: true` keeps the first row for a hash within the filtered set.
6. **ZIP writing.** `exportMailbox()` in `src/export.js` parses the needed messages again, compares the hash of the decoded attachment with its scan-time hash, and writes it with zip.js. Entries are stored without compression (`level: 0`). Paths come from `exportPaths()` and `safeName()` in `src/index.js`. The output goes to a Blob, or to a `WritableStream` you pass in.
7. **Email index.** `attachmentCsv()` in `src/index.js` builds `attachment-index.csv` (columns: File in ZIP, Original filename, Sender, Email date (UTC), Subject, Bytes, SHA-256), which `exportMailbox()` adds to the ZIP next to a `README.txt`.

## Limits and supported formats

The numeric limits are constants in `src/index.js`.

- **Email size:** encoded emails over **64 MiB** (`MAX_MESSAGE_BYTES`) are skipped with a warning, and the scan continues with the next email.
- **Counts:** **200,000 emails** (`MAX_MESSAGES`) and **100,000 attachments** (`MAX_ATTACHMENTS`) per scan. Reaching either limit ends the scan early, marks it partial. With `incomplete: true`, as `src/worker.js` passes it, `exportMailbox()` adds a notice to the ZIP's `README.txt` (`src/export.js`). The scan keeps up to 50 warnings.
- **ZIP size, in memory:** **250 MiB** of selected attachment data (`MEMORY_EXPORT_BYTES`, enforced in `exportMailbox()` in `src/export.js`), plus ZIP and index overhead.
- **ZIP size, streaming to disk:** needs `showSaveFilePicker`, available in desktop Chrome and Edge. The size then depends on free disk space and the browser.
- These are safety ceilings, not a promise that a given device can process files at the ceiling.
- Standard Google Takeout MBOX/mboxrd archives; CRLF or LF and a UTF-8 BOM are accepted. Other MBOX variants (for example mboxcl bodies without From-line escaping), PST and OST files are not supported.
- Unzip Takeout ZIP/TGZ downloads before choosing the `.mbox`. One archive per scan.
- Attached RFC822 messages stay as `.eml`; nested attachments inside them are not recursively extracted. Encrypted messages cannot be decrypted.
- Dates are taken from the email's Date header and normalized to UTC. Invalid or missing dates do not match date filters.
- Signature detection is a heuristic: images under 100 KiB that are inline or referenced by the message body (`likelySignature` in `src/index.js`). It only applies when you turn the filter on (`hideSignatures`, default off).
- A ZIP is not a full email backup. Retain the MBOX and verify the result before deleting anything elsewhere.

## Browser support

Derived from the feature checks in the code, not from a browser test matrix. No browser versions are claimed.

| Capability | Feature check in the code | Browsers the code names | Without it |
| --- | --- | --- | --- |
| Scan, filter and Blob ZIP download (up to 250 MiB selected) | Module Web Worker: `new Worker(url, { type: 'module' })` with an `onerror` handler in `example.js`; the hosted page wraps worker creation in a try/catch | Chrome, Edge, Firefox and Safari (current versions), from the hosted page's start-up error message | The page reports that the browser could not start the extractor |
| Save the ZIP directly to disk (larger exports) | `typeof window.showSaveFilePicker === 'function'` on the hosted page; `handle.createWritable()` in `src/worker.js` | Desktop Chrome and Edge, from the size-limit message in `src/export.js` | Blob download, capped at 250 MiB of selected attachments (`MEMORY_EXPORT_BYTES`) |

The hosted page is part of the Dioveo application and is not in this repository.

## MIME byte preservation

`postal-mime` decodes MIME headers and structure. Its normal output normalizes calendar attachments and accepts lax base64. `src/mime.js` tracks payload ranges while postal-mime parses, then validates and restores the exact decoded attachment bytes. It rejects missing multipart terminators, malformed base64, invalid quoted-printable and unsupported transfer encodings.

The adapter deliberately uses the node tree of **postal-mime 4.0.8**, which is pinned. Upgrades must preserve the encoding, binary, calendar, nested-message and malformed-input tests. ZIP writing uses [zip.js](https://github.com/gildas-lormeau/zip.js). Both dependencies have their own licenses.

## Privacy

- **The library makes no network calls.** Check it yourself from the repository root. This prints nothing:

  ```sh
  grep -rnE "fetch|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts" src example.js
  ```

  The imports in `src/` are this repository's own files, `postal-mime` and `@zip.js/zip.js` (list them with `grep -rn "from '" src`). The only URL in `src/` is the hosted tool's address, written as text into the generated `README.txt`; the code does not request it.
- **The mailbox file is processed in the browser and is not uploaded.** The engine slices the local file with Blob APIs (`src/worker.js` runs it in a Web Worker) and contains no code that sends it anywhere.
- **The hosted page** at https://dioveo.com/tools/google-takeout-attachment-extractor sends a Google Analytics event named `takeout_extractor` whose only custom parameter is an action name (`scan_started`, `scan_completed`, `export_completed`, or `product_clicked` when the Dioveo link is clicked). It is sent only after you accept analytics cookies. It carries no file names, senders, subjects, counts or sizes. Like other events on dioveo.com, it also carries the page address, referrer and campaign labels. As on the rest of dioveo.com, the page also records a page view and, if you click its Dioveo sign-in button, a `cta_clicked` event, again only after you accept. The hosted page is not in this repository, so you can confirm this in your browser's network tab.
- Source files are only sliced; nothing in `src/` writes to them. The engine does not render email HTML or follow URLs found in messages, and `example.js` writes text with `textContent`. No email metadata is placed in download URLs.
- ZIP paths replace separators, control characters and Windows-reserved characters with `_`, and names that collide when compared case-insensitively receive a numeric suffix (`safeName()` and `exportPaths()` in `src/index.js`).
- Errors the worker sends to the page are fixed messages, not parser exceptions that could quote email content (`src/worker.js`).

## Tests

`npm test` covers chunk boundaries, MIME encodings, byte preservation, duplicate/filter order, path safety, formula escaping, partial scans, ZIP integrity, streaming, cancellation and source verification.

MIT license. Issues and fixes are welcome; use synthetic examples when reporting bugs, not a real mailbox archive.
