#!/usr/bin/env node
const opts = require('commander')
const axios = require('axios')

const DATA_API_URL = 'http://localhost:3001'
const TEST_PERMS = [{
  user: 'devuser2@patricbrc.org',
  permission: 'read'
}, {
  user: 'devuser3@patricbrc.org',
  permission: 'write'
}]

if (require.main === module) {
  opts.option('-t, --token [value]', 'Token for private genome access')
    .option('-g, --genome-ids [value]', 'Genome IDs (comma seperated) to change perms for')
    .option('-e, --endpoint [value]', 'Data API endpoint (i.e., http://localhost:3001)')
    .parse(process.argv)

  if (!opts.genome_ids) {
    console.error(`No genome_ids given!\n`)
    process.exit(1)
  }

  updatePerms(opts.genomeIds.split(','), opts.token)
}

function updatePerms (genomeIDs, token, permissions) {
  genomeIDs = Array.isArray(genomeIDs) ? genomeIDs : [genomeIDs]

  const data = permissions || TEST_PERMS
  const url = (opts.endpoint || DATA_API_URL) + '/permissions/genome/' + genomeIDs.join(',')

  // Shape the resolution like request-promise's resolveWithFullResponse so the
  // specs keep asserting on res.statusCode / res.body; on HTTP errors rethrow
  // with statusCode set, since the specs assert e.statusCode on rejection.
  return axios.post(url, data, {
    headers: {
      'content-type': 'application/json',
      'authorization': token || ''
    }
  }).then(
    res => ({ statusCode: res.status, body: res.data }),
    err => {
      if (err.response) err.statusCode = err.response.status
      throw err
    }
  )
}

module.exports = updatePerms
