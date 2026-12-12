/*
 * WordSafe file formats
 *
 * Every non-legacy file starts with a framed header:
 *
 *   [1 byte: N] [N bytes: gzipped JSON header] [body...]
 *
 * Format v2 (current)
 *   header: {version: 2, cipher: 'aes-256-gcm', kdf: 'argon2id',
 *            memory, passes, parallelism, salt, nonce}   (salt/nonce base64)
 *   body:   [AES-256-GCM ciphertext] [16-byte auth tag]
 *   key:    Argon2id(NFC(password), salt) with the parameters in the header
 *   AAD:    the whole framed header (length byte + gzipped JSON), so any
 *           change to the header or the body makes decryption fail.
 *
 * Format v1 (read-only, upgraded on next save)
 *   header: {version: 1, sizeOfIv}
 *   body:   [IV] [AES-192-CBC ciphertext]
 *   key:    PBKDF2-SHA512(password, 'salt', 100k iterations)
 *
 * Legacy formats (read-only, no header; selected with --legacy-decrypt and
 * --legacy-legacy-decrypt)
 *   legacy:        AES-192-CBC, v1 key, fixed IV
 *   legacy-legacy: AES-192-CBC, key and IV from OpenSSL EVP_BytesToKey (MD5)
 *
 * Decryption works on the whole file in memory and nothing is returned until
 * the auth tag has been checked, so a wrong password or a tampered file can
 * never reach the editor and then be saved back over the original.
 */
import {Buffer} from 'node:buffer'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const FORMAT_VERSION = 2

export type DecryptOptions = {
  legacyDecryption?: boolean;
  legacyLegacyDecryption?: boolean;
}

export type DecryptResult = {
  /** 0 for the headerless legacy formats, otherwise the header's version. */
  formatVersion: number;
  plaintext: Buffer;
}

/** A parsed header from a file: untrusted until each field is checked. */
type UntrustedHeader = Record<string, unknown>

type HeaderV2 = {
  cipher: 'aes-256-gcm';
  kdf: 'argon2id';
  memory: number;
  nonce: string;
  parallelism: number;
  passes: number;
  salt: string;
  version: 2;
}

type Argon2Params = {
  memory: number; // KiB
  parallelism: number;
  passes: number;
}

// RFC 9106 §4, second recommended option (64 MiB, 3 passes, 4 lanes).
const ARGON2_DEFAULTS: Argon2Params = {memory: 64 * 1024, parallelism: 4, passes: 3}
// Upper bounds applied to a header before running the KDF, so a crafted file
// can't make WordSafe allocate unbounded memory or spin forever.
const ARGON2_LIMITS: Argon2Params = {memory: 1024 * 1024, parallelism: 64, passes: 64}

const KEY_BYTES = 32
const SALT_BYTES = 16
const NONCE_BYTES = 12
const TAG_BYTES = 16

const BAD_PASSWORD = 'Failed to decrypt: wrong password, or the file is damaged or has been tampered with.'

export class DecryptionError extends Error {}

const encryption = {
  async decrypt(data: Buffer, password: string, opts: DecryptOptions = {}): Promise<DecryptResult> {
    if (opts.legacyDecryption === true || opts.legacyLegacyDecryption === true) {
      return {formatVersion: 0, plaintext: decryptLegacy(data, password, opts)}
    }

    const {body, header, headerBytes} = parseFrame(data)
    switch (header.version) {
    case 1: {
      return {formatVersion: 1, plaintext: decryptV1(header, body, password)}
    }

    case 2: {
      return {formatVersion: 2, plaintext: await decryptV2(header, headerBytes, body, password)}
    }

    default: {
      throw new DecryptionError(`Unsupported WordSafe format version ${String(header.version)}. Upgrade WordSafe to read this file.`)
    }
    }
  },

  async decryptFile(encryptedPath: string, password: string, opts: DecryptOptions = {}): Promise<DecryptResult> {
    return encryption.decrypt(await fs.promises.readFile(encryptedPath), password, opts)
  },

  async encrypt(plaintext: Buffer, password: string): Promise<Buffer> {
    const salt = crypto.randomBytes(SALT_BYTES)
    const nonce = crypto.randomBytes(NONCE_BYTES)
    const header: HeaderV2 = {
      cipher: 'aes-256-gcm',
      kdf: 'argon2id',
      ...ARGON2_DEFAULTS,
      nonce: nonce.toString('base64'),
      salt: salt.toString('base64'),
      version: 2,
    }
    const headerBytes = frameHeader(header)

    const key = await deriveKeyV2(password, salt, header)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES})
    cipher.setAAD(headerBytes)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return Buffer.concat([headerBytes, ciphertext, cipher.getAuthTag()])
  },

  /**
   * Encrypt and replace encryptedPath atomically. The new ciphertext is
   * decrypted again and compared before anything is written, and the file is
   * swapped in with a rename, so a crash or a bug can't leave a half-written
   * or unreadable file in place of the old one.
   */
  async encryptToFile(plaintext: Buffer, encryptedPath: string, password: string): Promise<void> {
    const encrypted = await encryption.encrypt(plaintext, password)
    const check = await encryption.decrypt(encrypted, password)
    if (!check.plaintext.equals(plaintext)) {
      throw new Error('Internal error: encrypted output did not decrypt to the original text. Nothing was written.')
    }

    await writeFileAtomic(encryptedPath, encrypted)
  },
}

function parseFrame(data: Buffer): {body: Buffer; header: UntrustedHeader; headerBytes: Buffer} {
  const notWordsafe = 'This does not look like a WordSafe file. If an old version of WordSafe made it, try --legacy-decrypt or --legacy-legacy-decrypt.'
  if (data.length === 0) throw new DecryptionError(notWordsafe)
  const headerEnd = 1 + data[0]
  if (data.length < headerEnd) throw new DecryptionError(notWordsafe)

  let header: unknown
  try {
    header = JSON.parse(zlib.gunzipSync(data.subarray(1, headerEnd)).toString('utf8'))
  } catch {
    throw new DecryptionError(notWordsafe)
  }

  if (typeof header !== 'object' || header === null || Array.isArray(header)) throw new DecryptionError(notWordsafe)
  return {body: data.subarray(headerEnd), header: header as UntrustedHeader, headerBytes: data.subarray(0, headerEnd)}
}

function frameHeader(header: HeaderV2): Buffer {
  const gzipped = zlib.gzipSync(JSON.stringify(header))
  if (gzipped.length > 255) throw new Error('Internal error: header too large')
  return Buffer.concat([Uint8Array.of(gzipped.length), gzipped])
}

async function decryptV2(header: UntrustedHeader, headerBytes: Buffer, body: Buffer, password: string): Promise<Buffer> {
  if (header.cipher !== 'aes-256-gcm' || header.kdf !== 'argon2id') {
    throw new DecryptionError(`Unsupported cipher or key derivation in header (${String(header.cipher)}, ${String(header.kdf)}).`)
  }

  const params = {...ARGON2_DEFAULTS}
  for (const param of ['memory', 'parallelism', 'passes'] as const) {
    const value = header[param]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > ARGON2_LIMITS[param]) {
      throw new DecryptionError(`Invalid or unsafe key-derivation setting in header: ${param}=${String(value)}.`)
    }

    params[param] = value
  }

  if (typeof header.salt !== 'string' || typeof header.nonce !== 'string') throw new DecryptionError(BAD_PASSWORD)
  const salt = Buffer.from(header.salt, 'base64')
  const nonce = Buffer.from(header.nonce, 'base64')
  if (salt.length < SALT_BYTES || nonce.length !== NONCE_BYTES || body.length < TAG_BYTES) {
    throw new DecryptionError(BAD_PASSWORD)
  }

  const key = await deriveKeyV2(password, salt, params)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES})
  decipher.setAAD(headerBytes)
  decipher.setAuthTag(body.subarray(-TAG_BYTES))
  try {
    return Buffer.concat([decipher.update(body.subarray(0, -TAG_BYTES)), decipher.final()])
  } catch {
    throw new DecryptionError(BAD_PASSWORD)
  }
}

async function deriveKeyV2(password: string, salt: Buffer, params: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // crypto.argon2 was a release candidate from Node 24.7.0 and became stable
    // in 24.19.0 and 26.4.0 (nodejs/node#63924), which is why "engines" starts
    // there. eslint-plugin-n's data still lists it as experimental.
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    crypto.argon2('argon2id', {
      memory: params.memory,
      message: Buffer.from(password.normalize('NFC'), 'utf8'),
      nonce: salt,
      parallelism: params.parallelism,
      passes: params.passes,
      tagLength: KEY_BYTES,
    }, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

function decryptV1(header: UntrustedHeader, body: Buffer, password: string): Buffer {
  if (header.sizeOfIv !== 16 || body.length < 16) throw new DecryptionError(BAD_PASSWORD)
  const iv = body.subarray(0, 16)
  return decryptCbc(body.subarray(16), passwordToKeyV1(password), iv)
}

function decryptLegacy(data: Buffer, password: string, opts: DecryptOptions): Buffer {
  const [key, iv] = opts.legacyLegacyDecryption
    ? evpBytesToKey(password, 24, 16)
    : [passwordToKeyV1(password), LEGACY_INITIALIZATION_VECTOR]
  return decryptCbc(data, key, iv)
}

/**
 * The old formats have no integrity check: a wrong password is only caught by
 * a padding error, which about 1 in 256 wrong passwords get past. Those yield
 * random bytes, which are almost never valid UTF-8, so reject anything that
 * isn't text rather than open garbage in an editor and save it over the file.
 */
function decryptCbc(ciphertext: Buffer, key: Uint8Array, iv: Uint8Array): Buffer {
  let plaintext: Buffer
  try {
    const decipher = crypto.createDecipheriv('aes-192-cbc', key, iv)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new DecryptionError(BAD_PASSWORD)
  }

  try {
    new TextDecoder('utf-8', {fatal: true}).decode(plaintext)
  } catch {
    throw new DecryptionError(BAD_PASSWORD)
  }

  return plaintext
}

async function writeFileAtomic(target: string, data: Buffer): Promise<void> {
  // Write through symlinks instead of replacing them with a regular file.
  let realTarget = target
  let mode = 0o600
  try {
    realTarget = await fs.promises.realpath(target)
    mode = (await fs.promises.stat(realTarget)).mode % 0o1000 // permission bits
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const tmpPath = path.join(path.dirname(realTarget), `.${path.basename(realTarget)}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  const handle = await fs.promises.open(tmpPath, 'wx', mode)
  try {
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    await fs.promises.rename(tmpPath, realTarget)
  } catch (error) {
    await handle.close().catch(() => {/* already closed */})
    await fs.promises.rm(tmpPath, {force: true})
    throw error
  }
}

const LEGACY_INITIALIZATION_VECTOR = Uint8Array.of(98, 220, 35, 58, 74, 84, 5, 199, 224, 202, 232, 232, 61, 179, 156, 3)

// Replicates OpenSSL EVP_BytesToKey (MD5, no salt, 1 iteration) — the key
// derivation that the removed crypto.createDecipher() used internally.
function evpBytesToKey(password: string, keyLen: number, ivLen: number): [Buffer, Buffer] {
  const pass = Buffer.from(password, 'binary')
  let derived = Buffer.alloc(0)
  let prev = Buffer.alloc(0)
  while (derived.length < keyLen + ivLen) {
    prev = crypto.createHash('md5').update(prev).update(pass).digest()
    derived = Buffer.concat([derived, prev])
  }

  return [derived.subarray(0, keyLen), derived.subarray(keyLen, keyLen + ivLen)]
}

function passwordToKeyV1(password: string): Buffer {
  return crypto.pbkdf2Sync(password, 'salt', 100_000, 192 / 8, 'sha512')
}

export default encryption
