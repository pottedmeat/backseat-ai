# implement-spec

The `implement-spec` skill as four Backseat machines. A lead (`implement-spec`) reads a spec's tickets as a task
graph, works its frontier with one implementer subagent per ticket, merges each finished ticket onto one integration
branch, reviews the branch, and closes the work out. Three machines are reached only by being spawned: `exploration`,
`implementer` and `merger`, each driven by one fresh subagent.

The claim this demo proves: **the frontier is the machine's, not the agent's memory.** The lead states the graph once
and never holds it again. A ticket is offered for kick-off once every ticket blocking it is merged, and not before, and
"merged" is read off the merger's own machine, not taken from the lead. What a merger says is still its word: the
machine has no shell to check a commit with.

Run it from the repo root:

```sh
pnpm install && pnpm build          # from the repo root
cd demos/implement-spec
pnpm typecheck
node cli.ts --drive                  # the catalog
node cli.ts --drive create implement-spec
```

The machines have no network and no shell
([ADR-0009](../../docs/adr/0009-the-workflow-asks-for-a-search-it-does-not-provide.md)). They never create a branch, a
worktree or a pull request. Each state names the act. Where its schema asks for a commit, a new branch or worktree,
saved notes or the draft PR, it asks for the act's result, not whether it was done.

## The frontier does not wait

`collectChildren` opens only once every child of a spawn site has settled. That is the barrier before review, and it
is the wrong shape for a frontier: one implementer's work has to merge, and ready what it blocks, while the others are
still out.

So the lead says which subagent completed, and the machine checks instead of taking its word:

```ts demos/implement-spec/implement-spec.ts
const completed = (self: AnyActorRef, key: string, who: string, ticket: string) => {
  const child = (self.getSnapshot() as AnyMachineSnapshot).children[key] as AnyActorRef | undefined
  const snapshot = child?.getSnapshot() as AnyMachineSnapshot | undefined
```

`ticket.merge`, `ticket.release` and `merge.land` each read that one child in an `assign`, and refuse by throwing
`RejectedEvent` ([ADR-0007](../../docs/adr/0007-an-action-may-refuse-the-event-it-runs-for.md)). A subagent still
running is refused by all three. An implementer that completed with a branch is merged, and released only when its
merge was abandoned or its branch or worktree is another ticket's. One that ended blocked can only be released.
Refusing to merge or to release an implementer that has completed names the other move. The read happens in a call that names the parent,
so nothing moves behind a driver ([ADR-0008](../../docs/adr/0008-an-actor-never-changes-under-its-driver.md)).

This is where the demo reaches past the surface, for implementers and for mergers. A child's output is otherwise
read only through a collection, and this reads it off the snapshot. Collecting one settled child would say the same
thing in the surface's own terms, and Backseat has no way to write that yet.

Nothing on the frontier leaves `implementing`. A kick-off, a merge, a release, a landing and the draft PR are all moves that
stay there, and each merge lands on its own, so none holds another back. Every subagent is still collected, at the
barrier: `tickets.complete`, `spec.close` and `spec.stall` each wait for all of them, so the run never moves on over
a subagent that is still out.

## What it is measured against

[`skills/engineering/implement-spec/SKILL.md`](https://github.com/mattpocock/skills/blob/5863806dd4e15c63174bee4e7515a4256792ecfa/skills/engineering/implement-spec/SKILL.md)
in `mattpocock/skills`, pinned at commit `5863806d`. The skill is prose and this is structure, so comparing them is a
translation table, as it is for [`deep-research`](../deep-research/README.md). For each thing the skill tells an agent
to do, the machine **forces** it, **offers** it, **instructs** it in the skill's own words, or **adds** something the
skill leaves out. Where the machine forces a claim it cannot check, the row says what is stated. Matching means no
undocumented divergence.

| The skill says | The machine |
| --- | --- |
| "You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec." | **Instructs**, at `reading`. A spec with no tickets is the `unticketed` ending, below. |
| "The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`." | **Instructs**, at `reading`. **Offers the ending**: `tracker.missing` ends the run at `untracked`, whose last word is the sentence less "If not". Noticing there is no tracker is the lead's. The skill does not say to stop: the ending is the machine's, since everything after needs the tracker. |
| "The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work." | **Instructs**, at `reading` and in the machine's description. The single branch is held: it is stated once and never changed. "Every ticket resolved" is forced only on step 8's "otherwise", below. |
| "1. Read the spec and tickets to understand the task graph." | **Forces a stated graph.** `graph.submit` takes the graph as the lead states it, the spec as a context pointer and each ticket as its id, title and blockers, and refuses a ticket listed twice, a blocker that is no ticket, and tickets held up by a cycle, naming each. |
| "The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed." | **Instructs**, at `reading` and `implementing`. **Forces** the frontier. `implementer.kickoff` is offered while a ticket's blockers are all merged and no implementer subagent holds it, and takes only a ticket on the frontier. The lead grabs the one it chooses. |
| "Start every subagent with a fresh context window." | **Instructs**, on every arrival in a state that spawns. |
| "Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers." | **Forces** what the machine hands over. An implementer subagent's input is those pointers: the spec, its ticket (for the fixes, `review-fixes`, which it is not shown), the research notes, and every commit merged so far, with the integration branch's name and, for the fixes, the review's issues as text. What a subagent hands back is forced sparse too: whether notes were saved, a branch and a worktree, a merge commit, or a reason. The lead says which subagent completed, and the machine reads the result off that subagent. What the lead adds in its own words is **instructed**. |
| "**Implementer subagents** should be run in the background where possible for maximum concurrency." | **Instructs**, with the qualifier. |
| "2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration." | **Forces the choice.** `scouting` offers the exploration and the skip. The lead names the directory and is told to ensure the subagent can save files there. That it is outside the repo, and that the notes are markdown, are **instructed** and not checked. Implementer subagents are pointed at it only if notes were saved; mergers are not pointed at it. The exploration is collected before the integration branch is created, so no implementer subagent starts while it runs, and it is not offered again. |
| "3. Create the integration branch." | **Forces a stated branch**, at `branching`: `branch.submit` takes its name. |
| "If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets." | **Forces** the tracker's half: `branch.submit` asks whether the issue tracker closes work through PRs, and when it does, step 8's "otherwise" is not offered, so the run closes only by a PR. **Forces the earliest time**: `pr.draft` is offered only from the first merge, and is forced only at `closing`, for a tracker that closes work through PRs. Until one is opened the skill's sentence is shown. Whether the user asked stays the lead's to judge, so a user who asks late is covered. |
| "4. Use a fresh **implementer subagent** for each ticket, each in its own worktree on its own branch." | **Forces** one implementer subagent per ticket at a time; a released ticket gets another. That each is fresh is **instructed**. Refuses the integration branch as an implementer subagent's own. `ticket.merge` refuses a branch or a worktree that a merged or merging ticket already reported, and the lead releases the ticket for a fresh implementer subagent. |
| "Each implementer subagent: - confirms its worktree is based on the integration branch before starting, and resets onto it if not; - calls the Skill tool with `tdd` to build the ticket; - merges the integration branch tip into its own branch before reporting done" | **Forces** the order: `basing`, `building`, `syncing`. Each asks for a commit, which is stated and not checked. Calling `tdd` and resetting are **instructed**. |
| "5. Once an **implementer subagent** completes, merge its work to the integration branch with a **merger subagent**." | **Forces.** `ticket.merge` spawns one `merger` for work an implementer subagent reported on its own branch, and `merge.land` reads that merger once it has completed. |
| "6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency." | **Offers.** Landing one merge readies what it blocked at once, whatever other mergers are still out, and those tickets are offered. Kicking each off is **instructed**. |
| "7. Once all tickets are complete, call the Skill tool with `code-review` on the integration branch." | **Forces** the timing: `tickets.complete` is hidden until every ticket is merged, and waits for every subagent. **Instructs** the skill call. The step's next sentence is shown here too, with the machine's word that sending the issues puts the fixes on the frontier as `review-fixes`. |
| "Fix all issues raised by the code review in a single fresh **implementer subagent**." | **Forces** one more ticket, blocked by nothing, holding all the issues, so one implementer subagent fixes them and one merger merges its work. Back at `implementing`, where that implementer subagent is started, the lead is shown the skill's sentence again, with `review-fixes` named as those fixes. The implementer subagent is told to call the Skill tool with `tdd` to fix them, as step 4 has each implementer subagent do. One whose fixes cannot be built or merged hands them to a second. The review is not run again. |
| "8. If a draft PR exists, mark it ready for review. Otherwise, resolve each ticket the way the issue tracker closes work, and report the integration branch." | **Forces** which: `pr.ready` needs a draft PR, and `tickets.resolve` needs none and a tracker that does not close work through PRs. Both are read when step 8 is done, so a draft opened as late as `closing` still counts. A tracker that closes work through PRs with no draft PR yet is offered only `pr.draft`, and is shown only the draft PR sentence. `tickets.resolve` takes the tickets the lead says it resolved, and refuses a list that leaves a ticket out or names one that is not. The review's fixes are not among them: no ticket in the issue tracker names them. |
| "9. Clean up all **implementer subagent** worktrees." | **Forces a stated list** of the ones reported. `cleaning` shows every worktree an implementer subagent reported, less one whose subagent broke and left no report, and `worktrees.clean` takes the ones the lead says it cleaned up, refusing a list that leaves one out. One that blocked before confirming its worktree reported none, and is not listed. |

What the machine adds, because the skill has no word for work that fails, and a workflow whose only ending is success
asks for things an agent may not have:

- **`unticketed`.** A spec with no tickets ends the run, telling the user so. The skill names no remedy, and neither
  does the ending.
- **An exploration that saves nothing.** `exploration.abandon` is open to every exploration subagent, and its
  description names two cases: tickets that require no exploration, and notes that cannot be saved there. The run goes on, and implementer subagents are pointed at no notes.
- **A blocked implementer.** `work.block` is open from every implementer state. The lead releases the ticket, its
  reason is shown as `data.incomplete` until the ticket is merged, and the ticket goes back on the frontier for a fresh implementer.
- **An abandoned merge.** A merger that cannot merge says why. The work can be given a fresh merger, or the ticket
  released for a fresh implementer when the branch itself has to be rebuilt.
- **`stalled`.** While a ticket a subagent could not complete is still unmerged and no implementer or merger
  subagent is out, so that every ticket kicked off is merged or released, `spec.stall`
  is offered beside trying again, even with other tickets still ready, and after a single attempt. It ends the run
  saying the spec is not implemented. It can be reached before the review, or after it once the review's fixes have
  failed. Its last word is the machine's own: report the integration branch as it stands, which tickets are merged
  and what stopped the rest, leave the unmerged tickets open and any PR a draft, and clean up the worktrees it
  lists, leaving the rest in place, since unmerged work exists nowhere else. With only the review's fixes outstanding it says every ticket is merged, and names no ticket to leave open. Those are of merged tickets: before the review, the attempt that merged; after it, every attempt collected
  when the review began, released ones included. That cleanup is instructed and not asked back.
- **A reason for every subagent failure.** `work.block`, `merge.abandon` and `exploration.abandon` each ask why. An
  implementer subagent's and a merger's reasons are shown to the lead, as a ticket and a reason, until the ticket is merged; an exploration subagent's is not kept. A release after an abandoned merge, or of a ticket whose branch or worktree is another ticket's, is given a reason in the machine's words.
  `spec.stall` asks the lead for none: the reasons already recorded stand. A subagent that breaks is read the same
  way: an implementer as blocked, a merger as abandoned, an exploration as having saved nothing. Its reason is the error it broke with, or the machine's own words if it left none.

What is left of the difference:

- **Claims are stated, not checked.** The machine has no shell, so a worktree path, a branch, a base commit, the commit holding the work, a merged tip, a merge commit and the note files are
  what the subagent says they are, and the integration branch, whether the issue tracker closes work through PRs,
  the PR's URL, the commit a clean review ran on, the tickets resolved and the worktrees cleaned up are what the lead
  says they are. A review that raises issues is asked for no commit, and `pr.ready` is asked for nothing. The
  integration branch tip an implementer subagent merged in is not compared with the merges the machine knows of. Only its branch and worktree are checked: the branch may not be the integration
  branch, and neither may be one a merged or merging ticket reported. A released ticket's are not held against a
  later one.
- **Some of what is asked for is not kept.** The note files, the base commit, the commit that holds the work, the
  merged tip and the commit a clean review ran on are each what only doing the act produces. The skill asks for none
  of them back.
- **A fresh context window and the background are instructed only.** The machine cannot tell who drives a child, so
  one agent driving several is not refused.
- **A subagent that stops early is replaced on the same child.** The refusal for an implementer or merger
  subagent still running tells the lead to start a fresh subagent with the same command, which carries on from where
  that child stands: an implementer is shown the worktree and branch the child already confirmed. An exploration
  subagent has no such refusal: `exploration.collect` is not offered while it runs, and the runtime says only that no
  move is offered until the lead's subagents finish their workflows, or, if it is sent anyway, that the subagent has
  not finished and to send it again once it has.
- **The fixes go the way a ticket does.** The skill says only that review issues are fixed in an implementer
  subagent, and step 4 says what each implementer subagent does. This machine has one implementer, so the fixes go
  through `basing`, `building` with `tdd`, and `syncing`, in a worktree and on a branch of their own, and a merger
  merges them.
- **The fixes can be taken again.** The skill asks for a single fresh implementer subagent for the fixes. One that
  ends blocked, or whose work cannot be merged, is released like any other, and a second takes its place.
- **Retries have no limit.** A released ticket or an abandoned merge can be taken again any number of times.
- **The lead's own acts have no failure exit.** `spec.stall` is offered only at `implementing`, for work a subagent
  could not complete. An integration branch that cannot be created at `branching`, a `code-review` that cannot run at
  `reviewing`, a draft PR that cannot be opened or marked ready or a ticket that cannot be resolved at `closing`, and a
  worktree that cannot be removed at `cleaning` leave the run where it is. On a tracker that closes work through PRs,
  `closing` offers only `pr.draft` until one is opened. The skill has no word for these either.
- **`review-fixes` is the machine's own ticket id.** `graph.submit` refuses a ticket the issue tracker names that,
  and says to point to it another way, such as its URL.
- **A blocker must be a listed ticket.** One outside the spec that is not yet resolved has to be listed, which puts it in
  scope, or its blocking relationship left out. Waiting on it is not offered.
- **Tickets that block each other cannot be submitted.** The skill says there is always a frontier, so `graph.submit`
  refuses tickets held up by a cycle. A tracker whose tickets really are in one has no fitting ending at `reading`: the graph
  goes through only with a blocking relationship left out, and otherwise the run stays at `reading`.
- **A spec whose tickets are all resolved has nothing to list**, and ends as `unticketed`, which tells the user it
  has none. The lead is not told to take that exit for it.
- **A draft PR closes the run without resolving a ticket.** Step 8 is followed as written: if a draft PR exists it
  is marked ready, and nothing else. On a tracker that does not close work through PRs, that ends the run short of
  the goal's "every ticket resolved the way the issue tracker closes work". `pr.draft` is offered whether or not
  anyone asked for one.
- **A draft PR opened at `closing` is marked ready at once**, so it was never a draft while the work went on. The
  sentence shown there still says "after the first merge", though every merge is done by then.
- **The integration branch may be `main`.** Its name is stated and not checked, and the machine does not know which
  branch is the default.
- **A ticket released after an abandoned merge is listed twice** in `data.incomplete`: the merger's reason, and the
  release. The lead is shown each as a ticket and a reason, not which subagent it is recorded against.
- **"Ready" and "complete" mean merged.** The skill defines neither. The lead is told "A ticket is ready once its
  blocking tickets are all merged", which is the machine's sentence, and `tickets.complete` opens once every ticket is
  merged.
- **Any number of mergers can be out at once.** The skill does not say whether merges take turns.
- **State and event names are the machine's.** `scouting`, `syncing`, `ticket.merge` and `graph.submit` are not the
  skill's words. What an agent is told in each uses them.
- **State and event descriptions say what is true, not what to do.** A state's or event's `description` is read as a
  heading while choosing a move, so the skill's sentences there keep its words but not its imperative or its bold:
  step 5's "merge its work" becomes "its work is merged". The imperative reaches the agent verbatim in the instructions.
- **Refusals are plain text.** A refusal that quotes the skill keeps its words but not its bold. The one at
  `tickets.resolve` keeps only the clause it checks: "resolve each ticket the way the issue tracker closes work".
- **"Blocked" names two things.** The skill's blocking relationships are between tickets. `work.block` and the
  `blocked` ending are the machine's names for an implementer subagent that cannot go on. What the lead is told of
  one says it "completed with nothing to merge".
- **A subagent is addressed as "you".** The skill's "conduct any exploration required by the tickets", "each in its
  own worktree on its own branch", "confirms its worktree", "calls the Skill tool with `tdd`", "it should save its
  markdown notes", "merges the integration branch tip into its own branch", "merge its work to the integration branch"
  and "This lets implementer subagents focus on implementation rather than exploration" reach the subagent in the
  second person. The last is shown to an implementer at `building` only when notes were saved, and is kept as the
  skill words it at `scouting` and for the exploration subagent. The lead is not shown step 4's three bullets: at
  `implementing` it is shown the step's first sentence only.
- **Some sentences are the machine's own.** Beside the skill's, an agent is told how to use the machine: to state the
  graph, since the machine works the frontier from it and a blocking relationship left out starts a ticket too early,
  list every ticket not yet resolved and leave out blocking relationships to tickets already resolved, to give each
  subagent the listed command, what each `data` field holds, which subagent it is, and that it is done. The lead is told that work a merger subagent could not
  merge can go to a fresh merger subagent until its ticket is released, and that a released ticket is back on the
  frontier for a fresh implementer subagent, and at `reviewing` that sending the review's issues puts the fixes on the
  frontier. A blocked implementer subagent is told to leave its worktree as
  it is, and a merger that abandons to leave the integration branch as it found it.
- **Any agent can start it.** The skill sets `disable-model-invocation: true`, so only the user invokes it. The
  machine is in the catalog, and `create` does not ask who is calling.
- **Implementer and merger endings say "this actor's output".** That is Backseat's word, as in [`one-value`](../one-value).
- **"marked as closing the spec and tickets" is asked for and not captured.** `pr.draft` takes the PR's URL.
- **Review issues are passed on as text.** `code-review` saves no report to point at, so the lead passes each issue
  on as the review raised it, which sets "Don't duplicate information already available via pointers" aside where no
  pointer exists. Nothing can check the list is whole.
- **Mergers get no pointers beyond the branch.** A merger is handed whose work it is, the branch and the integration
  branch.
- **The reported branch is not captured.** Where no draft PR exists, step 8 tells the lead to report the integration branch. The machine holds
  it in its output and does not ask for the report back.
- **"In step 5" is left out** of the draft PR sentence, since the lead is never shown step numbers.

## Not recorded

Unlike `deep-research`, this demo has no recorded run and no test. It was driven by hand through the CLI, with every
child driven from the same shell: both endings from `reading`, the exploration, two mergers out with one landing
before the other, a branch reported twice, a blocked implementer and an abandoned merge each released and taken
again, the stalled ending, the review's fixes, and the complete ending by each of step 8's branches, with the draft PR
opened during `implementing` and as late as `closing`.

Since then a worktree reported twice has been refused and released, and a tracker that closes work through PRs has
been closed by `pr.ready` with `tickets.resolve` not offered.

After the wording was brought back to the skill's, two runs were driven again: an abandoned exploration, a review
that raised issues, and a tracker that closes work through PRs reaching `closing` with no draft PR, where only the
draft PR sentence was shown until one was opened; and a tracker that does not, where a clean review was followed by
`tickets.resolve` refusing a list that left a ticket out.

After a second round of audits, three runs were driven: a graph with a cycle refused; a blocked implementer refused
a merge and released, `spec.stall` refused while a merger was out and taken once its merge had landed, listing the
merged ticket's worktree only; and a review that raised issues, where `implementing` named `review-fixes`. A merge
that landed unread at a stall, which that guard now prevents, was not driven before the change.

After the fixes were given `tdd` and `unticketed` lost its remedy, these were driven: the `unticketed` ending; a
review's fixes built, with an abandoned merge released and a fresh merger started; and a stall with only the fixes
outstanding, and one with a ticket outstanding.

After a third round of audits, one run was driven: the exploration skipped under its new description; an
implementer shown its worktree and branch at `building` and `syncing`; a blocked implementer refused a merge with its
reason quoted, and released; `spec.stall` not offered while another implementer's built work was unmerged, nor while
its merger was out, and taken once that merge had landed. A fresh subagent taking over a stopped child was not driven.

After a fourth round of audits changed wording only, one run was driven: `reading` asking for every ticket not yet
resolved; an abandoned exploration; an implementer told at `building` that the notes let it focus on implementation,
and at `built` that stopping reports done; a blocked implementer and an abandoned merge, both released; and the
stall that followed, naming what `data.incomplete` holds. The new `cleaning` description was not driven.

After a fifth round of audits changed wording only, two runs were driven: an implementer shown the new `syncing`
description; `reviewing` saying that sending the issues puts the fixes on the frontier, and a second fixing
implementer refused while the first was out; the fixes blocked, released and stalled, with the ending saying the spec
is not implemented; and, on a tracker that does not close work through PRs, a list leaving out a ticket refused as
not yet resolved, the `cleaning` description shown, and a list leaving out a worktree refused as not yet cleaned up.
