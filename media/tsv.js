const { streamWithBackpressure } = require('../util/streamWithBackpressure')
const { downloadFilename } = require('../lib/downloadFilename')

function encapsulateStringArray (listOfVals) {
  return `"${listOfVals.map((val) => (val && typeof val === 'string') ? val.replace(/"/g, "'") : val).join(';')}"`
}

function formatField (data, field) {
  if (data[field] instanceof Array) {
    return encapsulateStringArray(data[field])
  } else if (data[field]) {
    if (typeof data[field] === 'string') {
      return `"${data[field].replace(/"/g, "'")}"`
    } else {
      return data[field]
    }
  } else {
    return ''
  }
}

module.exports = {
  contentType: 'text/tsv',
  serialize: function (req, res, next) {
    let fields = req.fieldSelection
    const header = req.fieldHeader

    if (req.isDownload) {
      res.attachment(downloadFilename(req, '.txt'))
    }

    if (req.call_method === 'stream') {
      Promise.all([res.results]).then(async (vals) => {
        const results = vals[0]
        let localFields = fields

        await streamWithBackpressure(results.stream, res, {
          onHeader: (firstDoc) => {
            if (!localFields) {
              localFields = Object.keys(firstDoc)
            }
            if (header) {
              return header.join('\t') + '\n'
            } else {
              return localFields.join('\t') + '\n'
            }
          },
          transform: (data) => {
            const row = localFields.map((field) => formatField(data, field))
            return row.join('\t') + '\n'
          }
        })
      }).catch((error) => {
        next(new Error(`Unable to receive stream: ${error}`))
      })
    } else if (req.call_method === 'query') {
      if (res.results && res.results.response && res.results.response.docs) {
        if (!fields) {
          fields = Object.keys(res.results.response.docs[0])
        }
        if (header) {
          res.write(header.join('\t') + '\n')
        } else {
          res.write(fields.join('\t') + '\n')
        }
        res.results.response.docs.forEach((data) => {
          const row = fields.map((field) => formatField(data, field))
          res.write(row.join('\t') + '\n')
        })
        res.end()
      }
    } else {
      next(new Error('Unable to serialize request to tsv'))
    }
  }
}
