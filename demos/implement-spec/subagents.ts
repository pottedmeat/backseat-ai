import { assign } from 'xstate'
import { z } from 'zod'
import { backseat } from 'backseat-ai'

// ---- the three subagents the lead starts, each one machine driven by one fresh subagent ----------------------------
//
// The skill keeps communication with a subagent sparse: pointers to the spec, the tickets, the notes and earlier
// commits, never their contents. So each machine's input is pointers, and its `data` hands them to the one driver
// that never saw the lead's conversation.

export const commit = (what: string) => z.string().min(7, `send at least 7 characters of the sha of ${what}`).describe(what)

// ---- exploration: the skill's optional step 2 ----------------------------------------------------------------------

type ExplorationInput = { spec: string; tickets: string[]; notesDir: string }
type ExplorationContext = ExplorationInput & { saved: boolean }
type ExplorationEvent = { type: 'notes.submit'; files: string[] } | { type: 'exploration.abandon'; why: string }

/** What the lead collects: whether notes exist for the implementers to be pointed at. */
export type ExplorationReport = { saved: boolean }

const explorer = backseat<ExplorationContext, ExplorationEvent, ExplorationInput>()

export const exploration = explorer.createMachine({
  id: 'exploration',
  description: 'Conduct any exploration required by the tickets - relevant codebase files or external documentation. You should save your markdown notes in a directory outside the repo, accessible by all future subagents.',
  context: explorer.withCheckInput(({ input }) => ({ ...input, saved: false }), {
    spec: 'a sample spec',
    tickets: ['a sample ticket'],
    notesDir: '/a/sample/directory',
  }),
  output: ({ context }): ExplorationReport => ({ saved: context.saved }),
  initial: 'exploring',
  states: {
    exploring: {
      description: 'Any exploration required by the tickets is being conducted.',
      data: ({ context: { spec, tickets, notesDir } }) => ({ spec, tickets, notesDir }),
      instructions:
        'You are the exploration subagent. Conduct any exploration required by the tickets - relevant codebase ' +
        'files or external documentation. You should save your markdown notes in a directory outside the repo, ' +
        'accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration. ' +
        '`data.tickets` are the tickets, of the spec at `data.spec`, and `data.notesDir` is that directory.',
      on: {
        'notes.submit': {
          target: 'saved',
          description: 'The markdown notes are saved.',
          // The file names are stated, not stored: they are the artefact only saving the notes produces, and the
          // implementers are pointed at the directory.
          schema: z.object({ files: z.array(z.string().min(1)).min(1).describe('the markdown notes you saved') }),
          actions: assign({ saved: () => true }),
        },
        'exploration.abandon': {
          target: 'empty',
          description: 'The tickets require no exploration, or the notes cannot be saved in that directory.',
          schema: z.object({ why: z.string().min(1).describe('what you explored, and why no notes were saved') }),
        },
      },
    },
    saved: {
      type: 'final',
      description: 'The notes are saved.',
      instructions:
        'The implementer subagents are pointed at your notes by this workflow: nothing to relay by hand, and ' +
        'nothing further to send here. Stop and return.',
    },
    empty: {
      type: 'final',
      description: 'No notes were saved.',
      instructions: 'Nothing further to send here. Stop and return.',
    },
  },
})

// ---- implementer: the skill's step 4, and the one fresh implementer its step 7 asks for -----------------------------

type ImplementerInput = {
  spec: string
  ticket: string
  /** What a code review raised, when this implementer is the one that fixes it. Empty for a ticket. */
  issues: string[]
  integrationBranch: string
  notes: string | null
  /** The commits merged to the integration branch so far: the skill's pointers to previous commits. */
  commits: string[]
}
type ImplementerContext = ImplementerInput & { worktree: string | null; branch: string | null; blocked: string | null }
type ImplementerEvent =
  | { type: 'worktree.confirm'; worktree: string; branch: string; base: string }
  | { type: 'work.submit'; commit: string }
  | { type: 'branch.sync'; tip: string }
  | { type: 'work.block'; why: string }

/** What the lead reads once this implementer is done. `blocked` is the reason it ended with nothing to merge. */
export type ImplementerReport = { worktree: string | null; branch: string | null; blocked: string | null }

const builder = backseat<ImplementerContext, ImplementerEvent, ImplementerInput>()

// The one way out of every step for an implementer that cannot go on. Without it a ticket that cannot be built is
// asked forever for a commit it has not got.
const block = builder.transition('work.block')({
  target: 'blocked',
  description: 'The work cannot be done from here.',
  schema: z.object({ why: z.string().min(1).describe('what stops you') }),
  actions: assign({ blocked: ({ event }) => event.why }),
})

const fixing = ({ issues }: ImplementerContext) => issues.length > 0

export const implementer = builder.createMachine({
  id: 'implementer',
  description: 'Build one ticket of a spec, or fix all issues raised by the code review, in its own worktree on its own branch, and report done.',
  context: builder.withCheckInput(({ input }) => ({ ...input, worktree: null, branch: null, blocked: null }), {
    spec: 'a sample spec',
    ticket: 'a sample ticket',
    issues: [],
    integrationBranch: 'a-sample-branch',
    notes: '/a/sample/directory',
    commits: ['abc1234'],
  }),
  output: ({ context: { worktree, branch, blocked } }): ImplementerReport => ({ worktree, branch, blocked }),
  initial: 'basing',
  states: {
    basing: {
      description: 'The worktree is being confirmed as based on the integration branch.',
      // The implementer subagent that fixes all issues raised by the code review is shown no ticket: no ticket in
      // the issue tracker names them.
      data: ({ context }) => ({
        spec: context.spec,
        ticket: fixing(context) ? undefined : context.ticket,
        integrationBranch: context.integrationBranch,
      }),
      instructions: ({ context }) =>
        (fixing(context)
          ? 'You are a fresh implementer subagent, fixing all issues raised by the code review of the spec at `data.spec`, '
          : 'You are a fresh implementer subagent for one ticket, `data.ticket`, of the spec at `data.spec`, ') +
        'in your own worktree on your own branch. Confirm your worktree is based on the integration branch before ' +
        'starting, and reset onto it if not. `data.integrationBranch` is the integration branch.',
      on: {
        'worktree.confirm': {
          target: 'building',
          description: 'The worktree is based on the integration branch.',
          // Derived from context for the one thing the machine can tell: a branch that is the integration branch is
          // not the implementer's own.
          schema: ({ integrationBranch }) =>
            z.object({
              worktree: z.string().min(1).describe('the path of your own worktree'),
              branch: z
                .string()
                .min(1)
                .refine((branch) => branch !== integrationBranch, { message: 'that is the integration branch. Work on your own branch, based on it.', params: { refuses: 'value' } })
                .describe('your own branch in it'),
              base: commit('the integration branch commit your branch is based on'),
            }),
          actions: assign({ worktree: ({ event }) => event.worktree, branch: ({ event }) => event.branch }),
        },
        'work.block': block,
      },
    },

    building: {
      description: 'The work is being built.',
      // Each pointer is shown only where there is one: an implementer would read past a null and an empty list.
      data: ({ context }) => ({
        spec: context.spec,
        ticket: fixing(context) ? undefined : context.ticket,
        notes: context.notes ?? undefined,
        commits: context.commits.length ? context.commits : undefined,
        issues: fixing(context) ? context.issues : undefined,
        worktree: context.worktree ?? undefined,
        branch: context.branch ?? undefined,
      }),
      instructions: ({ context }) =>
        (fixing(context)
          ? 'Call the Skill tool with `tdd` to fix all issues raised by the code review, listed in `data.issues`.'
          : 'Call the Skill tool with `tdd` to build the ticket.') +
        (context.notes
          ? ' `data.notes` is the directory of research notes saved for you. This lets you focus on ' +
            'implementation rather than exploration.'
          : '') +
        ' If `data.commits` is shown, those are the previous commits ' +
        'merged to the integration branch. `data.worktree` is your own worktree and `data.branch` your own branch.',
      on: {
        'work.submit': {
          target: 'syncing',
          description: 'The work is built and committed.',
          // Stated, not stored: the commit is the artefact only building produces, and the branch carries it.
          schema: z.object({ commit: commit('the tip commit of your branch, which holds the work') }),
        },
        'work.block': block,
      },
    },

    syncing: {
      description: 'The work is built, and the integration branch tip is not yet merged into your own branch.',
      data: ({ context: { integrationBranch, worktree, branch } }) => ({
        integrationBranch,
        worktree: worktree ?? undefined,
        branch: branch ?? undefined,
      }),
      instructions:
        'Merge the integration branch tip into your own branch before reporting done. `data.integrationBranch` is ' +
        'the integration branch, `data.worktree` your own worktree and `data.branch` your own branch.',
      on: {
        'branch.sync': {
          target: 'built',
          description: 'The integration branch tip is merged into your own branch.',
          schema: z.object({ tip: commit('the integration branch commit you merged in') }),
        },
        'work.block': block,
      },
    },

    built: {
      type: 'final',
      description: 'The work is done.',
      instructions:
        'Your branch goes back with this actor\'s output: nothing to relay by hand, and nothing further to send ' +
        'here. Stop and return. Stopping here reports done.',
    },

    blocked: {
      type: 'final',
      description: 'The work could not be done.',
      instructions:
        'What stopped you goes back with this actor\'s output. Leave your worktree as it is, stop and return.',
    },
  },
})

// ---- merger: the skill's step 5 ------------------------------------------------------------------------------------

/** `work` says whose work this is in words: a ticket by its id, or the review's fixes, which no ticket names. */
type MergerInput = { work: string; branch: string; integrationBranch: string }
type MergerContext = MergerInput & { commit: string | null; abandoned: string | null }
type MergerEvent = { type: 'merge.submit'; commit: string } | { type: 'merge.abandon'; why: string }

/** What the lead collects: the commit the merge landed as, or the reason it was abandoned. */
export type MergeReport = { commit: string | null; abandoned: string | null }

const joiner = backseat<MergerContext, MergerEvent, MergerInput>()

export const merger = joiner.createMachine({
  id: 'merger',
  description: 'Merge one completed implementer subagent\'s work to the integration branch.',
  context: joiner.withCheckInput(({ input }) => ({ ...input, commit: null, abandoned: null }), {
    work: 'a sample ticket',
    branch: 'a-sample-ticket-branch',
    integrationBranch: 'a-sample-branch',
  }),
  output: ({ context: { commit, abandoned } }): MergeReport => ({ commit, abandoned }),
  initial: 'merging',
  states: {
    merging: {
      description: 'The work is being merged.',
      data: ({ context: { work, branch, integrationBranch } }) => ({ work, branch, integrationBranch }),
      instructions:
        'You are the merger subagent for `data.work`, which an implementer subagent has completed on `data.branch`. ' +
        'Merge its work to the integration branch. `data.integrationBranch` is the integration branch.',
      on: {
        'merge.submit': {
          target: 'merged',
          description: 'The work is merged to the integration branch.',
          // Kept, unlike an implementer's commits: it is the previous commit a later implementer is pointed at.
          schema: z.object({ commit: commit('the integration branch commit that carries the merge') }),
          actions: assign({ commit: ({ event }) => event.commit }),
        },
        'merge.abandon': {
          target: 'abandoned',
          description: 'The work cannot be merged from here.',
          schema: z.object({ why: z.string().min(1).describe('what stops the merge') }),
          actions: assign({ abandoned: ({ event }) => event.why }),
        },
      },
    },
    merged: {
      type: 'final',
      description: 'The work is merged to the integration branch.',
      instructions:
        'The merge goes back with this actor\'s output: nothing to relay by hand, and nothing further to send ' +
        'here. Stop and return.',
    },
    abandoned: {
      type: 'final',
      description: 'The merge was abandoned.',
      instructions:
        'Leave the integration branch as you found it. Your reason goes back with this actor\'s output. Stop and ' +
        'return.',
    },
  },
})
