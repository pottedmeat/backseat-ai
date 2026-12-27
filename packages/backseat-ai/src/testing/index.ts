// `backseat-ai/testing`: what a project's tests import to drive its machines in-process — a runtime built from machine
// values, with the store and the ids the test chooses, answering in the objects the bin prints and the functions that
// print them. Not a front for real work: the trace, the lock and the pin are the bin's, so a run made here has none
// (ADR-0020).
export { createRuntime } from '../runtime/runtime.js'
export type { Description, Rejection, Runtime, RuntimeOptions, Summary } from '../runtime/runtime.js'
export { memoryStore } from '../runtime/registry.js'
export type { Store } from '../runtime/registry.js'
export { fileStore } from '../runtime/file-store.js'
export { render, renderDescription, renderRejection, renderSummary } from '../runtime/render.js'
export { renderSchema } from '../runtime/schema.js'
