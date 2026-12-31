import { assign, type AnyActorRef, type AnyMachineSnapshot } from 'xstate'
import { z } from 'zod'
import { backseat, collectChildren, RejectedEvent, type Collection } from 'backseat-ai'
import { exploration, implementer, merger, type ExplorationReport, type ImplementerReport, type MergeReport } from './subagents.ts'

// ---- the lead: read the task graph, work its frontier, merge, review, close out ------------------------------------
//
// The machine has no network and no shell (ADR-0009). It never creates a branch, a worktree or a pull request: it
// names each act in the skill's own words, says what must come back, and keeps the one thing the skill leaves to the
// lead's memory, which tickets are merged and so which are ready.

/** One ticket of the task graph. `issues` marks the one this machine adds itself: the fixes a code review raised. */
type Ticket = { id: string; title: string; blockedBy: string[]; issues?: string[] }
/** A ticket a subagent could not complete, with the reason it gave. The ticket can be taken again. */
type Incomplete = { ticket: string; by: 'implementer' | 'merger'; why: string }

/** One per ending. Only `complete` is the spec implemented. */
type Outcome = 'complete' | 'stalled' | 'untracked' | 'unticketed'

type LeadContext = {
  spec: string
  tickets: Ticket[]
  /** Where the research notes are, once some are saved. */
  notes: string | null
  branch: string
  /** Whether the issue tracker closes work through PRs: a draft PR is then how the work closes. */
  closesThroughPRs: boolean
  /** Every ticket with an implementer out or back, in the order they went out. A blocked one is taken off again. */
  dispatched: string[]
  /** The tickets whose merger is out, each with the branch and worktree its implementer reported. */
  merging: Array<{ ticket: string; branch: string; worktree: string | null }>
  /** Each merged ticket with its branch, its worktree and the commit that merged it: the previous commits a later implementer is pointed at. */
  merged: Array<{ ticket: string; branch: string; worktree: string | null; commit: string }>
  incomplete: Incomplete[]
  pr: string | null
  reviewed: boolean
  /** Every worktree an implementer reported as its own, for the cleanup at the end. */
  worktrees: string[]
  outcome: Outcome | null
}

type LeadEvent =
  | { type: 'graph.submit'; spec: string; tickets: Array<{ id: string; title: string; blockedBy: string[] }> }
  | { type: 'tracker.missing' }
  | { type: 'tickets.missing' }
  | { type: 'exploration.start'; notesDir: string }
  | { type: 'exploration.skip' }
  | { type: 'exploration.collect' }
  | { type: 'branch.submit'; branch: string; closesThroughPRs: boolean }
  | { type: 'implementer.kickoff'; ticket: string }
  | { type: 'ticket.merge'; ticket: string }
  | { type: 'ticket.release'; ticket: string }
  | { type: 'merge.land'; ticket: string }
  | { type: 'pr.draft'; url: string }
  | { type: 'tickets.complete' }
  | { type: 'review.issues'; issues: string[] }
  | { type: 'review.clean'; tip: string }
  | { type: 'spec.close' }
  | { type: 'spec.stall' }
  | { type: 'pr.ready' }
  | { type: 'tickets.resolve'; resolved: string[] }
  | { type: 'worktrees.clean'; cleaned: string[] }

const { createMachine, spawnChild, transition } = backseat<LeadContext, LeadEvent>()

// ---- the task graph -------------------------------------------------------------------------------------------------

/** The ticket this machine adds once a review raises issues, so a single fresh implementer fixes them all. */
const REVIEW_FIXES = 'review-fixes'

const quoted = (ids: string[]) => ids.map((id) => `"${id}"`).join(', ')

/**
 * What is wrong with a graph as stated: a ticket listed twice, a blocker that is no ticket, tickets that block each
 * other. Each would leave a ticket that can never become ready, which the frontier would only show as a run that
 * stops offering anything.
 */
const graphFaults = (tickets: Array<{ id: string; blockedBy: string[] }>): string[] => {
  const ids = tickets.map((ticket) => ticket.id)
  const faults: string[] = []
  const twice = [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))]
  if (twice.length) faults.push(`listed more than once: ${quoted(twice)}. List each ticket once.`)
  if (ids.includes(REVIEW_FIXES)) faults.push(`"${REVIEW_FIXES}" is this workflow's own name for the fixes for all issues raised by the code review. Point to that ticket another way, such as its URL.`)
  for (const ticket of tickets) {
    const unknown = ticket.blockedBy.filter((blocker) => !ids.includes(blocker))
    if (unknown.length)
      faults.push(`"${ticket.id}" is blocked by ${quoted(unknown)}, which is not a ticket listed here. List it if it is not yet resolved; leave the blocking relationship out if it is already resolved, since nothing waits on it.`)
  }
  // What is left once every ticket whose blockers are all clear has been cleared, round after round, is a cycle.
  let open = ids
  for (;;) {
    const still = tickets.filter((ticket) => open.includes(ticket.id) && ticket.blockedBy.some((blocker) => open.includes(blocker))).map((ticket) => ticket.id)
    if (still.length === open.length) break
    open = still
  }
  if (open.length) faults.push(`these tickets are in a cycle of blocking relationships, or are blocked by one, so none of them could ever be ready to be grabbed: ${quoted(open)}. Correct \`blockedBy\` so that no ticket waits on itself through another.`)
  return faults
}

const isMerged = (context: LeadContext, ticket: string) => context.merged.some((merge) => merge.ticket === ticket)

/** The frontier: every ticket with no implementer out or back whose blockers are all merged. */
const frontier = (context: LeadContext) =>
  context.tickets.filter((ticket) => !context.dispatched.includes(ticket.id) && ticket.blockedBy.every((blocker) => isMerged(context, blocker)))

/** Every ticket an implementer was started for that is neither merged nor with a merger. */
const out = (context: LeadContext) => context.dispatched.filter((id) => !isMerged(context, id) && !context.merging.some((merge) => merge.ticket === id))

const everyTicketMerged = (context: LeadContext) => context.tickets.every((ticket) => isMerged(context, ticket.id))

const place = (context: LeadContext, ticket: string) => context.tickets.findIndex((it) => it.id === ticket) + 1

/**
 * The key a ticket's implementer is spawned under: its place in the graph, since a tracker's id may hold a `/`, and
 * which attempt this is, since a blocked implementer still holds its key when a fresh one takes the ticket.
 */
const keyOf = (context: LeadContext, ticket: string, by: Incomplete['by'], stem: string) => {
  const retries = context.incomplete.filter((entry) => entry.ticket === ticket && entry.by === by).length
  return `${stem}-${place(context, ticket)}${retries ? `-retry-${retries}` : ''}`
}
const implementerKey = (context: LeadContext, ticket: string) => keyOf(context, ticket, 'implementer', 'ticket')
/** A merger's key, likewise: an abandoned merge still holds its key when a fresh merger takes the work. */
const mergerKey = (context: LeadContext, ticket: string) => keyOf(context, ticket, 'merger', 'merge')

/** What is still incomplete: every entry whose ticket has not been merged since. */
const outstanding = (context: LeadContext) => context.incomplete.filter((entry) => !isMerged(context, entry.ticket))
// What the lead is shown of them: the ticket and the reason. Which subagent an entry is recorded against is kept
// for the retry keys only, since a release after an abandoned merge is recorded against an implementer that completed.
const reasons = (context: LeadContext) => outstanding(context).map(({ ticket, why }) => ({ ticket, why }))

const lastDispatched = (context: LeadContext) => context.tickets.find((ticket) => ticket.id === context.dispatched.at(-1))
const lastMerging = (context: LeadContext) => context.merging.at(-1)

/** A ticket in words, for the subagent that merges it: the review's fixes are no ticket in the issue tracker. */
const workOf = (ticket: string) => (ticket === REVIEW_FIXES ? 'the fixes for all issues raised by the code review' : `ticket ${ticket}`)

// ---- reading a child ------------------------------------------------------------------------------------------------

/** A child's `output`, narrowed. A child that broke has none. */
const asImplemented = (output: unknown): ImplementerReport | null =>
  typeof output === 'object' && output !== null && 'branch' in output && 'blocked' in output ? (output as ImplementerReport) : null

const worktreesOf = (settled: Collection[]) =>
  settled.flatMap((site) => site.children).flatMap((child) => asImplemented(child.output)?.worktree ?? [])

/**
 * One of the lead's own children, read in the call that names its ticket, and refused while it is still running.
 *
 * `collectChildren` opens only once every child of a site has settled, which is right for the barrier before review
 * and wrong for a frontier: one implementer's work has to merge, and ready what it blocks, while the others are
 * still out. So the lead says which subagent completed, and this reads that one child rather than taking the lead's
 * word. It reads during a call that names the parent, so nothing moves behind a driver (ADR-0008), and a refusal it
 * leads to touches nothing outside the machine (ADR-0007).
 */
const completed = (self: AnyActorRef, key: string, who: string, ticket: string) => {
  const child = (self.getSnapshot() as AnyMachineSnapshot).children[key] as AnyActorRef | undefined
  const snapshot = child?.getSnapshot() as AnyMachineSnapshot | undefined
  if (snapshot?.status === 'active')
    throw new RejectedEvent(
      `The ${who} subagent for "${ticket}" has not completed. Come back to this ticket once it has; ` +
        'if the subagent stopped early, start a fresh one with the same command.',
    )
  return snapshot
}

/** How one ticket's implementer stands: the branch and worktree it completed on, or why it ended blocked. */
const implementerOf = (self: AnyActorRef, context: LeadContext, ticket: string) => {
  const snapshot = completed(self, implementerKey(context, ticket), 'implementer', ticket)
  const report = snapshot?.status === 'done' ? asImplemented(snapshot.output) : null
  const blocked = report ? report.blocked : String(snapshot?.error ?? 'its implementer subagent left no report')
  return { branch: blocked === null ? (report?.branch ?? null) : null, worktree: report?.worktree ?? null, blocked }
}

/** The ticket, merged or with a merger, that already holds this branch or this worktree. */
const holderOf = (context: LeadContext, ticket: string, field: 'branch' | 'worktree', value: string | null) =>
  value === null ? undefined : [...context.merged, ...context.merging].find((merge) => merge[field] === value && merge.ticket !== ticket)

/** How one ticket's merger stands: the commit its merge landed as, or why it was abandoned. */
const mergerOf = (self: AnyActorRef, context: LeadContext, ticket: string) => {
  const snapshot = completed(self, mergerKey(context, ticket), 'merger', ticket)
  const report = snapshot?.status === 'done' ? (snapshot.output as MergeReport) : null
  return report?.commit
    ? { commit: report.commit, abandoned: null }
    : { commit: null, abandoned: report?.abandoned ?? String(snapshot?.error ?? 'its merger subagent left no report') }
}

// ---- guards, hoisted so the run record can name which one ran --------------------------------------------------------

type Guarded = { context: LeadContext }

const ticketIsReady = ({ context }: Guarded) => frontier(context).length > 0
const implementerIsOut = ({ context }: Guarded) => out(context).length > 0
const mergerIsOut = ({ context }: Guarded) => context.merging.length > 0
// From the first merge, as the skill says: a branch with no commits ahead of main can't open one. Whether one is
// wanted is the lead's to say, whenever the user asks.
const draftCanOpen = ({ context }: Guarded) => context.pr === null && context.merged.length > 0
const reviewDue = ({ context }: Guarded) => everyTicketMerged(context) && !context.reviewed
const fixesMerged = ({ context }: Guarded) => everyTicketMerged(context) && context.reviewed
// The skill has no word for a ticket that cannot be finished. Taking it again is always open, so this exit has to be
// too: while a ticket a subagent could not complete is still unmerged, the lead may say the work cannot go on.
// Not while an implementer or a merger is out: work that is built and not merged, or a merge that has landed and not
// been read, would be reported as unmerged with nothing to say what stopped it.
const hasIncomplete = ({ context }: Guarded) =>
  outstanding(context).length > 0 && out(context).length === 0 && context.merging.length === 0
const hasPullRequest = ({ context }: Guarded) => context.pr !== null
// Step 8's "otherwise". A tracker that closes work through PRs has no otherwise: its work closes by the draft PR.
const hasNoPullRequest = ({ context }: Guarded) => context.pr === null && !context.closesThroughPRs

// ---- contracts ------------------------------------------------------------------------------------------------------

/** One of the tickets named. At registration none is, so any name stands in. */
const oneOf = (ids: string[], what: string) => z.object({ ticket: (ids.length ? z.enum(ids) : z.string().min(1)).describe(what) })

/** Every name the context holds must be among those sent, and the refusal says which are not. */
const namingEvery = (field: string, names: string[], left: string, fix: string) => (payload: Record<string, string[]>, ctx: z.RefinementCtx) => {
  const missing = names.filter((name) => !payload[field]?.includes(name))
  if (missing.length) ctx.addIssue({ code: 'custom', path: [field], message: `${left}: ${quoted(missing)}. ${fix}`, params: { about: 'value' } })
}

// Step 3's draft PR, in the skill's own words, less the step number the lead is never shown.
const DRAFT =
  ' If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge ' +
  '(a branch with no commits ahead of main can\'t open one), marked as closing the spec and tickets.'

// Offered from the first merge until step 8 is done, since the skill only asks then whether a draft PR exists.
const draft = transition('pr.draft')({
  guard: draftCanOpen,
  description: 'A draft PR is opened.',
  schema: z.object({ url: z.url().describe('the draft PR you opened, marked as closing the spec and tickets') }),
  actions: assign({ pr: ({ event }) => event.url }),
})

export const implementSpec = createMachine({
  id: 'implementSpec',
  description:
    'Implement the result of /to-spec and /to-tickets in code. The goal is the entire spec implemented on a single ' +
    '**integration branch**, with every ticket resolved the way the issue tracker closes work.',
  actors: { exploration, implementer, merger },
  context: {
    spec: '',
    tickets: [],
    notes: null,
    branch: '',
    closesThroughPRs: false,
    dispatched: [],
    merging: [],
    merged: [],
    incomplete: [],
    pr: null,
    reviewed: false,
    worktrees: [],
    outcome: null,
  },
  output: ({ context }) => ({
    outcome: context.outcome,
    branch: context.branch,
    pr: context.pr,
    merged: context.merged,
    unmerged: context.tickets.map((ticket) => ticket.id).filter((id) => !isMerged(context, id)),
    incomplete: context.incomplete,
  }),
  initial: 'reading',
  states: {
    // Step 1.
    reading: {
      description: 'The spec and tickets are being read.',
      instructions:
        'You have been provided a spec. This spec should have tickets associated with it, describing how to ' +
        'implement the spec. The issue tracker should have been provided to you. If not, tell the user to run ' +
        '`/setup-matt-pocock-skills`. The goal is the entire spec ' +
        'implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes ' +
        'work. The tickets are not a list of steps. They are a **task graph** with blocking relationships between ' +
        'them. This means there is always a **frontier** of tickets which are ready to be grabbed. Read the spec and ' +
        'tickets to understand the task graph. State it: this workflow works the frontier from it, so a blocking ' +
        'relationship left out starts a ticket too early. List every ticket not yet resolved; leave out a ' +
        'blocking relationship to a ticket that is already resolved, since it blocks nothing.',
      on: {
        'graph.submit': {
          target: 'scouting',
          description: 'The spec and tickets are read, and the task graph is understood.',
          schema: z
            .object({
              spec: z.string().min(1).describe('a context pointer to the spec that a fresh subagent can open: a path, an issue or a URL'),
              tickets: z
                .array(
                  z.object({
                    id: z.string().min(1).describe('a context pointer to the ticket that a fresh subagent can open, as the issue tracker names it'),
                    title: z.string().min(1),
                    blockedBy: z.array(z.string().min(1)).describe('the ids of the listed tickets blocking this one; empty if none'),
                  }),
                )
                .min(1),
            })
            .superRefine((payload, ctx) => {
              for (const message of graphFaults(payload.tickets)) ctx.addIssue({ code: 'custom', path: ['tickets'], message, params: { about: 'value' } })
            }),
          actions: assign({
            spec: ({ event }) => event.spec,
            tickets: ({ event }) => event.tickets,
          }),
        },
        'tracker.missing': {
          target: 'untracked',
          description: 'The issue tracker was not provided.',
        },
        'tickets.missing': {
          target: 'unticketed',
          description: 'The spec has no tickets associated with it.',
        },
      },
    },

    // Step 2, which is optional.
    scouting: {
      description: 'The task graph is understood, and an exploration subagent may be used.',
      instructions:
        '(optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant ' +
        'codebase files or external documentation. Ensure the exploration subagent can save files - it should ' +
        'save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets ' +
        '**implementer subagents** focus on implementation rather than exploration.',
      on: {
        'exploration.start': {
          target: 'exploring',
          description: 'An exploration subagent is used to conduct any exploration required by the tickets.',
          schema: z.object({ notesDir: z.string().min(1).describe('a directory outside the repo, accessible by all future subagents, where the exploration subagent can save files') }),
          actions: assign({ notes: ({ event }) => event.notesDir }),
        },
        'exploration.skip': {
          target: 'branching',
          description: 'No exploration subagent is used.',
        },
      },
    },

    exploring: {
      description: 'An exploration subagent is conducting any exploration required by the tickets.',
      entry: spawnChild('exploration', {
        id: 'exploration',
        about: ({ context }) => `exploration subagent for ${context.tickets.length} tickets, notes to be saved in ${context.notes}`,
        input: ({ context }) => ({
          spec: context.spec,
          tickets: context.tickets.map((ticket) => ticket.id),
          notesDir: context.notes ?? '',
        }),
      }),
      instructions:
        'Start every subagent with a fresh context window. Give the exploration subagent the listed command. ' +
        'Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to ' +
        'the spec, tickets, research notes, and previous commits. Don\'t duplicate information already available ' +
        'via pointers. The listed command hands the exploration subagent its own context pointers, to the spec, ' +
        'tickets and the directory you named. Ensure the exploration subagent can save files there.',
      on: {
        'exploration.collect': {
          target: 'branching',
          description: 'The exploration subagent is complete.',
          actions: collectChildren(
            'exploring',
            'exploration',
            // An exploration that saved nothing leaves no directory worth pointing an implementer at.
            assign({
              notes: ({ context, event }) =>
                event.settled.some((site) => site.children.some((child) => (child.output as ExplorationReport | undefined)?.saved)) ? context.notes : null,
            }),
          ),
        },
      },
    },

    // Step 3. The draft PR it also names comes after the first merge, so it is offered from `implementing`.
    branching: {
      description: 'The work needs its integration branch.',
      instructions: 'Create the integration branch.' + DRAFT,
      on: {
        'branch.submit': {
          target: 'implementing',
          description: 'The integration branch is created.',
          schema: z.object({
            branch: z.string().min(1).describe('the integration branch you created'),
            closesThroughPRs: z.boolean().describe('whether the issue tracker closes work through PRs'),
          }),
          actions: assign({ branch: ({ event }) => event.branch, closesThroughPRs: ({ event }) => event.closesThroughPRs }),
        },
      },
    },

    // Steps 4 to 6: the frontier. Nothing here leaves the state and every child is read on its own, so a kick-off is
    // never held back by a merge and a merge never by another. The same words on every arrival.
    implementing: {
      description: 'Implementer subagents work on the frontier of tickets, and once an implementer subagent completes, its work is merged to the integration branch with a merger subagent.',
      // The one thing here the lead did not write: why a subagent could not complete a ticket, in its own words.
      data: ({ context }) => ({ incomplete: reasons(context) }),
      instructions: ({ context }) =>
        'The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. ' +
        'This means there is always a **frontier** of tickets which are ready to be grabbed. A ticket is ready once its ' +
        'blocking tickets are all merged. Start every subagent with a fresh context window. Give it the listed command. ' +
        'Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to ' +
        'the spec, tickets, research notes, and previous commits. Don\'t duplicate information already available ' +
        'via pointers. The listed command hands each subagent its own context pointers. **Implementer subagents** ' +
        'should be run in the background where possible for maximum concurrency. Use a fresh **implementer ' +
        'subagent** for each ticket, each in its own worktree on its own branch. Once an **implementer ' +
        'subagent** completes, ' +
        'merge its work to the integration branch with a **merger subagent**. If this changes the **frontier** of ' +
        'available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for ' +
        'maximum concurrency.' +
        // On the way back from the review, the skill's step 7 sentence again, with the name the fixes go out under.
        (context.reviewed ? ` Fix all issues raised by the code review in a single fresh **implementer subagent**. "${REVIEW_FIXES}" on the frontier is those fixes.` : '') +
        ' `data.incomplete` names each ticket not yet merged that was released, or whose work a merger ' +
        'subagent could not merge, and why. Work a merger subagent could not merge can be merged to the integration branch with a fresh merger subagent until its ticket is released; a released ticket ' +
        'is back on the frontier for a fresh implementer subagent to grab.' +
        (context.pr === null ? DRAFT : ''),
      on: {
        'implementer.kickoff': {
          guard: ticketIsReady,
          description: 'A ticket on the frontier is grabbed: its blocking tickets are all merged.',
          schema: (context) => oneOf(frontier(context).map((ticket) => ticket.id), 'the ticket to kick off an implementer subagent for'),
          actions: [
            assign({ dispatched: ({ context, event }) => [...context.dispatched, event.ticket] }),
            // After the `assign`, so the spawn reads the ticket it just took. `input` is context pointers, as the
            // skill asks: the spec, the ticket, the research notes and the previous commits.
            spawnChild('implementer', {
              id: ({ context }) => implementerKey(context, context.dispatched.at(-1) ?? ''),
              about: ({ context }) => {
                const ticket = lastDispatched(context)
                return ticket?.issues ? 'implementer subagent for the fixes for all issues raised by the code review' : `implementer subagent for ticket ${ticket?.id}: ${ticket?.title}`
              },
              input: ({ context }) => {
                const ticket = lastDispatched(context)
                return {
                  spec: context.spec,
                  ticket: ticket?.id ?? '',
                  issues: ticket?.issues ?? [],
                  integrationBranch: context.branch,
                  notes: context.notes,
                  commits: context.merged.map((merge) => merge.commit),
                }
              },
            }),
          ],
        },
        'ticket.merge': {
          guard: implementerIsOut,
          description: 'An implementer subagent has completed.',
          schema: (context) => oneOf(out(context), 'the ticket whose implementer subagent completed'),
          actions: [
            // Refused unless that implementer finished with a branch and a worktree of its own, so the merger below
            // is never spawned for work that is not there. The branch is kept for the spawn, which is handed
            // context and cannot read a child.
            assign(({ context, event, self }) => {
              const { blocked, branch, worktree } = implementerOf(self, context, event.ticket)
              if (blocked !== null || branch === null)
                throw new RejectedEvent(
                  `The implementer subagent for "${event.ticket}" completed with nothing to merge: ${blocked === null ? 'it reported no branch' : `"${blocked}"`}. ` +
                    'Release the ticket, so that a fresh implementer subagent can grab it.',
                )
              const other = holderOf(context, event.ticket, 'branch', branch)
              if (other)
                throw new RejectedEvent(
                  `The implementer subagent for "${event.ticket}" reported the branch "${branch}", which is the branch of "${other.ticket}". ` +
                    'Use a fresh implementer subagent for each ticket, each in its own worktree on its own branch. Release the ticket, so that a fresh implementer subagent can grab it.',
                )
              const sharer = holderOf(context, event.ticket, 'worktree', worktree)
              if (sharer)
                throw new RejectedEvent(
                  `The implementer subagent for "${event.ticket}" reported the worktree "${worktree}", which is the worktree of "${sharer.ticket}". ` +
                    'Use a fresh implementer subagent for each ticket, each in its own worktree on its own branch. Release the ticket, so that a fresh implementer subagent can grab it.',
                )
              return { merging: [...context.merging, { ticket: event.ticket, branch, worktree }] }
            }),
            spawnChild('merger', {
              id: ({ context }) => mergerKey(context, lastMerging(context)?.ticket ?? ''),
              about: ({ context }) => `merger subagent for ${workOf(lastMerging(context)?.ticket ?? '')}`,
              input: ({ context }) => ({
                work: workOf(lastMerging(context)?.ticket ?? ''),
                branch: lastMerging(context)?.branch ?? '',
                integrationBranch: context.branch,
              }),
            }),
          ],
        },
        // The skill has an implementer per ticket and no word for one whose work cannot be built or merged. The
        // reason is kept, and the ticket goes back on the frontier for a fresh implementer.
        'ticket.release': {
          guard: implementerIsOut,
          description: 'An implementer subagent completed with nothing to merge, or its work could not be merged.',
          schema: (context) => oneOf(out(context), 'the ticket to put back on the frontier'),
          actions: assign(({ context, event, self }) => {
            const { blocked, branch, worktree } = implementerOf(self, context, event.ticket)
            const last = context.incomplete.filter((entry) => entry.ticket === event.ticket).at(-1)
            const unmergeable = branch !== null && last?.by === 'merger'
            const shared = holderOf(context, event.ticket, 'branch', branch) !== undefined
            const sharing = branch !== null && holderOf(context, event.ticket, 'worktree', worktree) !== undefined
            if (blocked === null && branch !== null && !unmergeable && !shared && !sharing)
              throw new RejectedEvent(`The implementer subagent for "${event.ticket}" completed with work to merge. Once an implementer subagent completes, merge its work to the integration branch with a merger subagent.`)
            const why =
              blocked ??
              (unmergeable
                ? 'released after its merge was abandoned'
                : shared
                  ? `it reported "${branch}", another ticket's branch, as its own`
                  : sharing
                    ? `it reported "${worktree}", another ticket's worktree, as its own`
                    : 'its implementer subagent reported no branch')
            return {
              dispatched: context.dispatched.filter((id) => id !== event.ticket),
              incomplete: [...context.incomplete, { ticket: event.ticket, by: 'implementer' as const, why }],
            }
          }),
        },
        // Each merge lands on its own, read off its merger as an implementer is read, so one merge readies what it
        // blocked while the other merger subagents are still out.
        'merge.land': {
          guard: mergerIsOut,
          description: 'A merger subagent has completed.',
          schema: (context) => oneOf(context.merging.map((merge) => merge.ticket), 'the ticket whose merger subagent completed'),
          actions: assign(({ context, event, self }) => {
            const { commit, abandoned } = mergerOf(self, context, event.ticket)
            const { branch = '', worktree = null } = context.merging.find((merge) => merge.ticket === event.ticket) ?? {}
            const merging = context.merging.filter((merge) => merge.ticket !== event.ticket)
            return commit !== null
              ? { merging, merged: [...context.merged, { ticket: event.ticket, branch, worktree, commit }] }
              : { merging, incomplete: [...context.incomplete, { ticket: event.ticket, by: 'merger' as const, why: abandoned }] }
          }),
        },
        'pr.draft': draft,
        // The barrier the frontier does not have: review waits for every subagent, and collects them all.
        'tickets.complete': {
          guard: reviewDue,
          target: 'reviewing',
          description: 'All tickets are complete.',
          actions: [
            collectChildren('implementing', 'implementer', assign({ worktrees: ({ event }) => [...new Set(worktreesOf(event.settled))] })),
            collectChildren('implementing', 'merger'),
          ],
        },
        // Two events on complementary guards, not a second review: the skill reviews once.
        'spec.close': {
          guard: fixesMerged,
          target: 'closing',
          description: 'All issues raised by the code review are fixed, and the fixes are merged.',
          actions: [
            collectChildren(
              'implementing',
              'implementer',
              assign({ worktrees: ({ context, event }) => [...new Set([...context.worktrees, ...worktreesOf(event.settled)])] }),
            ),
            collectChildren('implementing', 'merger'),
          ],
        },
        'spec.stall': {
          guard: hasIncomplete,
          target: 'stalled',
          description: 'Some work cannot be completed, and the spec cannot be implemented without it.',
          actions: [
            // Only the worktrees of merged tickets: unmerged work exists nowhere else, so it is not listed.
            collectChildren(
              'implementing',
              'implementer',
              assign({
                worktrees: ({ context }) => [...new Set([...context.worktrees, ...context.merged.flatMap((merge) => merge.worktree ?? [])])],
              }),
            ),
            collectChildren('implementing', 'merger'),
          ],
        },
      },
    },

    // Step 7.
    reviewing: {
      description: 'All tickets are complete, and the integration branch needs its code review.',
      instructions: ({ context }) =>
        'Once all tickets are complete, call the Skill tool with `code-review` on the integration branch. Fix all issues raised by the code ' +
        'review in a single fresh **implementer subagent**. Sending the issues puts those fixes on the frontier as "' + REVIEW_FIXES + '", ' +
        'for that implementer subagent.' +
        (context.pr === null ? DRAFT : ''),
      on: {
        'pr.draft': draft,
        'review.issues': {
          target: 'implementing',
          description: 'The code review raised issues.',
          schema: z.object({ issues: z.array(z.string().min(1)).min(1).describe('all issues raised by the code review, each as the review raised it') }),
          // The fixes go out as one more ticket, blocked by nothing, so a single fresh implementer builds them in
          // its own worktree and a merger merges its work, exactly as for any ticket.
          actions: assign({
            reviewed: () => true,
            tickets: ({ context, event }) => [
              ...context.tickets,
              { id: REVIEW_FIXES, title: 'Fix all issues raised by the code review', blockedBy: [], issues: event.issues },
            ],
          }),
        },
        'review.clean': {
          target: 'closing',
          description: 'The code review raised no issues.',
          // Stated, not stored: the commit is the artefact that says the review ran on the integration branch.
          schema: z.object({ tip: z.string().min(7, 'send at least 7 characters of the sha of the integration branch commit the code review ran on').describe('the integration branch commit the code review ran on') }),
        },
      },
    },

    // Step 8: with no draft PR, the skill reports the integration branch here, before the cleanup.
    closing: {
      description: 'The spec is implemented on the integration branch, and the work needs closing.',
      // A tracker that closes work through PRs with no draft PR yet is offered neither half of step 8, only the
      // draft PR, so it is shown only the skill's sentence for that.
      instructions: ({ context }) =>
        context.closesThroughPRs && context.pr === null
          ? DRAFT.trim()
          : 'If a draft PR exists, mark it ready for review. Otherwise, resolve each ticket the way the issue ' +
            'tracker closes work, and report the integration branch.' +
            (context.pr === null ? DRAFT : ''),
      on: {
        'pr.draft': draft,
        'pr.ready': {
          guard: hasPullRequest,
          target: 'cleaning',
          description: 'A draft PR exists, and is marked ready for review.',
        },
        'tickets.resolve': {
          guard: hasNoPullRequest,
          target: 'cleaning',
          description: 'No draft PR exists: each ticket is resolved the way the issue tracker closes work, and the integration branch is reported.',
          schema: ({ tickets }) => {
            const ids = tickets.filter((ticket) => !ticket.issues).map((ticket) => ticket.id)
            return z
              .object({ resolved: z.array(ids.length ? z.enum(ids) : z.string().min(1)).describe('the tickets you resolved, by id') })
              .superRefine(namingEvery('resolved', ids, 'not yet resolved', 'Resolve each ticket the way the issue tracker closes work.'))
          },
        },
      },
    },

    // Step 9.
    cleaning: {
      description: 'The implementer subagent worktrees are not yet cleaned up.',
      // Each path was reported by the implementer that worked in it, and the lead never saw one.
      data: ({ context: { worktrees } }) => ({ worktrees }),
      instructions:
        'Clean up all **implementer subagent** worktrees. `data.worktrees` lists each one an implementer subagent ' +
        'reported as its own.',
      on: {
        'worktrees.clean': {
          target: 'complete',
          description: 'All implementer subagent worktrees are cleaned up.',
          schema: ({ worktrees }) =>
            z
              .object({ cleaned: z.array(z.string().min(1)).describe('the worktrees you cleaned up, by path') })
              .superRefine(namingEvery('cleaned', worktrees, 'not yet cleaned up', 'Clean up all implementer subagent worktrees.')),
        },
      },
    },

    // Each ending names itself on entry and says its own last word: only `complete` is the spec implemented.
    complete: {
      type: 'final',
      description: 'The entire spec is implemented on a single integration branch.',
      entry: assign({ outcome: () => 'complete' as const }),
      instructions: 'Every step is done, and nothing further is offered here. Stop.',
    },

    // Not in the skill, which has no word for work that cannot go on.
    stalled: {
      type: 'final',
      description: 'The spec is not implemented, and some work could not be completed.',
      entry: assign({ outcome: () => 'stalled' as const }),
      data: ({ context }) => ({ worktrees: context.worktrees, incomplete: reasons(context) }),
      // With only the review's fixes outstanding, every ticket is merged, and there is none to leave open.
      instructions: ({ context }) =>
        (outstanding(context).every((entry) => entry.ticket === REVIEW_FIXES)
          ? 'Report the integration branch as it stands: every ticket is merged, and the fixes for all issues ' +
            'raised by the code review are not, for the reason `data.incomplete` names. Say plainly that the spec ' +
            'is not implemented, so nobody reads the branch as finished. Leave any PR a draft. '
          : 'Report the integration branch as it stands: which tickets are merged, which are not, and what stopped ' +
            'them. `data.incomplete` names each ticket that was released, or whose work a merger subagent could not merge, and why. Say plainly that the spec is not implemented, so nobody reads the ' +
            'branch as finished. Leave the unmerged tickets open and any PR a draft. ') +
        '`data.worktrees` lists ' +
        'implementer subagent worktrees of merged tickets: clean up those, and leave the rest in place, since ' +
        'unmerged work exists nowhere else.',
    },

    untracked: {
      type: 'final',
      description: 'The issue tracker was not provided.',
      entry: assign({ outcome: () => 'untracked' as const }),
      instructions: 'Tell the user to run `/setup-matt-pocock-skills`.',
    },

    // Not in the skill, which says only that the spec should have tickets.
    unticketed: {
      type: 'final',
      description: 'The spec has no tickets associated with it.',
      entry: assign({ outcome: () => 'unticketed' as const }),
      instructions: 'Tell the user this spec should have tickets associated with it, describing how to implement the spec, and has none.',
    },
  },
})
