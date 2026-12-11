import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { procedure } from './events.generated.js'
import { requiredMinors, sdkVersion } from './protocol.generated.js'

describe('the protocol constants', () => {
  it('requiredMinors names the package reports go to', () => {
    // "/sdk.events.v1.EventsService/BatchCreate" belongs to package sdk.events.v1.
    const reports = procedure.split('/')[1].replace(/\.[^.]+$/, '')
    expect(Object.keys(requiredMinors)).toEqual([reports])
    for (const minor of Object.values(requiredMinors)) {
      expect(Number.isInteger(minor) && minor >= 1).toBe(true)
    }
  })

  it("sdkVersion is package.json's version", () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(sdkVersion).toBe(version)
  })
})
