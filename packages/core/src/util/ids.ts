import { randomUUID } from 'node:crypto'

/** Id of one run of something: `<what>-<UTC second>-<6 random hex>`, sortable and unique. */
export const runIdFor = (what: string, at = new Date()) =>
  `${what}-${at.toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`
