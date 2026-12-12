import {expect} from 'chai'
import {cli} from 'cli-ux'
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import Edit from '../src/commands/edit'
import Init from '../src/commands/init'
import Push from '../src/commands/push'
import Read from '../src/commands/read'
import Upgrade from '../src/commands/upgrade'
import encryption from '../src/encryption'

const ROOT = path.resolve(__dirname, '..')
const FIXTURES = path.join(__dirname, 'fixtures')
const FIXTURE_TEXT = fs.readFileSync(path.join(FIXTURES, 'plaintext.txt'), 'utf8')
const TODAY = new Date().toDateString()

let dir: string

/** A stub editor: a shell script that logs the temp path it was given, then runs body. */
function editor(name: string, body: string): string {
  const script = path.join(dir, `${name}.sh`)
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> "${dir}/opened"\n${body}\n`, {mode: 0o755})
  return `--editor=${script}`
}

const appendingEditor = () => editor('append', 'printf \'typed in editor\\n\' >> "$1"')
// cat into a fresh file: cp would copy read's read-only mode onto `seen`
const capturingEditor = () => editor('capture', `rm -f "${dir}/seen"; cat "$1" > "${dir}/seen"`)
const abortingEditor = () => editor('abort', 'printf \'should not be saved\\n\' >> "$1"; exit 1')

const opened = () => (fs.existsSync(path.join(dir, 'opened')) ? fs.readFileSync(path.join(dir, 'opened'), 'utf8').trim().split('\n') : [])
const seen = () => fs.readFileSync(path.join(dir, 'seen'), 'utf8')

/**
 * Run a command in-process, answering password prompts from `passwords` and
 * capturing what it writes to stdout and stderr. Fails if it prompts more
 * often than expected.
 */
async function run(Cmd: {run(argv: string[], root: string): Promise<unknown>}, argv: string[], passwords: string[] = []) {
  const answers = [...passwords]
  const output: string[] = []
  const prompt = Object.getOwnPropertyDescriptor(cli, 'prompt')!
  const {error} = console
  const {write} = process.stdout
  Object.defineProperty(cli, 'prompt', {
    configurable: true,
    get: () => async () => {
      if (answers.length === 0) throw new Error('unexpected password prompt')
      return answers.shift()
    },
  })
  console.error = (...args: unknown[]) => output.push(args.join(' '))
  process.stdout.write = ((chunk: string) => {
    output.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    await Cmd.run(argv, ROOT)
  } finally {
    Object.defineProperty(cli, 'prompt', prompt)
    console.error = error
    process.stdout.write = write
  }

  expect(answers, 'unused password answers').to.deep.equal([])
  return output.join('\n')
}

async function expectFailure(promise: Promise<unknown>, pattern: RegExp) {
  try {
    await promise
  } catch (error) {
    expect((error as Error).message).to.match(pattern)
    return
  }

  expect.fail('expected the command to fail')
}

function fixture(name: string) {
  const file = path.join(dir, name)
  fs.copyFileSync(path.join(FIXTURES, name), file)
  return file
}

const decrypt = (file: string, password = 'pw') => encryption.decryptFile(file, password)

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wordsafe-cmd-')))
})
afterEach(() => {
  fs.rmSync(dir, {force: true, recursive: true})
})

/** Every temp file the editor saw has been removed. */
function expectTempFilesRemoved() {
  expect(opened()).to.not.be.empty
  for (const tmp of opened()) expect(fs.existsSync(tmp), tmp).to.equal(false)
}

describe('init', () => {
  it('creates a v2 file with the welcome text', async () => {
    const file = path.join(dir, 'new')
    await run(Init, [file], ['pw', 'pw'])
    const {formatVersion, plaintext} = await decrypt(file)
    expect(formatVersion).to.equal(2)
    expect(plaintext.toString()).to.contain('Welcome')
  })

  it('refuses to overwrite an existing file, before asking for a password', async () => {
    const file = fixture('v2.bin')
    const before = fs.readFileSync(file)
    await expectFailure(run(Init, [file]), /already exists/)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })

  it('creates nothing when the confirmation does not match', async () => {
    const file = path.join(dir, 'new')
    await expectFailure(run(Init, [file], ['pw', 'typo']), /do not match/)
    expect(fs.existsSync(file)).to.equal(false)
  })
})

describe('read', () => {
  it('shows the text without changing the file, and removes the temp file', async () => {
    const file = fixture('v2.bin')
    const before = fs.readFileSync(file)
    await run(Read, [file, capturingEditor()], ['pw'])
    expect(seen()).to.equal(FIXTURE_TEXT)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
    expectTempFilesRemoved()
  })

  it('reads a v1 file, suggests upgrading, and leaves it as v1', async () => {
    const file = fixture('v1.bin')
    const before = fs.readFileSync(file)
    const output = await run(Read, [file, capturingEditor()], ['pw'])
    expect(seen()).to.equal(FIXTURE_TEXT)
    expect(output).to.match(/wordsafe upgrade/)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })

  it('reads legacy files with their flags', async () => {
    await run(Read, [fixture('legacy.bin'), '--legacy-decrypt', capturingEditor()], ['pw'])
    expect(seen()).to.equal(FIXTURE_TEXT)
    await run(Read, [fixture('legacy-legacy.bin'), '--legacy-legacy-decrypt', capturingEditor()], ['pw'])
    expect(seen()).to.equal(FIXTURE_TEXT)
  })

  it('removes the read-only temp file even when the editor exits with an error', async () => {
    await expectFailure(run(Read, [fixture('v2.bin'), editor('fail', 'exit 1')], ['pw']), /Editor exited with status 1/)
    expectTempFilesRemoved()
  })

  it('does not open the editor for a wrong password', async () => {
    await expectFailure(run(Read, [fixture('v2.bin'), capturingEditor()], ['wrong']), /wrong password/)
    expect(opened()).to.deep.equal([])
  })
})

describe('edit', () => {
  it('saves the editor changes and removes the temp file', async () => {
    const file = fixture('v2.bin')
    await run(Edit, [file, appendingEditor()], ['pw'])
    expect((await decrypt(file)).plaintext.toString()).to.equal(FIXTURE_TEXT + 'typed in editor\n')
    expectTempFilesRemoved()
  })

  it('upgrades a v1 file when saving it', async () => {
    const file = fixture('v1.bin')
    const output = await run(Edit, [file, appendingEditor()], ['pw'])
    const {formatVersion, plaintext} = await decrypt(file)
    expect(formatVersion).to.equal(2)
    expect(plaintext.toString()).to.equal(FIXTURE_TEXT + 'typed in editor\n')
    expect(output).to.match(/Upgraded/)
  })

  it('appends the date with --append-date', async () => {
    const file = fixture('v2.bin')
    await run(Edit, [file, '--append-date', capturingEditor()], ['pw'])
    expect(seen()).to.contain(TODAY)
    expect((await decrypt(file)).plaintext.toString()).to.contain(TODAY)
  })

  it('saves nothing when the editor exits with an error', async () => {
    const file = fixture('v2.bin')
    const before = fs.readFileSync(file)
    await expectFailure(run(Edit, [file, abortingEditor()], ['pw']), /nothing was saved/)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
    expectTempFilesRemoved()
  })

  it('does not open the editor or touch the file for a wrong password', async () => {
    const file = fixture('v1.bin')
    const before = fs.readFileSync(file)
    await expectFailure(run(Edit, [file, appendingEditor()], ['wrong']), /wrong password/)
    expect(opened()).to.deep.equal([])
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })
})

describe('push', () => {
  it('appends what was typed to the end of the file', async () => {
    const file = fixture('v2.bin')
    await run(Push, [file, appendingEditor()], ['pw'])
    expect((await decrypt(file)).plaintext.toString()).to.equal(FIXTURE_TEXT + 'typed in editor\n')
    expectTempFilesRemoved()
  })

  it('opens an empty editor, without the existing text', async () => {
    await run(Push, [fixture('v2.bin'), capturingEditor()], ['pw'])
    expect(seen()).to.equal('')
  })

  it('puts the date before the new text with --prepend-date', async () => {
    const file = fixture('v2.bin')
    await run(Push, [file, '--prepend-date', appendingEditor()], ['pw'])
    const text = (await decrypt(file)).plaintext.toString()
    expect(text.startsWith(FIXTURE_TEXT)).to.equal(true)
    expect(text.indexOf(TODAY)).to.be.lessThan(text.indexOf('typed in editor'))
  })

  it('shows the date in the editor with --prepend-date-visibly', async () => {
    await run(Push, [fixture('v2.bin'), '--prepend-date-visibly', capturingEditor()], ['pw'])
    expect(seen()).to.contain(TODAY)
  })

  it('upgrades a v1 file when saving it', async () => {
    const file = fixture('v1.bin')
    await run(Push, [file, appendingEditor()], ['pw'])
    expect((await decrypt(file)).formatVersion).to.equal(2)
  })

  it('saves nothing when the editor exits with an error', async () => {
    const file = fixture('v2.bin')
    const before = fs.readFileSync(file)
    await expectFailure(run(Push, [file, abortingEditor()], ['pw']), /nothing was saved/)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })

  it('checks the password before opening the editor', async () => {
    await expectFailure(run(Push, [fixture('v2.bin'), appendingEditor()], ['wrong']), /wrong password/)
    expect(opened()).to.deep.equal([])
  })
})

describe('upgrade', () => {
  it('converts a v1 file to v2 and then has nothing to do', async () => {
    const file = fixture('v1.bin')
    expect(await run(Upgrade, [file], ['pw'])).to.match(/Upgraded/)
    const {formatVersion, plaintext} = await decrypt(file)
    expect(formatVersion).to.equal(2)
    expect(plaintext.toString()).to.equal(FIXTURE_TEXT)

    const after = fs.readFileSync(file)
    expect(await run(Upgrade, [file], ['pw'])).to.match(/Nothing to do/)
    expect(fs.readFileSync(file).equals(after)).to.equal(true)
  })

  it('converts legacy files with their flags', async () => {
    for (const [name, flag] of [['legacy.bin', '--legacy-decrypt'], ['legacy-legacy.bin', '--legacy-legacy-decrypt']]) {
      const file = fixture(name)
      // eslint-disable-next-line no-await-in-loop
      await run(Upgrade, [file, flag], ['pw'])
      // eslint-disable-next-line no-await-in-loop
      expect((await decrypt(file)).plaintext.toString()).to.equal(FIXTURE_TEXT)
    }
  })

  it('leaves the file alone for a wrong password', async () => {
    const file = fixture('v1.bin')
    const before = fs.readFileSync(file)
    await expectFailure(run(Upgrade, [file], ['wrong']), /wrong password/)
    expect(fs.readFileSync(file).equals(before)).to.equal(true)
  })
})
