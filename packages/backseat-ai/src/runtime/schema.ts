import { z } from 'zod'

export type PayloadIssue = { path: string; message: string }

export type AnyObjectSchema = z.ZodObject<any>

export type SchemaMeta<TContext = any> = AnyObjectSchema | ((context: TContext) => AnyObjectSchema)

function isObjectSchema(value: unknown): value is AnyObjectSchema {
  return value instanceof z.ZodObject
}

/** A declared schema is a zod object schema or a function of context returning one (checked at resolution). */
export function isSchemaMeta(value: unknown): value is SchemaMeta {
  return isObjectSchema(value) || typeof value === 'function'
}

/** Apply a context-derived schema to the actor's current context; `where` names the declaration if it misbehaves. */
export function resolveSchema(schema: SchemaMeta | undefined, context: unknown, where: string): AnyObjectSchema | undefined {
  if (typeof schema !== 'function') return schema
  const resolved = schema(context)
  if (!isObjectSchema(resolved)) throw new Error(`meta.schema on ${where} must return a zod object schema`)
  return resolved
}

/** The contract for "send E to reach T" is T's schema extended by E's; either side optional. */
export function mergeSchemas(target?: AnyObjectSchema, transition?: AnyObjectSchema): AnyObjectSchema {
  if (target && transition) return target.extend(transition.shape)
  return target ?? transition ?? z.object({})
}

/** Zod's own checks on the value of a field that is there and rightly typed. An enum or literal mismatch is not one: its values are its type. */
const VALUE_CODES = new Set(['too_small', 'too_big', 'invalid_format', 'not_multiple_of'])

/**
 * Whether an issue is about a value in a well-shaped payload rather than its shape. A refinement can report either, an
 * unknown field included, so one counts as about a value only when its author says so with `params: { refuses: 'value' }`. An
 * issue of any other code is taken as shape, which prints the schema (ADR-0021).
 */
function isAboutValue(issue: z.core.$ZodIssue): boolean {
  // A fraction sent for an integer: zod calls it a type, but the field holds a number.
  if (issue.code === 'invalid_type') return issue.expected === 'int'
  // A template literal is a type, as a literal is, and zod's message for a mismatch does not say what was expected.
  if (issue.code === 'invalid_format' && issue.format === 'template_literal') return false
  return VALUE_CODES.has(issue.code) || (issue.code === 'custom' && issue.params?.refuses === 'value')
}

/**
 * Whether a value has the structure its schema declares, at any depth: no undeclared field, which a plain object schema
 * drops without an issue, and no tuple of the wrong length, which zod reports under the same codes as an array's length
 * check. Nor a coerced field missing or wrongly typed, which zod converts first and may then report as a length or range.
 * An object or array under a schema type not named here can't be judged, so it counts as misshapen.
 */
function hasShape(schema: z.core.$ZodType, value: unknown): boolean {
  const { def } = (schema as z.core.$ZodTypes)._zod
  if ('coerce' in def && def.coerce) return typeof value === def.type
  switch (def.type) {
    case 'object':
      return isRecord(value) && Object.entries(def.shape).every(([key, field]) => holds(value, key, field)) && Object.entries(value).every(([key, held]) => (Object.hasOwn(def.shape, key) ? hasShape(def.shape[key]!, held) : def.catchall !== undefined && hasShape(def.catchall, held)))
    case 'record':
      // An enum's keys are each asked for, as an object's fields are, unless the record is partial.
      return isRecord(value) && [...((!def.partial && def.keyType._zod.values) || [])].every((key) => holds(value, key as PropertyKey, def.valueType)) && Object.values(value).every((held) => hasShape(def.valueType, held))
    case 'array':
      return Array.isArray(value) && value.every((item) => hasShape(def.element, item))
    case 'tuple':
      return (
        Array.isArray(value) &&
        def.items.every((item, i) => (i < value.length ? hasShape(item, value[i]) : item._zod.optin !== undefined)) &&
        value.slice(def.items.length).every((item) => def.rest && hasShape(def.rest, item))
      )
    case 'union': {
      // Zod keeps the first option that parses. When none does, only an option the value could be: another variant would
      // vouch for a field zod drops from this one.
      const taken = def.options.find((option) => z.safeParse(option, value).success)
      return taken ? hasShape(taken, value) : def.options.some((option) => couldBe(option, value))
    }
    case 'catch':
      // Zod replaces a value of the wrong type without an issue, so it is looked for here.
      return value === undefined || couldBe(def.innerType, value)
    case 'optional':
    case 'nullable':
    case 'nonoptional':
    case 'default':
    case 'prefault':
    case 'readonly':
      return value === undefined || (value === null && def.type === 'nullable') || hasShape(def.innerType, value)
    case 'pipe':
      // A second schema, as `z.preprocess` has, may drop unsaid what the first let through. A `.transform()` is only handed it.
      return def.out._zod.def.type === 'transform' && hasShape(def.in, value)
    case 'lazy':
      return hasShape(def.getter(), value)
    case 'any':
    case 'unknown':
    case 'custom':
      return true
    default:
      return typeof value !== 'object' || value === null
  }
}

/** Whether a key is there, or its schema lets it be left off. */
const holds = (held: object, key: PropertyKey, field: z.core.$ZodType): boolean => Object.hasOwn(held, key) || field._zod.optin !== undefined

/** Whether a value is what the schema asks for but for what it holds: every issue zod raises is about a value, and nothing is dropped unsaid. */
const couldBe = (schema: z.core.$ZodType, value: unknown): boolean => (z.safeParse(schema, value).error?.issues ?? []).every(isAboutValue) && hasShape(schema, value)

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `valueOnly` is set when the payload has the schema's shape and every issue is about a value in it. */
export function validatePayload(
  schema: AnyObjectSchema,
  payload: unknown,
): { ok: true; data: Record<string, unknown> } | { ok: false; issues: PayloadIssue[]; valueOnly: boolean } {
  const result = schema.safeParse(payload, { reportInput: true })
  if (result.success) return { ok: true, data: result.data as Record<string, unknown> }
  return {
    ok: false,
    valueOnly: result.error.issues.every(isAboutValue) && hasShape(schema, payload),
    issues: result.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      // A literal mismatch (a stale value against a context-derived schema) names what arrived beside what was expected.
      message: issue.code === 'invalid_value' && 'input' in issue ? `${issue.message}, received ${JSON.stringify(issue.input)}` : issue.message,
    })),
  }
}

/** Render a zod object schema as TypeScript type text, with constraints as trailing comments. */
export function renderSchema(schema: AnyObjectSchema): string {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema
  return printType(json, '')
}

type JsonSchema = {
  type?: string | string[]
  /** zod's `.describe()`, which `toJSONSchema` carries through. What a field is for, said on the field. */
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  additionalProperties?: JsonSchema | boolean
  enum?: unknown[]
  const?: unknown
  anyOf?: JsonSchema[]
  oneOf?: JsonSchema[]
  default?: unknown
  format?: string
  pattern?: string
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  exclusiveMaximum?: number
  minItems?: number
  maxItems?: number
}

function printType(schema: JsonSchema, indent: string): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  const variants = schema.anyOf ?? schema.oneOf
  if (variants) return variants.map((v) => printType(v, indent)).join(' | ')
  if (Array.isArray(schema.type)) {
    return schema.type.map((t) => printType({ ...schema, type: t }, indent)).join(' | ')
  }
  switch (schema.type) {
    case 'string':
    case 'boolean':
    case 'null':
      return schema.type
    case 'number':
    case 'integer':
      return 'number'
    case 'array': {
      const item = schema.items ? printType(schema.items, indent) : 'unknown'
      return item.includes(' | ') ? `Array<${item}>` : `${item}[]`
    }
    case 'object': {
      if (!schema.properties) {
        const extra = schema.additionalProperties
        return extra && typeof extra === 'object' ? `Record<string, ${printType(extra, indent)}>` : 'Record<string, unknown>'
      }
      const inner = indent + '  '
      const required = new Set(schema.required ?? [])
      const lines = Object.entries(schema.properties).map(([key, prop]) => {
        // A field's own `.describe()` leads; the machine-checkable constraints follow it in parentheses. Saying
        // why a field is wanted belongs here, on the field, and not in the instruction prose above the schema
        // (the style rule "do not say what the schema says").
        const notes = constraints(prop)
        const comment = prop.description ? (notes ? `${prop.description} (${notes})` : prop.description) : notes
        return `${inner}${key}${required.has(key) ? '' : '?'}: ${printType(prop, inner)}${comment ? ` // ${comment}` : ''}`
      })
      return lines.length === 0 ? '{}' : `{\n${lines.join('\n')}\n${indent}}`
    }
    default:
      return 'unknown'
  }
}

function constraints(schema: JsonSchema): string {
  const notes: string[] = []
  if (schema.type === 'integer') notes.push('integer')
  if (schema.format) notes.push(schema.format)
  if (schema.pattern) notes.push(`matches /${schema.pattern}/`)
  const min = schema.minimum ?? schema.exclusiveMinimum
  const max = schema.maximum ?? schema.exclusiveMaximum
  if (min !== undefined && max !== undefined) notes.push(`${min}..${max}`)
  else if (min !== undefined) notes.push(`>= ${min}`)
  else if (max !== undefined) notes.push(`<= ${max}`)
  if (schema.minLength !== undefined) notes.push(`min length ${schema.minLength}`)
  if (schema.maxLength !== undefined) notes.push(`max length ${schema.maxLength}`)
  if (schema.minItems !== undefined) notes.push(`min ${schema.minItems} items`)
  if (schema.maxItems !== undefined) notes.push(`max ${schema.maxItems} items`)
  if (schema.items) {
    const itemNotes = constraints(schema.items)
    if (itemNotes) notes.push(`each: ${itemNotes}`)
  }
  if (schema.default !== undefined) notes.push(`default ${JSON.stringify(schema.default)}`)
  return notes.join(', ')
}
