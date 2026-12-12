# Tool design: a bad tool and a good one

This is the comparison the step asks for. `examples/bad-notes-tool.ts` holds a
deliberately bad `manage_notes` tool. It is **not registered** on the server;
it exists only so the difference is concrete.

| | Bad (`manage_notes`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) |
| --- | --- | --- |
| Name | `manage_notes` says nothing about what the user wants | `list_notes` uses the words users say ("show my notes") |
| Description | None, so the model guesses | Says when to use it, what it returns, and what to call next |
| Input | `{ action: string, data: string }` — free text for everything | Required fields, length limits, UUIDs, and a `limit` capped at 50 |
| Wrong input | Reaches the handler and fails deep inside | Refused before the handler runs, with a message naming the allowed shape |
| Result | One JSON blob with every note and its full text | Short summaries with a cursor; `get_note` fetches one full note |
| Annotations | None, so a delete looks the same as a read | `readOnlyHint` on reads, `destructiveHint` on `delete_note` |
| Error | `{"error":"ERR_404"}` as ordinary text | An error result that says no note has that ID and suggests `list_notes` |
| Granularity | One tool does four jobs, so one annotation set covers a read and a delete | One tool per job, so each can be described, annotated and permissioned on its own |

## Why the good version is picked correctly more often

1. **The name and the first line of the description are the search keys.** Some
   clients load a connector's tools on demand by matching the user's words
   against names and descriptions. "Show my notes" matches `list_notes`; it
   never matches `manage_notes`, whose description is empty.
2. **The schema is the guardrail.** An enum or a length limit turns a vague
   argument into a short list of valid values, so the model can see the right
   answer instead of inventing one. Free-text `action` invites `"get"`,
   `"fetch"` and `"read"`, only one of which the handler accepts.
3. **Four tools give the host four permission decisions.** A host can require
   confirmation for `delete_note` while running `list_notes` freely, because the
   annotations differ. One `manage_notes` tool forces the host to treat every
   call as a possible write.
4. **Small results keep the conversation usable.** Summaries plus a cursor and a
   separate `get_note` stop `list_notes` from filling the model's context with
   every note body on every call.
