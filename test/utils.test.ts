import {expect} from 'chai'
import {PassThrough, Readable} from 'node:stream'

import {prompts} from '../src/utils'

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
