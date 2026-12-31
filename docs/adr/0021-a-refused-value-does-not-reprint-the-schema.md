# A refused value does not reprint the schema

An `invalid-payload` refusal printed the event's whole schema whatever was wrong. In one project that was 6% of everything its drivers read, including on payloads whose fields were all right and one value was not. There the issue's message says what to change, and the schema adds nothing to it.

**The schema is printed when the refusal is about the payload's shape: a field missing, unknown or wrongly typed.** When every issue is about a value in a payload of the right shape, the refusal names the issues and says to call `describe <event>`. The first line differs, so the driver knows whether to look for a wrong field or a wrong value: `the payload does not match the schema.` or `the payload has the right shape, but a value in it was refused.`

**An issue is shape unless it is known to be about a value.** A schema printed needlessly costs characters; one withheld wrongly leaves the driver guessing at field names. Zod's `too_small`, `too_big`, `invalid_format` and `not_multiple_of` are about a value, because the field is there and has its type. An enum or literal mismatch is shape, because its values are its type. So is a field, at any depth, that the schema would drop, for which zod raises no issue, and a tuple of the wrong length, which zod reports as `too_small` or `too_big`.

**A refinement is shape unless its author marks the issue `params: { content: true }`.** Zod gives every refinement the code `custom`, and some report an unknown or missing field, so the code alone can't settle it. `params` is zod's own place for what an issue's author wants to say about it. The alternative, taking `custom` as content with a way to opt out, would withhold the schema from every project that had not yet read about it. The cost is that a project saves nothing on its refinements until it marks them.

The structured response keeps `schema` on every `invalid-payload`, so the trace still holds the contract the payload was checked against. `contentOnly` and a `message` are added beside it when only a value was refused.
