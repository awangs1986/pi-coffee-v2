# AGY simulation

This isolated Linux fixture runs the installed Antigravity adapter against a
private ACP subprocess. It does not exercise Google software or Google login.
Each instance owns a temporary home, task roots, native state and one private
model socket. The simulator receives no provider key. Its event log contains
only protocol methods, opaque binding tags, safe outcomes and usage metadata.

The default protocol fixture does not start a model client. The loopback target
sends synthetic text to a test-owned IPv4 localhost listener without credentials.
Only an explicitly selected online target can use the OpenCode Go endpoint.
The harness pins the Go OpenAI-compatible path, DeepSeek V4.1 Flash and the
per-session route. It reads SSE with the locked parser to verify the wire model
and finish marker directly. Redirects, SDK retries and model substitution are
disabled. Each request allows 16 KiB input, 512 output tokens and 30 seconds.
A private client admits at most eight requests over its lifetime.

The separate online case in `test/agy-go.test.ts` requires a newly authorized
isolated environment, a dedicated limited test account and approved spending
limits. That case uses `PI_COFFEE_AGY_ONLINE=A02` with a one-request budget.
Both online cases resolve only the named service credential
`PI_COFFEE_AGY_TEST_GO_KEY` inside the isolated test service's
`CREDENTIALS_DIRECTORY`. The file must be private to the test UID.
Never put the key value into a shell argument or environment variable. Never
attach keys, environment dumps, response text or session files to evidence.
Keep online confirmation pending until a real streamed nonce, matching model,
usage and successful terminal receipt have all been observed.

`withWorkbench` uses one loopback Web and Host with synthetic scoped logins
and isolated model clients. The opt-in `PI_COFFEE_AGY_BROWSER=1` case uses
the built browser assets and two Playwright profiles. Each profile sends from
the ordinary composer. In loopback mode the simulator performs a local
read-only workspace check and emits its ACP tool activity. This covers display
of tool progress only. It does not demonstrate model-selected Coffee Tools.

Closing the simulation disables new opens and retires native processes before
removing its own home, state, model socket and excluded backup root. Release
inventory checks compare ordinary Pi and Codex tasks with a separate synthetic
instance. An optional `PI_COFFEE_AGY_STAGED=1` check expects isolated copies of
the three staged role directories under `.coffee-verification/agy-staged/`
named `host`, `web` and `browser`. It reads the actual runtime and browser
inventories without activating those packages.

The loopback approval case asks once before its first synthetic workspace
inspection. An unanswered request survives browser detach. Stop cancels the
pending prompt or private model stream. Declined, failed and partial turns are
retained for display and excluded from the next provider context. An ambiguous
upstream failure pauses the Host queue for explicit review. The evidence log
counts ACP terminal outcomes separately from model attempts and Host receipts.

A synthetic Work target explicitly opts into the Host-owned ACP HTTP MCP
descriptor for new and loaded sessions. Only the fixture supplies it. The
production roster and Host launch path are unchanged. The endpoint uses the
Coffee ToolRegistry for schema validation, discovery and invocation. It has a
single read-only executor which generates a fresh random value. Its channel
expires when the native process exits. A changed scope, target, authorization
generation or binding cannot dispatch. SSHME grants here are synthetic and
single-use. There is no desktop adapter or remote runner.

The model receives a function schema without endpoint credentials or handles.
The simulation accepts one complete function call per turn, asks the user for
permission and feeds the result back under that call ID. Unknown functions and
native GUI requests are refused. Testing this boundary cannot establish the
behavior of an official AGY client or a real runner.

## Cross-layer acceptance pending

`test/agy-journey.test.ts` uses the built web assets, Playwright, a separate
authenticated WebSocket observer, Host command receipts and private ACP events.
`PI_COFFEE_AGY_BROWSER=1` exercises the journey on loopback. Only an explicitly
authorized `PI_COFFEE_AGY_ONLINE=A08` run selects real Go. The two Chat calls
must reproduce a new nonce before and after restarting both Web and Host. The
two Work calls must first select a tool without being told its name, then
return the exact nonce generated after browser approval. The shared request
budget stays at four across restart. A failure requires inspection.

The final JSON receipt includes hashed route, request, binding, call and
operation identifiers, model observations and usage. No literal verification
values or message bodies are exported. Synthetic ACP, live Go and unverified
Google behavior remain distinct. The implementation has not run on a test
environment and supplies no online acceptance evidence.
