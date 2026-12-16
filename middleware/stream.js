
const streamableMediaTypes = [
  'application/json',
  'text/csv',
  'text/tsv',
  'application/dna+fasta',
  'application/protein+fasta',
  'application/sralign+dna+fasta',
  'application/gff',
  'application/cufflinks+gff'
]

// True when checkIfStreaming will turn this 'query' into a 'stream'. Exported because
// DistributedQuery runs BEFORE checkIfStreaming and must classify downloads the same way:
// it sees every download as call_method 'query'.
function willStream (req) {
  if (req.headers && req.headers.accept && streamableMediaTypes.indexOf(req.headers.accept) < 0) {
    return false
  }
  return !!req.isDownload && req.call_method === 'query'
}

module.exports.willStream = willStream

module.exports.checkIfStreaming = function (req, res, next) {
  if (willStream(req)) {
    req.call_method = 'stream'
  }
  next()
}
