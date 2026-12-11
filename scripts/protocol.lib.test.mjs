import { describe, expect, it } from 'vitest'
import { readTable, renderGenerated, renderProtocolJson, resolveProtocol } from './protocol.lib.mjs'

const served = (name, minor) => ({ name, minor, status: 'PACKAGE_STATUS_SERVED' })

// Entries as buf's JSON renders the table option, which leaves a zero minor out.
const table = [
  served('sdk.events.v1', 3),
  { name: 'sdk.profiles.v1', minor: 2, status: 'PACKAGE_STATUS_DEPRECATED' },
  served('shared.insights.v1', 1),
  { name: 'shared.campaigns.v1', minor: 1, status: 'PACKAGE_STATUS_REMOVED' },
]
const protocol = { format: 1, requires: { 'sdk.events.v1': 0 }, optional: {} }

const generate = (entries, json, version = '0.1.4') => {
  const resolved = resolveProtocol(entries, json)
  return { json: renderProtocolJson(resolved), source: renderGenerated({ version, requires: resolved.requires }) }
}

describe('the protocol generator', () => {
  it('fills each minor from the table', () => {
    const first = generate(table, protocol)
    expect(first.json).toBe('{\n  "format": 1,\n  "requires": {\n    "sdk.events.v1": 3\n  },\n  "optional": {}\n}\n')
    expect(first.source).toContain('\nexport const sdkVersion = "0.1.4"\n')
    expect(first.source).toContain('\nexport const requiredMinors = { "sdk.events.v1": 3 } as const\n')
    expect(generate(table, JSON.parse(first.json))).toEqual(first)
  })

  it('sorts the package names', () => {
    const { json, source } = generate(table, { ...protocol, requires: { 'shared.insights.v1': 1, 'sdk.events.v1': 1 } })
    expect(Object.keys(JSON.parse(json).requires)).toEqual(['sdk.events.v1', 'shared.insights.v1'])
    expect(source).toContain('{ "sdk.events.v1": 3, "shared.insights.v1": 1 }')
  })

  it('writes only ASCII', () => {
    const { json, source } = generate(table, protocol)
    expect(json + source).toMatch(/^[\x00-\x7f]*$/)
  })

  it.each([
    [
      'a package the table lacks',
      () => resolveProtocol(table, { ...protocol, requires: { 'sdk.nope.v1': 1 } }),
      /sdk\.nope\.v1 is not in public\/protocol\/v1\/table\.proto/,
    ],
    [
      'a package the table marks removed',
      () => resolveProtocol(table, { ...protocol, requires: { 'shared.campaigns.v1': 1 } }),
      /shared\.campaigns\.v1 is removed/,
    ],
    [
      'a table entry with no minor',
      () => resolveProtocol([{ name: 'sdk.events.v1', status: 'PACKAGE_STATUS_SERVED' }], protocol),
      /sdk\.events\.v1 has no minor in/,
    ],
    [
      'a table minor of 0',
      () => resolveProtocol([served('sdk.events.v1', 0)], protocol),
      /sdk\.events\.v1 has minor 0 in/,
    ],
    [
      'a duplicate table entry, even for a package reports do not go to',
      () => resolveProtocol([...table, served('shared.insights.v1', 2)], protocol),
      /shared\.insights\.v1 is listed twice in/,
    ],
    [
      'a non-empty optional',
      () => resolveProtocol(table, { ...protocol, optional: { 'shared.insights.v1': 1 } }),
      /optional must be empty/,
    ],
    ['format 2', () => resolveProtocol(table, { ...protocol, format: 2 }), /format 2/],
    ['a requires naming no package', () => resolveProtocol(table, { ...protocol, requires: {} }), /requires names no/],
    ['an unknown key', () => resolveProtocol(table, { ...protocol, require: {} }), /unknown key "require"/],
    [
      'a descriptor set without table.proto',
      () => readTable({ file: [{ name: 'public/protocol/v1/protocol.proto', options: {} }] }),
      /no \[public\.protocol\.v1\.packages\] option in public\/protocol\/v1\/table\.proto/,
    ],
  ])('refuses %s', (_, run, error) => {
    expect(run).toThrow(error)
  })

  it('reads the packages option of table.proto from the descriptor set', () => {
    const set = {
      file: [
        { name: 'buf/validate/validate.proto', package: 'buf.validate', options: { goPackage: 'x' } },
        {
          name: 'public/protocol/v1/table.proto',
          package: 'public.protocol.v1',
          dependency: ['public/protocol/v1/protocol.proto'],
          options: { goPackage: 'x', features: {}, '[public.protocol.v1.packages]': table },
          edition: 'EDITION_2024',
        },
      ],
    }
    expect(readTable(set)).toEqual(table)
  })
})
