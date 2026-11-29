Review `prd.md` (pi-projects, rev 2) as a skeptical staff engineer who must build it next week. Don't rewrite it. Find errors.

Focus on what earlier reviewers may have missed (their fixes are in §16):
1. Contradictions between sections, and §16 fixes that never made it into the body.
2. State machines (thread, coordinator, watchdog ladder, decisions, outbox): missing transitions, states with no exit, races, crash between a side effect and its DB commit.
3. Claims about pi (CLI flags, RPC commands and events, extension hooks) that are wrong or unproven. Check them against the pi source if you can (badlogic/pi-mono, packages/coding-agent).
4. Whether a simpler design meets G1–G6. Name the parts you would cut.
5. Anything not specified enough to start coding: schema, tool signatures, config, CLI.

Output: a numbered list, most severe first. For each item: severity (Blocker/Major/Minor), § and line, one-sentence problem, one-sentence fix. At most 25 items, no preamble.
