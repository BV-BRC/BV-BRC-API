/**
 * Download filenames: honour a client-chosen name (`http_filename`) safely.
 *
 * Every serializer used to hardcode `res.attachment('BVBRC_<collection>.<ext>')`. The
 * website's download dialog now lets the user name the file, and sends the full name,
 * extension included (e.g. `my_proteins.faa`), as `http_filename`. middleware/http-params.js
 * captures it into `req.downloadFilename`; serializers call `downloadFilename()` here.
 *
 * The client's name wins, INCLUDING its extension, when that extension is one this
 * format legitimately uses. The dialog shows the user `.tsv`/`.faa`/`.fna`, so saving
 * `.txt`/`.fasta` instead would contradict what they were shown.
 *
 * An extension outside the format's allowlist is NOT kept as the final extension: the
 * server's extension is appended (`notes.exe` -> `notes.exe.txt`). That is the defence
 * against reflected file download. Someone who can get a victim to follow a link controls both
 * the saved filename and, through the query, part of the body; without the allowlist
 * `http_filename=setup.bat` would save attacker-influenced text as a runnable file.
 *
 * Sanitisation mirrors the website's `DownloadFormats.sanitizeBaseName` (the server must
 * not rely on the client having done it), and additionally strips Unicode format
 * characters such as U+202E RIGHT-TO-LEFT OVERRIDE, which can make `txt.exe` display as
 * `exe.txt`. Header encoding itself is express's job: `res.attachment` goes through
 * the `content-disposition` module, which quotes the name and adds an RFC 5987
 * `filename*` for non-ASCII, so CR/LF and quotes cannot break the header.
 */

const path = require('path')

// Extensions each serializer's output may legitimately carry, keyed by the serializer's
// default extension. Covers what the website's DownloadFormats emits plus common synonyms.
const ALLOWED_EXTENSIONS = Object.freeze({
  '.txt': ['.txt', '.tsv', '.tab'],
  '.csv': ['.csv'],
  '.xlsx': ['.xlsx'],
  '.fasta': ['.fasta', '.fa', '.fas', '.fsa', '.faa', '.fna', '.ffn', '.frn', '.mpfa'],
  '.ndjson': ['.ndjson', '.jsonl', '.json'],
  '.gbk': ['.gbk', '.gb', '.gbff', '.genbank'],
  '.gff': ['.gff', '.gff3']
})

const MAX_BASE_LENGTH = 100

/**
 * Clean a client-supplied name. Returns '' when nothing usable is left.
 *
 * @param {*} name
 * @returns {string}
 */
function sanitizeFilename (name) {
  if (name === undefined || name === null) return ''
  return String(name)
    .replace(/\p{Cf}/gu, '') // bidi overrides, zero-width chars
    // Path separators become '_' like the other reserved characters, matching the
    // website's sanitizeBaseName: `results/run1/x` -> `results_run1_x`. A path can never
    // choose a location anyway (browsers strip directory parts); flattening keeps what
    // the person typed instead of silently dropping all but the last segment.
    .replace(/[\p{Cc}\\/:*?"<>|%&=;,`$]/gu, '_') // control chars, separators, shell/URL/header-hostile
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '') // no leading dots (hidden files), no trailing dots/spaces
}

/**
 * The attachment filename for a download.
 *
 * @param {Object} req - needs call_collection; reads req.downloadFilename
 * @param {string} defaultExt - the serializer's own extension, e.g. '.txt'
 * @returns {string}
 */
function downloadFilename (req, defaultExt) {
  const fallback = `BVBRC_${req.call_collection}${defaultExt}`
  const cleaned = sanitizeFilename(req.downloadFilename)
  if (!cleaned) return fallback

  const allowed = ALLOWED_EXTENSIONS[defaultExt] || [defaultExt]
  const ext = path.extname(cleaned)
  let base = cleaned
  let finalExt = defaultExt
  if (ext && allowed.includes(ext.toLowerCase())) {
    base = cleaned.slice(0, -ext.length)
    finalExt = ext
  }
  base = base.slice(0, MAX_BASE_LENGTH).replace(/[\s.]+$/, '')
  if (!base) return fallback
  return base + finalExt
}

module.exports = { downloadFilename, sanitizeFilename, ALLOWED_EXTENSIONS }
