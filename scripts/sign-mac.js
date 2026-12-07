const { signApp } = require('@electron/osx-sign');

exports.default = (options) => signApp({
  ...options,
  // Sign the whole bundle even when a Developer ID certificate is unavailable.
  identity: options.identity || '-',
  preAutoEntitlements: options.identity ? options.preAutoEntitlements : false,
});
