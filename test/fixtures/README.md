# Encrypted fixtures

Each `.bin` file decrypts to `plaintext.txt` with the password `pw`. They are
real files, not produced by the code under test, so compatibility tests can't
pass just because the reader and the test agree on the same mistake. Do not
regenerate them unless a format is deliberately being retired.

| File | Format | Made by |
|---|---|---|
| `legacy-legacy.bin` | AES-192-CBC, key and IV from OpenSSL `EVP_BytesToKey` (MD5, no salt), as Node's removed `crypto.createCipher('aes192', password)` wrote them | `openssl enc -aes-192-cbc -md md5 -nosalt -pass pass:pw` |
| `legacy.bin` | AES-192-CBC, key PBKDF2-SHA512(`pw`, `'salt'`, 100000), fixed IV (see `LEGACY_INITIALIZATION_VECTOR` in `src/encryption.ts`) | key from Python `hashlib.pbkdf2_hmac`, then `openssl enc -aes-192-cbc -K <key> -iv <iv>` |
| `v1.bin` | Format v1 | WordSafe 4.x (commit `c8dd377`), `encryption.filenames.encrypt` |
| `v2.bin` | Format v2 | WordSafe 5.0.0, `encryption.encryptToFile`. Pins the current format: if this stops decrypting, a change broke existing files. |
