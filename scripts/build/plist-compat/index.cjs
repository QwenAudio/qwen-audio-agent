// The build tools still target plist 3. Electron Universal imports the CJS
// default export, and native-run expects iOS pairing data to be a Buffer.
const { build, parse } = require('plist-modern')

exports.build = build
exports.parse = xml => parse(xml, {
  operations: { createData: bytes => Buffer.from(bytes) },
})
