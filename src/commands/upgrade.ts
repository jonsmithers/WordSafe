import {Args} from '@oclif/core'
import {cli} from 'cli-ux'

import encryption, {FORMAT_VERSION} from '../encryption'
import {reportOldFormat, SHARED_FLAGS, WordsafeCommand} from '../utils'

export default class Upgrade extends WordsafeCommand {
  static args = {
    file: Args.string({
      description: 'encrypted file',
      required: true,
    }),
  }
  static description = `Re-encrypt a file in the current format (v${FORMAT_VERSION}: Argon2id + AES-256-GCM) without opening an editor`
  static examples = [
    '$ wordsafe upgrade encrypted-file\n',
    '$ wordsafe upgrade encrypted-file --legacy-decrypt\n',
  ]
  static flags = {
    ...SHARED_FLAGS.legacyDecrypt,
    ...SHARED_FLAGS.legacyLegacyDecrypt,
  }

  async run() {
    const {args, flags} = await this.parse(Upgrade)
    const file = args.file!

    const password = await cli.prompt('Password', {required: false, type: 'hide'})
    const {formatVersion, plaintext} = await encryption.decryptFile(file, password, {
      legacyDecryption: flags['legacy-decrypt'],
      legacyLegacyDecryption: flags['legacy-legacy-decrypt'],
    })
    if (formatVersion >= FORMAT_VERSION) {
      this.log(`${file} already uses format v${formatVersion}. Nothing to do.`)
      return
    }

    await encryption.encryptToFile(plaintext, file, password)
    reportOldFormat(file, formatVersion, {upgraded: true})
  }
}
