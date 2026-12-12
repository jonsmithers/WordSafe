# WordSafe

Command-line tool for password-encrypted text files (journals). TypeScript,
oclif, CommonJS. Users install it from GitHub (`npm install -g
jonsmithers/WordSafe`), not from npm: the package is not published there.

## Branches and remotes

- `node` on the `github` remote is the main branch and GitHub's default.
  Work and release from it.
- `github/master` is a different codebase (the 2014–2017 version) with no
  history in common with `node`. Never merge it, rebase onto it, or push to it.
- Local `master` tracks `origin`, a private Keybase mirror
  (`keybase://private/jonsmithers/wordsafe`), and is behind `node`. Don't push
  to `origin` unless asked.
- `test2` and `tsconfig.tsbuildinfo` are untracked on purpose. `test2` is
  the user's own encrypted file: never commit it or open it.

## Commands

```sh
npx tsc -b      # build src/ into lib/ (bin/run runs lib/)
npm test        # mocha + nyc coverage, then eslint src/
npx eslint src/ # lint (tests are not linted yet; see below)
```

- Requires Node `^24.19.0 || >=26.4.0`: `crypto.argon2` became stable in
  those versions, and `@inquirer/password` needs ≥24.15. CI
  (`.github/workflows/test.yml`) runs 24.19.0, 26.4.0 and latest on Linux and
  macOS.
- Tests run TypeScript through ts-node using `test/tsconfig.json`.
  `.mocharc.json` turns off Node's built-in type stripping, which otherwise
  loads `.ts` files as ES modules and bypasses ts-node.
- Command tests (`test/commands.test.ts`) run commands in-process. They
  replace `prompts.password` from `src/utils.ts` and use small shell scripts
  as the editor.

## File format: do not break existing files

- The format is documented at the top of `src/encryption.ts`. Current is v2:
  Argon2id + AES-256-GCM, a random salt for each file, the whole framed header
  as AAD. v1 and the two legacy formats are read-only and are upgraded on save.
- Any change to how files are written needs a new format version. Keep
  reading every older one.
- `test/fixtures/*.bin` (password `pw`) are real files made outside this
  codebase: OpenSSL, Python, and the real 4.x code (see
  `test/fixtures/README.md`). Never regenerate them to make a test pass. If
  a fixture stops decrypting, the code broke compatibility.
- The parsed header is untrusted input: check every field before use. Argon2
  settings are bounded before the KDF runs.

## Safety rules

- Decrypt fully in memory and verify the auth tag before plaintext goes
  anywhere: the editor, a temp file, or disk.
- Plaintext reaches disk only through `withTempFile`, which overwrites and
  always deletes the file, even if the editor or overwriting fails. The
  overwrite (`overwriteWithRandomBytes`) is best effort only: on APFS and
  other copy-on-write filesystems, and on SSDs, the old bytes can survive. Don't
  describe it as secure deletion. It opens with `r+` (`w` truncates first) and
  never follows a symlink.
- Save only through `encryption.encryptToFile`. It decrypts the new
  ciphertext again and compares it before writing, then replaces the file
  atomically (temp file + rename), keeping its permissions and writing through
  symlinks.
- An editor that exits with an error (vim's `:cq`) means abort: `edit` and
  `push` save nothing.
- The password prompt writes to stderr so `read --editor=cat > out.txt`
  stays clean. It never echoes the password.

## Dependencies and lint

- TypeScript stays on 6.0.x: typescript-eslint supports only `<6.1`, and
  TypeScript 7's programmatic API (needed by ts-node) is unstable.
- `@types/node` is on 24 to match the oldest supported Node.
- `eslint.config.mjs` turns off `n/file-extension-in-import` (CommonJS) and
  `@typescript-eslint/no-restricted-types` (Node's APIs return `Buffer`). One
  `n/no-unsupported-features/node-builtins` suppression for `crypto.argon2`
  is there because eslint-plugin-n's data is stale.
- Tests aren't in the lint run yet: `npx eslint test/` reports about 70
  findings, mostly style.

## Releasing

1. `npm version X.Y.Z --no-git-tag-version`. Its `version` script runs
   `oclif readme`, which rewrites the generated README sections.
2. Commit "Release X.Y.Z" on `node`, create an annotated tag `vX.Y.Z`, and
   push both: `git push github node vX.Y.Z`.
3. Bump the major version whenever older releases can't read the new
   files.
