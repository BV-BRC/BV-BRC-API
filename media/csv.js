const { streamWithBackpressure } = require('../util/streamWithBackpressure')
const { downloadFilename } = require('../lib/downloadFilename')
const { prepareColumns, columnsFor } = require('../lib/tabularColumns')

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
  contentType: 'text/csv',
  serialize: function (req, res, next) {
    let fields
    const header = req.fieldHeader

    if (req.isDownload) {
      res.attachment(downloadFilename(req, '.csv'))
    }

    // Without select(), the columns come from the schema (lib/tabularColumns.js), not the
    // first row, so a field the first row lacks is not dropped from every row.
    const ready = prepareColumns(req)

    if (req.call_method === 'stream') {
      Promise.all([res.results, ready]).then(async (vals) => {
        const results = vals[0]
        let localFields

        await streamWithBackpressure(results.stream, res, {
          onHeader: (firstDoc) => {
            localFields = columnsFor(req, firstDoc)
            if (header) {
              return header.join(',') + '\n'
            } else {
              return localFields.join(',') + '\n'
            }
          },
          transform: (data) => {
            const row = localFields.map((field) => formatField(data, field))
            return row.join(',') + '\n'
          }
        })
      }).catch((error) => {
        next(new Error(`Unable to receive stream: ${error}`))
      })
    } else if (req.call_method === 'query') {
      if (res.results && res.results.response && res.results.response.docs) {
        ready.then(() => {
          fields = columnsFor(req, res.results.response.docs[0])
          if (header) {
            res.write(header.join(',') + '\n')
          } else {
            res.write(fields.join(',') + '\n')
          }
          res.results.response.docs.forEach((data) => {
            const row = fields.map((field) => formatField(data, field))
            res.write(row.join(',') + '\n')
          })
          res.end()
        }).catch(next)
      }
    } else {
      next(new Error('Unable to serialize request to csv'))
    }
  }
}
