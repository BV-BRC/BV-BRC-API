#!/usr/bin/env node
/**
 * Lint every workflow `run:` script. Two checks:
 *
 * 1. `bash -n` (adapted from BV-BRC-Web's check-workflow-shell.js). The release and
 *    hotfix workflows are dispatched by hand a few times a year and nothing runs them
 *    on a pull request, so a shell syntax error otherwise surfaces on the day they are
 *    needed. The website lost a hotfix workflow that way: an apostrophe inside a
 *    single-quoted `node -e '...'` closed the quote, and the step could never have run.
 *
 * 2. No `${{ ... }}` expression inside a `run:` script. Actions substitutes the text
 *    BEFORE bash parses it, so an input such as a release message containing `"`, a
 *    backtick or `$(...)` breaks the step or runs as code. Pass values through `env:`
 *    and reference "$VAR" instead. (BV-BRC-Web's release.yml interpolates
 *    `${{ inputs.release_message }}` this way.)
 *
 * Deliberately a line scanner rather than a YAML parse: this runs before `npm ci`, so it
 * has no dependencies.
 *
 * Usage: node .github/scripts/check-workflows.js [workflows-dir]
 */

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const dir = process.argv[2] || path.join(__dirname, '..', 'workflows')

/** @returns {{line: number, body: string}[]} run scripts: block scalars and one-liners */
function extractRunBlocks (text) {
  const lines = text.split('\n')
  const blocks = []
  let current = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (current) {
      const indent = line.match(/^\s*/)[0].length
      if (line.trim() === '' || indent > current.indent) {
        current.lines.push(line.slice(Math.min(indent, current.indent + 2)))
        continue
      }
      blocks.push({ line: current.line, body: current.lines.join('\n') })
      current = null
    }

    const block = line.match(/^(\s*)(?:-\s+)?run:\s*[|>][-+]?\s*$/)
    if (block) {
      current = { indent: block[1].length, lines: [], line: i + 1 }
      continue
    }
    const single = line.match(/^\s*(?:-\s+)?run:\s+(\S.*)$/)
    if (single) {
      let body = single[1].trim()
      const q = body[0]
      if ((q === '"' || q === "'") && body.endsWith(q)) body = body.slice(1, -1)
      blocks.push({ line: i + 1, body })
    }
  }
  if (current) blocks.push({ line: current.line, body: current.lines.join('\n') })
  return blocks
}

function checkFile (file, text) {
  const problems = []
  for (const block of extractRunBlocks(text)) {
    const where = `${file}:${block.line}`
    const exprs = block.body.match(/\$\{\{[^}]*\}\}/g)
    if (exprs) {
      problems.push(`${where}: \${{ }} inside a run script (${[...new Set(exprs)].join(', ')}); pass it through env: and use "$VAR"`)
    }
    // Substitute so bash -n does not trip over the expression syntax itself.
    const script = block.body.replace(/\$\{\{[^}]*\}\}/g, 'ACTIONS_EXPR')
    try {
      execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      problems.push(`${where}: shell syntax error\n${String(err.stderr).trim().replace(/^/gm, '    ')}`)
    }
  }
  return problems
}

function main () {
  if (!fs.existsSync(dir)) {
    console.log(`No workflows directory at ${dir}; nothing to check.`)
    return 0
  }
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()
  const problems = []
  for (const f of files) problems.push(...checkFile(f, fs.readFileSync(path.join(dir, f), 'utf8')))
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`)
    console.error(`\n${problems.length} problem(s) in workflow run scripts.`)
    return 1
  }
  console.log(`${files.length} workflow file(s): every run script parses and takes no \${{ }} expressions.`)
  return 0
}

if (require.main === module) process.exit(main())

module.exports = { extractRunBlocks, checkFile }
