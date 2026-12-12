import password from '@inquirer/password'
import {Command, Flags} from '@oclif/core'
import * as childProcess from 'node:child_process'
import * as fs from 'node:fs'
import secureRemove from 'secure-remove'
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

export async function withTempFile(cb: (tmpfilepath: string) => Promise<void>) {
  const tmpFile = tmp.fileSync()
  try {
    await cb(tmpFile.name)
  } finally {
    if (fs.existsSync(tmpFile.name)) {
      try {
        // The callback may have left it read-only (see read); shredding needs write access.
        fs.chmodSync(tmpFile.name, 0o600)
        logInfoToStderr(`shredding ${tmpFile.name}`)
        await secureRemove(tmpFile.name) // shred evidence
      } finally {
        // Delete the plaintext even if shredding failed.
        logInfoToStderr(`removing ${tmpFile.name}`)
        tmpFile.removeCallback()
      }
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
