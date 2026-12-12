import {Args, Flags} from '@oclif/core'
import {cli} from 'cli-ux'
import * as fs from 'node:fs'

import encryption from '../encryption'
import {
  makeDateStr, openFile, reportOldFormat, SHARED_FLAGS, withTempFile, WordsafeCommand,
} from '../utils'

export default class Push extends WordsafeCommand {
  static args = {
    file: Args.string({
      description: 'encrypted file',
      required: true,
    }),
  }
  static description = 'Open an empty editor for you to type in and append the contents you type to <file>'
  static examples = [
    '$ wordsafe push encrypted-file\n',
  ]
  static flags = {
    ...SHARED_FLAGS.editor('vim'),
    'prepend-date': Flags.boolean({char: 'd', description: 'prepend current date after closing file'}),
    'prepend-date-visibly': Flags.boolean({char: 'D', description: 'prepend current date before opening file'}),
  }

  async run() {
    const {args, flags} = await this.parse(Push)

    const editor = flags.editor!
    const password = await cli.prompt('Password', {required: false, type: 'hide'})

    // check the password before the user types anything
    await encryption.decryptFile(args.file!, password)

    await withTempFile(async emptyTmpFile => {
      if (flags['prepend-date-visibly']) {
        fs.writeFileSync(emptyTmpFile, makeDateStr() + '\n')
      }

      await openFile(editor, emptyTmpFile)

      // decrypt again in case the file changed while the editor was open
      const {formatVersion, plaintext} = await encryption.decryptFile(args.file!, password)
      const combined = Buffer.concat([
        plaintext,
        Buffer.from(flags['prepend-date'] ? makeDateStr() : ''),
        fs.readFileSync(emptyTmpFile),
      ])
      await encryption.encryptToFile(combined, args.file!, password)
      reportOldFormat(args.file!, formatVersion, {upgraded: true})
    })
  }
}
