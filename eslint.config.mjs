import oclif from 'eslint-config-oclif'

export default [
  {ignores: ['lib/**']},
  ...oclif,
  {
    files: ['**/*.ts'],
    rules: {
      // This package is CommonJS; extensions in imports are an ESM requirement.
      'n/file-extension-in-import': 'off',
      // Node's fs and crypto APIs take and return Buffer; converting everything
      // to Uint8Array would only lose Buffer's methods.
      '@typescript-eslint/no-restricted-types': 'off',
    },
  },
]
