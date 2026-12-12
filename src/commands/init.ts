import {Args} from '@oclif/core'
import {cli} from 'cli-ux'
import * as fs from 'node:fs'

import encryption from '../encryption'
import {WordsafeCommand} from '../utils'

export default class Init extends WordsafeCommand {
  static args = {
    file: Args.string({
      description: 'encrypted file',
      required: true,
    }),
  }
  static description = 'Set up a new encrypted text file'
  static examples = [
    '$ wordsafe init <file>\n',
  ]

  async run() {
    const {args} = await this.parse(Init)
    const file = args.file!

    if (fs.existsSync(file)) {
      this.error(`${file} already exists. Refusing to overwrite it.`)
    }

    const password = await cli.prompt('Password', {required: false, type: 'hide'})
    const confirmation = await cli.prompt('Confirm password', {required: false, type: 'hide'})
    if (password !== confirmation) {
      this.error('Passwords do not match.')
    }

    await encryption.encryptToFile(Buffer.from('Welcome to your encrypted text file :-)\n'), file, password)
  }
}
