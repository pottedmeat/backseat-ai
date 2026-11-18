import { implementSpec } from './implement-spec.ts'

/**
 * The catalog: what an agent may create, under the name it creates it by. `exploration`, `implementer` and `merger`
 * are absent on purpose: each is reached only by being spawned, and being missing from here is the whole of what
 * keeps it out of the catalog. They are still registered, because the lead's roster names them.
 */
export default { 'implement-spec': implementSpec }
