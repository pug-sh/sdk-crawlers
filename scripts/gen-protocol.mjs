import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTable, renderGenerated, renderProtocolJson, resolveProtocol } from './protocol.lib.mjs'

// Builds protocol.json and src/protocol.generated.ts (make codegen). protocol.json names the
// packages a report needs; this copies each one's minor from the version table in the descriptor
// set of pug's protos, and takes this release's version from package.json, so a release commit
// that skipped make codegen fails check-codegen.

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))

try {
  const protocol = resolveProtocol(readTable(read('.codegen-tmp/protos.json')), read('protocol.json'))
  const { version } = read('package.json')
  writeFileSync(join(root, 'protocol.json'), renderProtocolJson(protocol))
  writeFileSync(join(root, 'src', 'protocol.generated.ts'), renderGenerated({ version, requires: protocol.requires }))
  console.log(`wrote ${version}, requiring ${JSON.stringify(protocol.requires)}`)
} catch (error) {
  console.error(`gen-protocol: ${error.message}`)
  process.exit(1)
}
