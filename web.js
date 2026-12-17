const http = require('http')
const https = require('https')

const Config = require('./config')
const { registerAgent } = require('./lib/agentStats')

// Idle timeout for pooled Solr sockets, unless the agent config sets its own `timeout`.
// HAProxy closes idle client connections after `timeout http-keep-alive` (10s on
// haproxy.theseed.org). Reusing a socket it is closing fails the request with "socket
// hang up", so the API must close idle sockets first. Node's Agent applies `timeout` to a
// socket while it sits in the free pool and destroys it on expiry; an in-flight request
// is not aborted by it (lib/solrjs's armTimeout bounds those). See retryOnStaleSocket in
// lib/solrjs/index.js for the other half.
const SOLR_AGENT_IDLE_TIMEOUT_MS = Number(process.env.SOLR_AGENT_IDLE_TIMEOUT_MS) || 4000

module.exports = {
  SOLR_AGENT_IDLE_TIMEOUT_MS,
  getSolrAgent: function () {
    // Registered for /stats: the main data path's pool, whose queue depth is the
    // number Phase 2 sizes against. See lib/agentStats.js. Observation only.
    const solrAgentConfig = Config.get('solr').agent
    return registerAgent('solr.main', this.getSolrAgentForConfig(solrAgentConfig))
  },
  getSolrShortLiveAgent: function () {
    const solrAgentConfig = Config.get('solr').shortLiveAgent
    return registerAgent('solr.shortLive', this.getSolrAgentForConfig(solrAgentConfig))
  },
  getSolrAgentForConfig: function (cfg) {
    const parsedUrl = new URL(Config.get('solr').url)
    const reqObj = parsedUrl.protocol === 'http:' ? http : https
    return new reqObj.Agent({ timeout: SOLR_AGENT_IDLE_TIMEOUT_MS, ...cfg })
  }
}
