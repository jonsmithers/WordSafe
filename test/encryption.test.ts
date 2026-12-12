import {expect} from 'chai'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import encryption, {DecryptionError, DecryptOptions, FORMAT_VERSION} from '../src/encryption'

const PASSWORD = 'correct horse battery staple'
const TEXT = Buffer.from('Dear diary,\nToday I upgraded my encryption. 🔐\n')

// The pre-v2 encryption code, kept here only to produce fixtures.
const v1Key = (password: string) => crypto.pbkdf2Sync(password, 'salt', 100_000, 24, 'sha512')
const LEGACY_IV = Uint8Array.of(98, 220, 35, 58, 74, 84, 5, 199, 224, 202, 232, 232, 61, 179, 156, 3)
function cbc(plaintext: Buffer, key: Uint8Array, iv: Uint8Array) {
  const cipher = crypto.createCipheriv('aes-192-cbc', key, iv)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

function encryptV1(plaintext: Buffer, password: string, iv: Uint8Array = crypto.randomBytes(16)) {
  const header = zlib.gzipSync(JSON.stringify({sizeOfIv: 16, version: 1}))
  return Buffer.concat([Uint8Array.of(header.length), header, iv, cbc(plaintext, v1Key(password), iv)])
}

function evpBytesToKey(password: string) {
  let derived = Buffer.alloc(0)
  let prev = Buffer.alloc(0)
  while (derived.length < 40) {
    prev = crypto.createHash('md5').update(prev).update(password, 'binary').digest()
    derived = Buffer.concat([derived, prev])
  }

  return [derived.subarray(0, 24), derived.subarray(24, 40)]
}

function splitFrame(data: Buffer) {
  const end = 1 + data[0]
  return {body: data.subarray(end), header: JSON.parse(zlib.gunzipSync(data.subarray(1, end)).toString())}
}

function reframe(header: object, body: Buffer, gzipLevel = 6) {
  const gz = zlib.gzipSync(JSON.stringify(header), {level: gzipLevel})
  return Buffer.concat([Uint8Array.of(gz.length), gz, body])
}

async function expectRejection(promise: Promise<unknown>, pattern = /wrong password|tampered/) {
  try {
    await promise
  } catch (error) {
    expect(error).to.be.instanceOf(DecryptionError)
    expect((error as Error).message).to.match(pattern)
    return
  }

  expect.fail('expected decryption to fail')
}

describe('encryption format v2', () => {
  it('round-trips and reports the current version', async () => {
    const encrypted = await encryption.encrypt(TEXT, PASSWORD)
    const {formatVersion, plaintext} = await encryption.decrypt(encrypted, PASSWORD)
    expect(formatVersion).to.equal(FORMAT_VERSION)
    expect(plaintext.equals(TEXT)).to.equal(true)
  })

  it('round-trips empty text', async () => {
    const {plaintext} = await encryption.decrypt(await encryption.encrypt(Buffer.alloc(0), PASSWORD), PASSWORD)
    expect(plaintext.length).to.equal(0)
  })

  it('writes Argon2id + AES-256-GCM with a fresh salt and nonce each time', async () => {
    const a = splitFrame(await encryption.encrypt(TEXT, PASSWORD)).header
    const b = splitFrame(await encryption.encrypt(TEXT, PASSWORD)).header
    expect(a).to.include({cipher: 'aes-256-gcm', kdf: 'argon2id', version: 2})
    expect(Buffer.from(a.salt, 'base64')).to.have.length(16)
    expect(a.salt).to.not.equal(b.salt)
    expect(a.nonce).to.not.equal(b.nonce)
  })

  it('treats canonically equivalent Unicode passwords as the same', async () => {
    const encrypted = await encryption.encrypt(TEXT, 'café')
    const {plaintext} = await encryption.decrypt(encrypted, 'café')
    expect(plaintext.equals(TEXT)).to.equal(true)
  })

  it('rejects a wrong password', async () => {
    await expectRejection(encryption.decrypt(await encryption.encrypt(TEXT, PASSWORD), 'wrong'))
  })

  it('rejects a modified ciphertext byte or auth tag', async () => {
    const encrypted = await encryption.encrypt(TEXT, PASSWORD)
    for (const offset of [encrypted.length - 20, encrypted.length - 1]) {
      const tampered = Buffer.from(encrypted)
      tampered[offset] ^= 1
      // eslint-disable-next-line no-await-in-loop
      await expectRejection(encryption.decrypt(tampered, PASSWORD))
    }
  })

  it('rejects a truncated file', async () => {
    const encrypted = await encryption.encrypt(TEXT, PASSWORD)
    await expectRejection(encryption.decrypt(encrypted.subarray(0, -1), PASSWORD))
  })

  it('authenticates the header bytes, not just its meaning', async () => {
    const {body, header} = splitFrame(await encryption.encrypt(TEXT, PASSWORD))
    // Same JSON, different gzip bytes: must still fail because the header is AAD.
    await expectRejection(encryption.decrypt(reframe(header, body, 9), PASSWORD))
    await expectRejection(encryption.decrypt(reframe(header, body, 1), PASSWORD))
  })

  it('refuses unsafe KDF settings before running the KDF', async () => {
    const {body, header} = splitFrame(await encryption.encrypt(TEXT, PASSWORD))
    await expectRejection(encryption.decrypt(reframe({...header, memory: 2 ** 30}, body), PASSWORD), /unsafe/)
    await expectRejection(encryption.decrypt(reframe({...header, passes: 0}, body), PASSWORD), /unsafe/)
  })

  it('refuses unknown versions and non-WordSafe data', async () => {
    const {body, header} = splitFrame(await encryption.encrypt(TEXT, PASSWORD))
    await expectRejection(encryption.decrypt(reframe({...header, version: 3}, body), PASSWORD), /Unsupported/)
    await expectRejection(encryption.decrypt(Buffer.from('hello world'), PASSWORD), /legacy-decrypt/)
    await expectRejection(encryption.decrypt(Buffer.alloc(0), PASSWORD), /legacy-decrypt/)
  })
})

describe('reading old formats', () => {
  it('decrypts format v1', async () => {
    const {formatVersion, plaintext} = await encryption.decrypt(encryptV1(TEXT, PASSWORD), PASSWORD)
    expect(formatVersion).to.equal(1)
    expect(plaintext.equals(TEXT)).to.equal(true)
  })

  it('rejects v1 output that is not text', async () => {
    // About 1 in 256 wrong passwords pass the CBC padding check and yield random
    // bytes; the old code opened those and saved them over the file. Random
    // bytes under the right key stand in for that case here.
    const garbage = crypto.randomBytes(64)
    garbage[0] = 0xFF // never valid UTF-8
    await expectRejection(encryption.decrypt(encryptV1(garbage, PASSWORD), PASSWORD))
  })

  it('decrypts --legacy-decrypt files (fixed IV)', async () => {
    const encrypted = cbc(TEXT, v1Key(PASSWORD), LEGACY_IV)
    const {formatVersion, plaintext} = await encryption.decrypt(encrypted, PASSWORD, {legacyDecryption: true})
    expect(formatVersion).to.equal(0)
    expect(plaintext.equals(TEXT)).to.equal(true)
  })

  it('decrypts --legacy-legacy-decrypt files (EVP_BytesToKey)', async () => {
    const [key, iv] = evpBytesToKey(PASSWORD)
    const {plaintext} = await encryption.decrypt(cbc(TEXT, key, iv), PASSWORD, {legacyLegacyDecryption: true})
    expect(plaintext.equals(TEXT)).to.equal(true)
  })

  it('rejects a legacy wrong password', async () => {
    await expectRejection(encryption.decrypt(cbc(TEXT, v1Key(PASSWORD), LEGACY_IV), 'wrong', {legacyDecryption: true}))
  })
})

describe('encryptToFile', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wordsafe-test-'))
  })
  afterEach(() => {
    fs.rmSync(dir, {force: true, recursive: true})
  })

  it('upgrades a v1 file in place, keeping its permissions and leaving no temp files', async () => {
    const file = path.join(dir, 'journal')
    fs.writeFileSync(file, encryptV1(TEXT, PASSWORD), {mode: 0o640})
    const {plaintext} = await encryption.decryptFile(file, PASSWORD)
    await encryption.encryptToFile(plaintext, file, PASSWORD)

    const after = await encryption.decryptFile(file, PASSWORD)
    expect(after.formatVersion).to.equal(FORMAT_VERSION)
    expect(after.plaintext.equals(TEXT)).to.equal(true)
    expect(fs.statSync(file).mode % 0o1000).to.equal(0o640)
    expect(fs.readdirSync(dir)).to.deep.equal(['journal'])
  })

  it('creates new files readable only by the owner', async () => {
    const file = path.join(dir, 'new')
    await encryption.encryptToFile(TEXT, file, PASSWORD)
    expect(fs.statSync(file).mode % 0o1000).to.equal(0o600)
  })

  it('writes through a symlink instead of replacing it', async () => {
    const real = path.join(dir, 'real')
    const link = path.join(dir, 'link')
    fs.writeFileSync(real, encryptV1(TEXT, PASSWORD))
    fs.symlinkSync(real, link)
    await encryption.encryptToFile(TEXT, link, PASSWORD)
    expect(fs.lstatSync(link).isSymbolicLink()).to.equal(true)
    expect((await encryption.decryptFile(real, PASSWORD)).formatVersion).to.equal(FORMAT_VERSION)
  })
})

describe('fixtures made outside this codebase', () => {
  const fixtures = path.join(__dirname, 'fixtures')
  const expected = fs.readFileSync(path.join(fixtures, 'plaintext.txt'))
  const cases: Array<[string, number, DecryptOptions]> = [
    ['legacy-legacy.bin', 0, {legacyLegacyDecryption: true}],
    ['legacy.bin', 0, {legacyDecryption: true}],
    ['v1.bin', 1, {}],
    ['v2.bin', 2, {}],
  ]

  for (const [file, version, opts] of cases) {
    it(`decrypts ${file}`, async () => {
      const {formatVersion, plaintext} = await encryption.decryptFile(path.join(fixtures, file), 'pw', opts)
      expect(formatVersion).to.equal(version)
      expect(plaintext.toString()).to.equal(expected.toString())
    })

    it(`rejects ${file} with the wrong password`, async () => {
      await expectRejection(encryption.decryptFile(path.join(fixtures, file), 'wrong', opts))
    })
  }
})
