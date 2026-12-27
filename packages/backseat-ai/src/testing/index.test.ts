import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { backseat } from 'backseat-ai'
import { createRuntime, memoryStore, renderRejection, renderSummary } from 'backseat-ai/testing'
import type { Rejection, Summary } from 'backseat-ai/testing'

// A project checks its own machine the way this package checks its demos: in-process, with the effects it chooses and
// nothing written to disk. The bin cannot do that for it — it loads the catalog as authored and keeps a run directory.
// `backseat-ai/testing` is the one import that can, so what a project's tests need from it is pinned here.
const machine = backseat<{ n: number }, { type: 'add'; by: number }>().createMachine({
  id: 'counter',
  description: 'Counts up.',
  context: { n: 0 },
  initial: 'counting',
  states: {
    counting: {
      description: 'Counting.',
      instructions: 'Add.',
      on: { add: { target: 'counted', schema: z.strictObject({ by: z.number().describe('how much to add') }) } },
    },
    counted: { description: 'Counted.', instructions: 'Stop.', type: 'final' },
  },
})

describe('backseat-ai/testing', () => {
  it('drives a machine in-process, with the ids the test chose and nothing kept outside its store', async () => {
    const store = memoryStore()
    const rt = createRuntime({ machines: { counter: machine }, store, createId: () => 'c1' })
    const created = (await rt.create('counter')) as Summary
    expect(created.actorId).toBe('c1')
    // The response is the object the bin would have printed, so a test asserts on its fields and renders it when the
    // words are what it is checking.
    const refused = (await rt.send('c1', { type: 'add' } as never)) as Rejection
    expect(refused.issues?.map((issue) => issue.path)).toEqual(['by'])
    expect(renderRejection(refused)).toMatch(/^Rejected: /)
    const moved = (await rt.send('c1', { type: 'add', by: 2 })) as Summary
    expect(moved.status).toBe('done')
    expect(renderSummary(moved)).toContain('at counted · done')
  })

  it('is an entry of the published package', () => {
    // 0.1.1 built the runtime into `dist` and left it out of `exports`, so a project's tests could not import it.
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports: Record<string, { types: string; default: string }> }
    expect(pkg.exports['./testing']).toEqual({ types: './dist/testing/index.d.ts', default: './dist/testing/index.js' })
  })
})
