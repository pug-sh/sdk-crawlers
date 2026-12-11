import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCheckProcedure, readTable, renderGenerated, renderProtocolJson, resolveProtocol } from './protocol.lib.mjs'

// Builds protocol.json and src/protocol.generated.ts (make codegen). protocol.json names the
// packages a report needs; this copies each one's minor from the version table in the descriptor
// set of pug's protos, reads the path CheckCompatibility answers at from the same set, and takes
// this release's version from package.json, so a release commit that skipped make codegen fails
// check-codegen.

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))

try {
  const set = read('.codegen-tmp/protos.json')
  const protocol = resolveProtocol(readTable(set), read('protocol.json'))
  const procedure = readCheckProcedure(set)
  const { version } = read('package.json')
  writeFileSync(join(root, 'protocol.json'), renderProtocolJson(protocol))
  writeFileSync(
    join(root, 'src', 'protocol.generated.ts'),
    renderGenerated({ procedure, version, requires: protocol.requires }),
  )
  console.log(`wrote ${version}, requiring ${JSON.stringify(protocol.requires)}`)
} catch (error) {
  console.error(`gen-protocol: ${error.message}`)
  process.exit(1)
}
