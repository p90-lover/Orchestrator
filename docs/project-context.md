# Project context

Orchestrator is a Node 22.13+ CommonJS project with no external runtime packages. The [legacy handler](../src/orchestrator-handler.cjs) forwards to the installed AO runtime; the native engine and the Codex driver are separate. The native store runs in a worker thread and owns SQLite schema 2.

- [Architecture and ownership](design.md)
- [Contract and cutover gates](compatibility.md)
- [Plugin and verification guide](native-plugin.md)
- [Verification evidence](verification.md)

Run focused tests with `node --test --test-concurrency=1 tests/<name>.test.cjs`. Use fixture drivers and scratch owned by the task; never develop against the live chat database. Runtime releases do not change the application's provider selection or data location.
