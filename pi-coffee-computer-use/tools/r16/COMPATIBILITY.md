# Computer Use protocol 1

Install the Provider tarball in a Node 22.19+ project. Run the bundled examples/standalone.mjs to observe a synthetic byte stream. This example never opens an SSH session. Replace its channel with the authenticated standard streams of the selected target. The host checks current(context) against the same grant, task generation and connection revision. Aborting its signal revokes the session. The channel belongs to this binding only.

The public factory is createComputerUse. Map your tool registry to describe(), then call open(binding) once. The model sees status(), inspect(args), run(args) only. Supply the operation identifier as a separate trusted argument to run. Never put credentials, grant identifiers or host connection objects in model arguments. Keep result.status separate from the top-level transport status. A delivered action is not a verified effect. The samples in examples/replies.json contain synthetic device replies, not live evidence.

V2 owns its desktop-runner registration, createDesktopProvider and createReports adapters, approval, account, engine, SSHME, testing, web, dependency locks and artifact pins. Map the existing receipt purpose to target.domain for continuity, and preserve the original scope, task, generation and revision. Bind optional authority per session. Other consumers may omit domain. Provider never resolves a default host or loads PI Coffee.

## Program and document authority

A control session can observe and edit existing windows without launching programs. For a grant that permits startup set extensions.allowLaunch to true. An optional extensions.documentExecutable specifies the trusted Windows executable for document activation. Scope these settings to the authorized consumer. Do not pass testing-only settings to personal assistance. To attach a document, supply extensions.saveTarget(context, operationId), returning {path, expectedText?, sha256?} from trusted application state. The ID can be absent when observing the current target. Return undefined when no document is authorized.

A missing app may offer a temporary windowId. Inspect that ID with requestControl to get launchRef. Only the matching base and one {op:'launch',ref:launchRef} step are accepted. Observe the new window before editing. The host-only session.reopen(originalSaveId) uses the same launch permission and requires the device's save and close proofs. It cannot supply another path or arbitrary arguments.

## Optional managed display

If the host manages RDP separately, pass `extensions.display.rdp` with `probe(request)` returning `enabled`, `disabled` or `unknown`. Only set `allowEnable: true` and supply `enable(request)` under a separate management grant. An explicit denial can throw `Error('desktop_rdp_denied')`. A disabled endpoint requires a successful enable and a new positive probe before the host starts FreeRDP. The original login and authorization must still match. Active displays skip RDP entirely. Existing hosts that omit this object continue to own the entire RDP preflight inside their start callback.

Pass extensions.display only for a trusted grant. The probe supplies the verified interactive login and shell digest (the same instance as open), active client identity including the local console, lock state, and an explicit vacant or taken-over state. In the legacy WTS adapter instance is SHA-256 of Login + "/" + Instance, UTF-8 lower hex. Return active only for a usable, unlocked display. The authenticated start callback returns an owned handle and uses the generated client name. Its signal bounds acquisition only. Client teardown must not end the login. Keep a read-only return probe available after revocation. An unconfirmed return must be investigated before issuing a replacement grant. Without this extension a normal active session still works. Never inject dedicated recovery callbacks for personal assistance.

## Diagnostics and resource ownership

Use a private writable root per trusted host. Sessions scope their bounded event log and owned-process records to scope, task, generation, domain and target revision. Events are separate from dispatch receipts. session.events({eventId}) reads sanitized facts and notes, and session.report({eventId, expected, actual, cause, evidence, outcome}) adds a note without any device input. You may instead supply the original operationId for a successful write whose business outcome failed. Successful observations can be annotated by their result.eventId. The optional extensions.onEvent(context, event) receives failures and updated reports. Never include raw user data in reports.

Desktop launches and reopens register direct children when startup is authorized. To register additional trusted command, verifier or child receipts, opt in with extensions.allowProcesses and call session.registerProcess(record) from the host only. Do not grant these additional capabilities to personal sessions or expose process identifiers as tool parameters. Record creation time as a Windows UTC tick string. Call session.retainProcess(ref, reason) for shared, active, requested, pending, unsaved or uncertain instances (use unknown for uncertain). An unreadable instance is never assumed exited.

Use session.checkResources('before_batch') before another batch and session.checkResources('verify') after a normal exit. Low-memory sampling occurs during desktop use, and close() includes a final resources summary when possible. The optional extensions.onReminder(context, summary, stage) receives one consolidated notice per stage and change. A notice conveys no new authority. No process is terminated by reporting, sampling or closing a session.

## Image delivery

Set `extensions.images` to `false` for text-only consumers, including adapters that cannot deliver images on a given turn. This removes image fields from discovery, suppresses capture requests and rejects pixel actions. The default is enabled. A host must display the returned image with its observation and must withhold the frame if its own downstream delivery fails.

To click, inspect the selected window ID with `requestControl: true` and `region: {x,y,width,height}` in physical window pixels. Use only an actual returned picture with `result.visual.clickable` and its matching `result.frame`. The request uses `{base: result.view, steps: [{op:'click', frame: result.frame, x, y}, {op:'waitChange'}]}`, with x and y relative to the crop. The caller supplies the operation ID separately. Inspect again after a view, focus, display or source change. A changed region alone cannot verify an application's business result. Resolve an unknown dispatch by its original receipt without repeating the click.

## Switching a release

Quiesce new jobs in the calling project. Await provider.retire() on each instance. It rejects new sessions, requests stop, and reports whether the local leases and tracked pending receipts are clear. A false result is a stop condition. It is not a substitute for checking external producers or reconciling old tasks. Query unresolved operations only by original ID with their original trusted scope, revision, generation and state root. Preserve the entire old Provider, ZIP and host adapter as one pair. After a confirmed return use the pinned previous pair and a fresh read-only inspection. Never resend pending input. SSH and file work are outside this lifecycle.

## V2 adapter mapping for the business profile

The V2 project owns these conversions. Other hosts can implement the public interfaces directly. The consumer must not import the internal session, driver or Windows modules.

| Existing V2 boundary | R16 public entry | Behavior to preserve |
|---|---|---|
| Provider factory, runner selection, grant lifetime | createComputerUse({current, signal, root, execute, launch, assets, transfer, extensions}) | Keep credentials and SSH handles in V2. Bind callbacks to the same device revision. See [package delivery](TRANSFER.md) and [CLI](CLI.md). A prepared channel replaces managed deployment and transport selection. |
| open(binding) | provider.open({scope, task, generation, target:{domain, revision}, mode}) | Map the prior target purpose to domain, preserve operation ownership, cap access to view, background or control. Do not infer permission from the domain string. Keep a separate persistent private root for each trusted host boundary. |
| Discovery, desktop.status | provider.describe(), session.status() | Local only. Codex and Pi keep their own discovery and approval entry points. No prompt injection or device selection in model arguments. |
| desktop.inspect | session.inspect(args) | First observe a title, then the selected ID. Read before control. Deliver optional image with its view. If delivery is unsupported use extensions.images=false. |
| desktop.run | session.run({base, steps}, operationId) | Generate the operation ID on the trusted side. Preserve top-level status, reason and phase, and nested result.status, dispatch, evidence and effect. Preserve effect_unknown even after a visually similar readback. |
| Work receipt, resume | session.receipt(id), session.resumeReceipt(id), session.reconcile(id) | Use the original ID under the same binding. After interruption begin with read-only inspect. A verify_only response means investigate without new input. |
| Work document | extensions.saveTarget, session.reopen(saveId), session.verifyReopenedText(saveId, {openedPath, ref}) | Bind the path on the trusted side, keep both disk and complete application evidence. Enable launch only under explicit existing authority. |
| Reports, insights, cleanup | session.events(), session.report(input), session.checkResources(stage), extensions.onEvent, extensions.onReminder | Map to the host's view and storage. Never expose registration, receipts, credentials or unrestricted process access to model tools. |
| End of turn and version change | session.close(), provider.retire(), provider.shutdown() | Keep the original SSH configuration. Check every release and pending receipt before switching both packages together. |

Never give personal assistance the dedicated-machine display, document-proof, executable or cross-task resource extensions. Preserve the host's separate authority checks and expiry behavior. Release files and calls are shared across consumers. The bundled business examples only model the transport and host behavior.
