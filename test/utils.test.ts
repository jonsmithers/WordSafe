import {expect} from 'chai'
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {PassThrough, Readable} from 'node:stream'

import {overwriteWithRandomBytes, prompts, withTempFile} from '../src/utils'

describe('password prompt', () => {
  it('reads a piped password and writes only to the given output', async () => {
    const output = new PassThrough()
    const written: string[] = []
    output.on('data', (chunk: Buffer) => written.push(chunk.toString()))
    const answer = await prompts.password('Password', {input: Readable.from(['s3cret pass\n']), output})
    expect(answer).to.equal('s3cret pass')
    expect(written.join('')).to.contain('Password')
    expect(written.join('')).to.not.contain('s3cret')
  })

})

describe('temp file cleanup', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wordsafe-test-'))
  })
  afterEach(() => {
    fs.rmSync(dir, {force: true, recursive: true})
  })

  it('overwrites a file in place with random bytes of the same length', () => {
    const file = path.join(dir, 'plain')
    const original = Buffer.from('secret journal entry\n'.repeat(10_000)) // spans several chunks
    fs.writeFileSync(file, original)
    const {ino} = fs.statSync(file)
    overwriteWithRandomBytes(file)
    const after = fs.readFileSync(file)
    expect(after.length).to.equal(original.length)
    expect(after.includes('secret')).to.equal(false)
    expect(fs.statSync(file).ino).to.equal(ino)
  })

  it('refuses to follow a symlink', () => {
    const real = path.join(dir, 'real')
    const link = path.join(dir, 'link')
    fs.writeFileSync(real, 'keep me')
    fs.symlinkSync(real, link)
    expect(() => overwriteWithRandomBytes(link)).to.throw()
    expect(fs.readFileSync(real, 'utf8')).to.equal('keep me')
  })

  it('removes the temp file, even a read-only one, and even if the callback throws', async () => {
    let tmpPath = ''
    const failure = new Error('editor failed')
    const result = await withTempFile(async p => {
      tmpPath = p
      fs.writeFileSync(p, 'plaintext')
      fs.chmodSync(p, 0o400)
      throw failure
    }).catch((error: unknown) => error)
    expect(result).to.equal(failure)
    expect(fs.existsSync(tmpPath)).to.equal(false)
  })

  it('removes a symlink left in its place without touching the target', async () => {
    const real = path.join(dir, 'real')
    fs.writeFileSync(real, 'keep me')
    let tmpPath = ''
    await withTempFile(async p => {
      tmpPath = p
      fs.unlinkSync(p)
      fs.symlinkSync(real, p)
    })
    expect(fs.lstatSync(tmpPath, {throwIfNoEntry: false})).to.equal(undefined)
    expect(fs.readFileSync(real, 'utf8')).to.equal('keep me')
  })
})
