# The runtime is exported for tests only

A project with a machine of any size needs to check it without running it for real: that a guard refuses, that a schema asks for the right fields, that an instruction says what the tool prints. That takes four things the bin can't give. The machine has to be built with effects the test chose, where the bin loads the catalog as authored. Its actors have to live in memory, where the bin keeps a run directory. Its ids have to be predictable. And a response has to come back as an object, where the bin prints text. This package's own tests have all four, by importing the runtime from source. A project that installs the package had no import that reached it: 0.1.1 built the runtime into `dist` and named only `backseat-ai` and `backseat-ai/cli` in `exports`.

**`backseat-ai/testing` exports what a test needs to drive a machine in-process, and the runtime is not exported otherwise.** It carries `createRuntime`, the two stores (`memoryStore` and `fileStore`), the functions that print a response (`render`, `renderSummary`, `renderRejection`, `renderDescription`, `renderSchema`), `setCurrentRun`, and the types of what they take and return.

We considered exporting the whole runtime as `backseat-ai/runtime`, for any front that isn't the bin. We didn't, for three reasons:

- **A runtime alone is not a safe way to run real work.** The trace, the lock, the pin of the code a run started with and the move of a finished run are the bin's, not `createRuntime`'s. A front built on the runtime gets none of them unless it rebuilds each.
- **It goes against how a catalog is read.** Everything that reads a project's machines runs through its `cli.ts` ([ADR-0012](0012-the-project-cli-names-the-catalog.md)), and the tool is the agent's surface ([ADR-0001](0001-cli-targets-agents-not-humans.md)). A second front is a second surface.
- **It would make every internal a promise.** The runtime's index exports the pin, the trace, the locator and the spawn notes among some sixty names. Exported, each could no longer change freely.

The name says what it is for, so a reader who finds `createRuntime` there knows a run made with it has no trace, lock or pin. `fileStore` is included because a test may need to check that an actor survives being read back by a second runtime, which a memory store can't show. `setCurrentRun` is included because a machine's own actions may call `currentRun()` or `scratchDir()`, which throw until a run is set. The bin sets it on every call; in a test, the test does.

The cost is that these names are now public, and a change to a `Summary` or to what `renderSummary` prints can break a project's tests. That was already true of the printed text, which a project's instructions quote.
