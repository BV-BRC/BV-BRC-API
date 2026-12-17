/* eslint-disable no-template-curly-in-string -- these strings are literal GitHub ${{ }} expressions */
const assert = require('chai').assert
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { extractRunBlocks, checkFile } = require('../../.github/scripts/check-workflows')

const SCRIPT = path.join(__dirname, '..', '..', '.github', 'scripts', 'check-workflows.js')

describe('.github/scripts/check-workflows.js', function () {
  it('finds block-scalar and single-line run scripts', function () {
    const blocks = extractRunBlocks([
      'jobs:',
      '  a:',
      '    steps:',
      '      - name: one',
      '        run: |',
      '          echo one',
      '          echo two',
      '      - run: echo three',
      '      - name: four',
      '        run: "echo four"'
    ].join('\n'))
    assert.deepEqual(blocks.map(b => b.body), ['echo one\necho two', 'echo three', 'echo four'])
  })

  it('accepts values passed through env', function () {
    const yml = [
      '      - name: ok',
      '        env:',
      '          MSG: ${{ inputs.release_message }}',
      '        run: |',
      '          echo "$MSG"'
    ].join('\n')
    assert.deepEqual(checkFile('ok.yml', yml), [])
  })

  it('rejects ${{ }} inside a run script (the BV-BRC-Web release.yml shape)', function () {
    const yml = [
      '      - name: bad',
      '        run: |',
      '          git commit -m "Release ${{ inputs.release_message }}"'
    ].join('\n')
    const problems = checkFile('bad.yml', yml)
    assert.lengthOf(problems, 1)
    assert.include(problems[0], 'inputs.release_message')
    assert.include(problems[0], 'env:')
  })

  it('rejects ${{ }} in a single-line run too', function () {
    assert.lengthOf(checkFile('bad.yml', '      - run: echo ${{ github.event.pull_request.title }}'), 1)
  })

  it('catches the apostrophe-inside-single-quotes syntax error', function () {
    const yml = [
      '      - name: broken',
      '        run: |',
      "          V=$(node -e '",
      "            console.error(\"alpha's next release\")",
      "          ')"
    ].join('\n')
    const problems = checkFile('broken.yml', yml)
    assert.lengthOf(problems, 1)
    assert.include(problems[0], 'shell syntax error')
  })

  it('exits non-zero on a bad directory and zero on a good one', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'))
    try {
      fs.writeFileSync(path.join(dir, 'good.yml'), '      - run: echo fine\n')
      execFileSync('node', [SCRIPT, dir], { stdio: 'pipe' })
      fs.writeFileSync(path.join(dir, 'bad.yml'), '      - run: echo ${{ inputs.x }}\n')
      assert.throws(() => execFileSync('node', [SCRIPT, dir], { stdio: 'pipe' }))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes on this repository', function () {
    execFileSync('node', [SCRIPT], { stdio: 'pipe' })
  })
})
