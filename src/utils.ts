import password from '@inquirer/password'
import {Command, Flags} from '@oclif/core'
import * as childProcess from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as tmp from 'tmp'

import {FORMAT_VERSION} from './encryption'

/**
 * Open filepath in the editor and wait for it to exit. Rejects if the editor
 * exits with an error (for example vim's `:cq`) or is killed, so callers
 * treat that as "abort" and save nothing.
 */
export async function openFile(editor: string, filepath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const [editorCmd, ...editorArgs] = editor.split(' ')
    const p = childProcess.spawn(editorCmd, [...editorArgs, filepath], {
      stdio: 'inherit',
    })
    p.on('close', (code, signal) => {
      if (code === 0) {
        resolve()
      } else {
        const how = signal ? `was killed by ${signal}` : `exited with status ${code}`
        reject(new Error(`Editor ${how}; nothing was saved.`))
      }
    })
    p.on('error', reject)
  })
}

export const prompts = {
  /**
   * Ask for a password without echoing it. The prompt goes to stderr, so
   * `wordsafe read FILE --editor=cat > out.txt` writes only the file's text.
   * Replaceable in tests.
   */
  async password(
    message: string,
    io: {input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream} = {},
  ): Promise<string> {
    try {
      return await password(
        {mask: false, message, toggleMask: false},
        {input: io.input ?? process.stdin, output: io.output ?? process.stderr},
      )
    } catch (error) {
      // Ctrl+C, or stdin closed before a password was entered
      if (error instanceof Error && error.name === 'ExitPromptError') {
        // No cause: oclif would print the library's internal error under it.
        // eslint-disable-next-line preserve-caught-error
        throw new Error('Cancelled: no password entered.')
      }

      throw error
    }
  },
}

export async function promptPassword(message = 'Password'): Promise<string> {
  return prompts.password(message)
}

/**
 * Best effort: overwrite a regular file's contents with random bytes, in place, and flush them
 * to disk. This guarantees nothing. Copy-on-write filesystems (APFS, Btrfs, ZFS), SSD wear
 * leveling, journaling and editors that save by writing a new file and renaming it can all leave
 * the old bytes on disk. It only helps where the filesystem overwrites in place.
 *
 * Opens with 'r+', not 'w': 'w' truncates first, which frees the old blocks so the random bytes
 * land somewhere else. Never follows a symlink, so it can only ever overwrite the file at filepath.
 */
export function overwriteWithRandomBytes(filepath: string): void {
  const linkStat = fs.lstatSync(filepath)
  if (!linkStat.isFile()) throw new Error(`${filepath} is not a regular file`)
  const fd = fs.openSync(filepath, 'r+')
  try {
    // Make sure what was opened is what lstat saw, not a symlink swapped in since.
    const stat = fs.fstatSync(fd)
    if (stat.ino !== linkStat.ino || stat.dev !== linkStat.dev) throw new Error(`${filepath} changed while opening it`)
    const chunkSize = 64 * 1024
    for (let position = 0; position < stat.size;) {
      const chunk = crypto.randomBytes(Math.min(chunkSize, stat.size - position))
      for (let offset = 0; offset < chunk.length;) {
        offset += fs.writeSync(fd, chunk, offset, chunk.length - offset, position + offset)
      }

      position += chunk.length
    }

    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export async function withTempFile(cb: (tmpfilepath: string) => Promise<void>) {
  const tmpFile = tmp.fileSync() // mode 0600, in the per-user temp directory
  try {
    await cb(tmpFile.name)
  } finally {
    try {
      // lstat, not exists: don't follow a symlink, and still remove a dangling one.
      if (fs.lstatSync(tmpFile.name, {throwIfNoEntry: false})?.isFile()) {
        // The callback may have left it read-only (see read); overwriting needs write access.
        fs.chmodSync(tmpFile.name, 0o600)
        logInfoToStderr(`overwriting ${tmpFile.name}`)
        overwriteWithRandomBytes(tmpFile.name)
      }
    } finally {
      // Delete the plaintext even if overwriting failed.
      logInfoToStderr(`removing ${tmpFile.name}`)
      tmpFile.removeCallback()
    }
  }
}

export function logInfoToStderr(s: string) {
  console.error(s)
}

/** Tell the user about a file in an old format, and whether it was just upgraded. */
export function reportOldFormat(file: string, formatVersion: number, {upgraded}: {upgraded: boolean}) {
  if (formatVersion >= FORMAT_VERSION) return
  if (upgraded) {
    logInfoToStderr(`Upgraded ${file} to WordSafe format v${FORMAT_VERSION} (Argon2id + AES-256-GCM).`)
  } else {
    logInfoToStderr(`Note: ${file} uses an older, weaker format. Run \`wordsafe upgrade ${file}\` (or edit it) to convert it to format v${FORMAT_VERSION}.`)
  }
}

export abstract class WordsafeCommand extends Command {
  async catch(error: unknown) {
    this.error(error as Error)
  }
}

export const SHARED_FLAGS = {
  editor(default_: string) {
    return {
      editor: Flags.string({char: 'e', default: default_, description: 'open unencrypted file with editor'}),
    }
  },
  legacyDecrypt: {
    'legacy-decrypt': Flags.boolean({}),
  },
  legacyLegacyDecrypt: {
    'legacy-legacy-decrypt': Flags.boolean({}),
  },
}

export const makeDateStr = () => ('\n' + new Date().toDateString() + ' ' + new Date().toLocaleTimeString() + '\n\n')
