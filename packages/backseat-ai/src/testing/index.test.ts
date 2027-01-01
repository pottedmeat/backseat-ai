import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { backseat, scratchDir } from 'backseat-ai'
import { createRuntime, memoryStore, renderRejection, renderSummary, setCurrentRun } from 'backseat-ai/testing'
import type { Rejection, RejectionDetail, Summary } from 'backseat-ai/testing'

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
  afterEach(() => setCurrentRun(undefined))

  it('drives a machine in-process, with the ids the test chose', async () => {
    const store = memoryStore()
    const rt = createRuntime({ machines: { counter: machine }, store, createId: () => 'c1' })
    const created = (await rt.create('counter')) as Summary
    expect(created.actorId).toBe('c1')
    // The response is the object the bin would have printed, so a test asserts on its fields and renders it when the
    // words are what it is checking.
    const refused = (await rt.send('c1', { type: 'add' } as never)) as Rejection
    const detail: RejectionDetail = refused
    expect(detail.issues?.map((issue) => issue.path)).toEqual(['by'])
    expect(renderRejection(refused)).toMatch(/^Rejected: /)
    const moved = (await rt.send('c1', { type: 'add', by: 2 })) as Summary
    expect(moved.status).toBe('done')
    expect(renderSummary(moved)).toContain('at counted · done')
  })

  it('drives a machine whose effect asks for its scratch directory, in the run the test set', async () => {
    // `backseat-ai` hands `scratchDir` to machine files, and it throws until a run is set. The bin sets one on every
    // call; without `setCurrentRun` here, a test could only ever see such a machine refuse the event.
    let asked: string | undefined
    const writer = backseat<{ n: number }, { type: 'write' }>().createMachine({
      id: 'writer',
      description: 'Writes a file.',
      context: { n: 0 },
      initial: 'writing',
      states: {
        writing: {
          description: 'Writing.',
          instructions: 'Write.',
          on: { write: { target: 'written', effect: () => void (asked = scratchDir()) } },
        },
        written: { description: 'Written.', instructions: 'Stop.', type: 'final' },
      },
    })
    const rt = createRuntime({ machines: { writer }, createId: () => 'w1' })
    await rt.create('writer')
    expect(((await rt.send('w1', { type: 'write' })) as Rejection).reason).toBe('action-failed')

    setCurrentRun({ id: 'w1', dir: 'unused' })
    expect(((await rt.send('w1', { type: 'write' })) as Summary).status).toBe('done')
    expect(asked).toBe(scratchDir('w1'))
  })

  it('is an entry of the published package', () => {
    // 0.1.1 built the runtime into `dist` and left it out of `exports`, so a project's tests could not import it.
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports: Record<string, { types: string; default: string }> }
    expect(pkg.exports['./testing']).toEqual({ types: './dist/testing/index.d.ts', default: './dist/testing/index.js' })
  })
})
