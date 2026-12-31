# SSHME assistance on the user's computer

## Conversation and page continuity

Use `/sshme` to manage a personal connection. With an active relationship,
`/sshme <request>` prepares the exact request directly. The same signed-in
account may open another page or refresh the current one without entering
connection details again. **仅本次请求** still ends after one request.

The Host advertises `capabilities.sshmeResume` and the task IDs of active
relationships in the scoped workspace response. An authenticated
`resume_sshme` exchanges an existing relationship for a new short-lived page
ticket. It requires a live task, the original project or Chat workspace, a matching
endpoint and the same credential. It never probes SSH, delivers a message,
resumes a pending operation or trusts a saved endpoint as permission. Up to
32 tickets may be active simultaneously. They expire after ten minutes.
The browser renews a ticket before use. A tab already associated with one
relationship cannot silently renew against its replacement.

The first confirmed request activates continuity when the Host consumes its
one-use proof. A new conversation can reserve a task ID first. The Host binds
the actual project or Chat workspace only when the matching task exists.
Both the credential and the proof stay outside browser storage and model
input. Ordinary text uses the regular prompt path. Explicit personal
requests use `continue_sshme`. A failed or uncertain explicit
request never becomes a plain message. A failed optional association cannot
redirect attachments. Ending assistance in any tab, logout, changing the
endpoint, revoking the grant, archiving, deleting or changing repositories
invalidates prior access. Older relationships limited to one page keep that scope.

For an explicitly selected continuous relationship, only consuming the first
request records the relationship. The account-private record contains its
random identifier, a binding digest and the effective access limit. A Host
restart can issue a **new** page ticket for that same relationship. It cannot
restore a prepared command, a page token, a tool handle or desktop control.
Saved login alone, a pending first request and an explicit one-shot never
authorize resumption. The workspace list uses record names as discovery
hints only. A resume always checks the live task and saved endpoint again.
Ending a relationship in any tab or logging out revokes it even if the Host
has just restarted and has not loaded that task. Saved logins are separate
from the right to continue.

The task identity covers the account-private location, task, checkout,
repository selection and recovery version. A context reset, a native engine
handoff or compaction retires pending grants and old page tickets. When the
project is unchanged, the same signed-in user can resume with a new ticket.
The most restrictive personal desktop mode survives a restart, including a
view-only or background instruction accepted during an active turn. If the
Host cannot save a stricter limit, it retires that personal relationship and
invalidates its outstanding requests. If it cannot remove the old record,
it rotates only the private login inventory's route revision. The old record
may remain on disk but cannot authorize access against the new revision.
The saved login, ordinary messages and dedicated test runner remain
available. A new confirmation creates a separate relationship. Chat
resumes explicit assistance only. It does not acquire the Work test runner.

If neither location is writable, the running Host blocks personal access
and reports `sshme_revocation_pending`. A cold Host also refuses to restore
the grant while both locations are read-only. Restore write access and
retry ending assistance on the running Host before restarting it. If that
process exits before it can record the revocation and storage becomes writable
before the next startup, the old record may still be usable. A durable
revocation cannot be guaranteed in that case.

Removing one login retires its grants and clears its private password files.
Ending assistance or archiving keeps the login, with no active relationship.
Permanent deletion of an archived task clears its private SSHME inventory,
password copies, project marker, known hosts and conversation connections.
Both task workspaces and legacy conversations retain a retryable deletion
record if cleanup fails. Unrelated tasks, account testing settings, shared SSH
keys, prior offline backups and operation receipts are outside this cleanup.

### Continuing a Work conversation

With `capabilities.sshmePlainInput`, an ordinary text submission makes one
normal WebSocket prompt. It need not renew a page ticket or call `associate`.
A failed or pending status lookup leaves ordinary Work and Chat usable.
Changing the signed-in account, conversation or draft cancels the old submit.
Chat has no implicit Work or personal target. Explicit `/sshme` still works.

A Work page can pass its known relationship ID in `sshmeRelation`. This
identifier only limits the choice of device. The Host captures the account,
task, input and version at admission, publishes the snapshot once the command
receipt succeeds, and consumes it once at delivery. The snapshot stays in
memory. The model, queue, browser storage and history receive no page ticket.
A missing snapshot after a restart cannot borrow a replacement connection.
This check does not initiate SSH, open the desktop provider or send another
message. Asking for a personal tool verifies the original relationship,
project and credential and acquires a fresh grant. Concurrent searches share
that preparation. Steering cannot add a personal device to an existing turn.

End-of-turn releases the current tools. Search again with
`origin=sshme` for a new personal operation. A failed personal lookup never
selects a dedicated machine as a substitute. The dedicated test policy stays
independent. Neither client appends remote guidance to ordinary user text.
Codex can remind the model once on thread recovery to ignore historical
pauses tied to SSHME. Ending a personal operation does not add a new status
block to subsequent messages.

Ordinary Work uploads and images use the ordinary outbox once, without
a personal ticket or relationship hint. The next ordinary text can still
use the existing relationship. Explicit personal requests retain their
content-bound association. Older clients and Hosts without the capability
retain the previous page-ticket flow. If the Host rejects an association with
`sshme_page_expired`, the browser can request a new page ticket for the same
relation once and re-prepare the association for the unchanged draft. This
does not resend a model turn or a remote command. A changed account, different
relationship, ordinary conflict or unknown result does not trigger that retry.

For protected input the browser may retry an unsuccessful page lookup once.
An unconfirmed attachment stays in the draft. Only the page lookup and
the explicitly refused page-ticket case above can recover this way.
No model input, SSH command or desktop operation is retried automatically.

The ten-minute proof deadline applies **before** admission. A follow-up
with a valid, resumable proof that the Host has already admitted to
the input queue or to the active turn remains bound to that exact input
while it waits. End-of-turn, cancellation, one-use consumption and session
revocation still release it. Attachments, destination and credentials are
checked at use. Revoked file and image requests cannot become ordinary
text. Drafts, explicit one-shot requests and older page-only grants retain
their previous time limits.

While the same personal relationship is live, an old handle requires a new
search (`stale_handle`). An unassociated message, an attachment change and
a preparation fault return `sshme_input_not_associated`,
`sshme_attachment_changed` and `sshme_preparation_failed` respectively.
None grants any operation. Ask for a new personal connection only on
`sshme_reconfirmation_required`. The dedicated test policy is independent.

The wire check in `codex-sshme-wire.test.ts` inspects the actual developer
messages sent to the fixture model. The ten-follow-up exercise in
`sshme-desktop-integration.test.ts` separately verifies both tool clients,
page renewal, use of the dedicated testing resource and revocation. These
checks do not establish that a live model will always pick the correct tool.

### Personal projects

When the current Work project lives on the personal computer, enter its
absolute path in **个人工程目录**. The Host checks the connection in the
specified directory before accepting it. Only a consumed request sets the
project location. Clearing the field and sending the updated connection
removes that location. Reading a file or borrowing a computer for one test
does not move the project. Project location is scoped to the account, task,
workspace and repository generation.

The private `sshme-project.json` stores location and endpoint revision only.
It carries no password, grant or operation ID. An unavailable personal
project cannot silently fall back to a different checkout. A requested test
on another machine can stage selected files from the personal project while
its relationship is valid. The file reader accepts only the Host-generated
metadata check and single-file download for each staged input. It exposes no
desktop permission or general command channel and rechecks access on every
read. Changing machines does not repeat an operation with an unknown result.

### Temporary test credentials

In Work, ordinary SSH text is passed unchanged to the native Agent. It may
appear in its model requests and history. The composer does not infer a login,
convert it to a managed setting or require SSHME. A user who wants the password
kept out of that thread uses the key button in the Work composer to attach
a one-use login privately. The private form does not manage saved connections.

The one-use option attaches the selected login to the next Work request in
memory only. The Host binds it to that request and its attachments. Navigating
away, changing identity or consuming the request clears the pending choice.
A rejected preparation never turns the private request into an ordinary send.
Existing clients can still submit an explicit scoped reservation.

## Earlier 2.0.8 Work contract

A Work page negotiates `supportsResources`. Confirming personal assistance adds a capability scoped to the signed-in account, task, page and confirmed endpoint. The form can explicitly authorize borrowing this endpoint for the current test only. Ordinary follow-ups attach an optional, expiring association. Host checks content, attachments, scope and the live page grant again before the personal operation. A summary does not use SSH. Dedicated testing keeps its own policy. A named server stays an ordinary authorized SSH destination. No target becomes a fallback for a failed action.

If several operations could be resumed, clarify the intended operation. Preserve drafts when a legacy continuation or attachment cannot be verified. Reconnect on the same page by the original operation ID. A new page cannot acquire access from saved settings. Chat retains single-target assistance. See current plan. Earlier delivery notes below describe previous protocols where they differ.

Delivery: [Server #17](https://github.com/awangs1986/pi-coffee-server/issues/17).

`/sshme <request>` is a case-insensitive Web command available in Pi, Codex and
Claude, including new Pi Chat conversations. Its purpose is to let a remote Agent
help the person using the Web interface with their own local computer. It opens a
compact connection dialog before creating a conversation, uploading attachments
or sending a model prompt. This is a Web feature, not a Skill or MCP service.

## Independent connection boundary

SSHME is separate from **Configure test server**. It has its own authenticated,
user-and-conversation-scoped `/api/sshme` endpoint, configuration, credentials and known-host file.
It may reuse the SSH transport and CLI implementation, but must never read,
overwrite, delete or automatically migrate test-server records. Historical records
saved by the earlier combined implementation remain untouched because their
purpose cannot be inferred safely. The user confirms a separate SSHME connection.

The dialog supports Windows, Linux and macOS. The target must already offer SSH
(macOS calls this Remote Login). Windows resolves `powershell.exe` first and
`pwsh.exe` second, then checks the SSH user's Store execution alias at
`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` and the standard install paths.
Store package directories containing version and architecture are never hardcoded.
A no-op launch confirms the candidate is usable in the SSH session; only then
does it run the requested command, once. WSL is optional.
Linux and macOS use their native POSIX shell over SSH, without WSL. This does not
change the existing Windows-plus-WSL test-server feature.

The authenticated `/api/client-address` GET returns the socket peer IP and an
editable private-address suggestion. Ignore forwarded headers. Loopback, public,
link-local and unknown addresses are not suggested automatically. A private peer
address is only a hint, not verified device identity; proxies, VPNs and NAT may
hide the computer's address. The user confirms address, OS, port and SSH login. A saved address for this
conversation takes precedence over a suggestion from the browser connection.

When no live relationship can be resumed, both commands open the same
editable request field. A request following the command pre-fills it.
The **保存连接并发送** button remains visible and
disabled until the connection form is available and the request contains
non-whitespace text. Managing the login or resuming testing requires no
request and sends no prompt. An edited request is kept with its `/sshme`
prefix in the composer if sending is blocked after confirmation.

The explicit **保存连接并发送** action saves one assistance
connection for the current conversation within the authenticated Web account. It can be edited or cleared in this same
SSHME dialog. Saving a different endpoint replaces only the assistance record.
Changing address, port, username or OS cannot silently reuse a saved password.
A blank password for a new target uses the Host's SSH keys. Credentials stay in
private Host files, never browser storage, transcript text or model messages.

## Dispatch and Agent guidance

A successful SSH check prepares one request. WSL is optional. The Host binds
the original text, images and verified uploads to this account, conversation and
target. The client receives the unmodified prompt and an opaque request ID.
Host-owned credentials, paths and target selectors stay out of the model prompt.

For Windows desktop assistance, the existing confirmation
form describes desktop access and the selected duration. A Windows save returns a one-use
`desktopRevision`. Submit it with `desktopForTurn: true` during preparation.
Missing both fields preserves legacy command and file access. A partial or stale
confirmation cannot grant access. Consumption revalidates the device, request
digest and credentials. Changing the target or ending the turn retires access.

Pi and Codex Work discover desktop tools through Coffee Tools. Chat exposes
the same task-scoped operations through the existing assistance CLI during the
confirmed turn only. It cannot issue pixel input. Neither path inherits a testing
connection, persistent permission, display login, report or document witness.
No desktop failure authorizes a fallback target or a repeated input. An ordinary turn has no active SSHME grant. Linux and macOS retain command and file access.

Cancel, connection failure, changed conversation/input/login, disconnected Web,
or a busy task prevents dispatch. A save already received by Host may persist
after dialog cancellation; it does not send the task or cancel earlier jobs.
While a task is running, wait before starting `/sshme`; never interrupt it.
Secrets are cleared from the dialog after submission and closure. Reconnection
never automatically replays a task whose delivery is uncertain.

## Acceptance

Authenticated peer lookup ignores forged proxy headers. SSHME and test-server
records remain independent within each user scope and across users. All three
OS choices route commands correctly. Connection failure, cancellation or context
changes send no model request; successful confirmation dispatches once. Passwords
never enter model frames. Editing/clearing occurs in SSHME, not the test-server
menu. All three Agent slash menus and Chat tools retain their existing behavior.
Real Windows and macOS operations require an available configured target; command
routing tests alone are not proof of a real remote OS run.

## Explicit activation and storage (2026-10-03)

[Server #42](https://github.com/awangs1986/pi-coffee-server/issues/42): every SSHME
API operation requires a validated `conversationId` within the authenticated
user's scope. Its private records live under `sshme/conversations/<id>/`; lists,
connection tests, deletion and preparation all use that same scope. A new-dialog
request reserves the eventual conversation ID without creating a task or sending
a prompt; successful confirmation uses that ID when creating the conversation.
Cancellation can retain private connection data for that reserved ID but never
dispatches a prompt. Other conversations do not inherit the saved connection.
Existing account-level SSHME records remain untouched and are not automatically
selected or copied. Previously supplied transcript information cannot be erased
by this change; no new unsolicited connection information is injected.

The assistance pointer says it is for this explicitly requested assistance only.
It never uses the shared testing pointer. Windows/Linux/macOS assistance remains
independent from the Windows-plus-WSL test target. Saving the test target does not
activate SSHME, and confirming SSHME never changes the test target.

## Historical 2.0.7 target selection across turns

> **Version scope.** The conversation-wide testing pause and manual switch below describe the 2.0.7 route. The 2.0.8 P0 plan replaced those rules with per-operation routing. Current page continuity is described at the top of this document.

The device selection and the right to operate it have different lifetimes.
An SSHME save pauses automatic use of the testing machine in that conversation.
Every tool grant lasts one request. The **仅本次请求** choice and legacy
requests never authorize another turn. A plain follow-up without a newly
prepared request can discuss the work but cannot use a saved login or open
a testing connection.
The pause survives a reconnect, a Host restart, and forgetting that login.
A saved personal endpoint from before this change starts paused.

On a supporting Host the form offers **连续协助** by default and shows exactly
which computer and actions it covers before confirmation. This authorizes
subsequent user messages from the same account, conversation and page. It
does not authorize a different tab, automation or a forwarded instruction.
The Web gateway checks the expected account against the authenticated
identity. Pages predating that account check need to be reloaded once.

The Host advertises `supportsContinuous` on the authenticated list route.
An explicit `continuous:true` save returns a single-use `sessionRevision`.
The initial request binds that revision, the target, the credential and, on
Windows, the one-use desktop confirmation. Only consumption of the first
request opens continuity. The `continuation` secret is kept in memory on
the Host and in the confirming page. It is never added to WebSocket frames,
the task history, a storage key, a model prompt or a URL.

For each new user message, the page posts its text and attachment proof
to the same authenticated SSHME route. The Host checks the session, route
and credential and returns a fresh one-use request ID. These IDs are
independent, expire after ten minutes, and cannot be replayed or applied to
a different message. The Host consumes an insertion against the running
personal grant. It neither changes the Codex mode mid-turn nor drops the
original tools on rejection. A stricter desktop limit persists until a new
confirmation. No automatic retry or fallback to a normal message is allowed.

**结束协助** invalidates the matching session and its pending receipts without
deleting the login or resuming testing. A credential change, new save,
logout, task recovery, takeover, context reset, tool revocation or Host
restart invalidates the old session. Reloading the page loses its secret.
A WebSocket reconnect in the same page can retain it, subject to a fresh
Host validation. Already submitted actions can have an unknown outcome.

In an idle Work, open `/sshme` and explicitly select **切回测试机** to resume
testing from the next turn. The authenticated Host checks the task and a
decision token for that exact saved revision. A switch sends no prompt,
cannot replay queued input and leaves the saved login in place. Chat has
no default test target. An absent or invalid personal request ID cannot
be submitted as a normal prompt.

On Host startup the testing inventory owner updates a legacy operator CLI
pointer if it names an old release. It retains a private backup and leaves
device rows and credentials unchanged. Managed tasks must use Coffee Tools
or the one-turn Chat bridge. The current operator CLI rejects managed
environments before opening a configuration. This prevents accidental
routing through that CLI. It cannot isolate arbitrary same-user shell
commands, historical binaries or unrestricted access to the filesystem.

## Codex mode instructions

A successful SSH connection check is separate from native prompt acceptance.
A settings RPC acknowledgement does not mean the application has received
the matching mode snapshot. Consecutive updates may be coalesced.

For a confirmed SSHME turn, the Host obtains the native template in a
temporary read-only Codex thread with MCP servers and hooks disabled. It
waits for a unique marker before requesting the built-in template. It checks
the thread, model and mode and closes the temporary subscription. The lookup
does not issue a model turn, alter the user's thread settings, or add the
assistance instruction to the user's text. A missing notification permits
one new temporary lookup. Never replay the assistance request.

No template means no native prompt. End the one-use grant and record the
pre-delivery cancellation. The user can submit a new confirmed request.
Subsequent ordinary turns must not inherit the SSHME profile.

Regression coverage includes coalesced, unrelated and missing events in
`test/codex-sshme-mode.test.ts`. Set `PI_COFFEE_MODE_TEST_CLI` to an approved
Codex binary on an isolated runner to check both modes with an empty profile
using `test/codex-mode-native.test.ts`.


An empty native thread can be replaced during initial recovery or a context
preset change. Only the matching Host callback after a successful binding
write may move the active Coffee channel to that exact next generation.
Previous tools and grants are retired. Recovery, takeover and context reset
are separate transitions and cannot renew it this way.

With Codex 0.177.3, a same-mode turn can acknowledge a changed mode template
without sending it to the model. The adapter also supplies a per-input
application context through `turn/start.additionalContext`. Its label carries
no authority. A subsequent ordinary input ends the assistance context.
Prior notices can remain in native history. The Host is authoritative on
every call. `test/codex-sshme-wire.test.ts` uses the approved CLI and
a loopback provider to check the actual new developer and user items for
ordinary, confirmed, repeated confirmed, and ordinary follow-up inputs.

### 无感换代的有效期

版本更换不会移交旧句柄或重放未决操作。接管或压缩后，仍需在原账号和原工程重新取得当前操作的引用。持续关系与短票分别校验。换仓、撤销或登出都不能让旧请求使用新目标。专机真实暂停独立生效。没有收到 Host 回执时，浏览器退出不能证明远端操作已停止。

Authenticated Web requests to /api/sshme bind the account that opened the form
via X-Coffee-Expected-Scope, the URI-encoded user scope from /auth/me. The
gateway compares this assertion with its own authenticated identity before
forwarding, including save, delete and resume. It never selects an account
using that header. An older authenticated page without the header must
reload before using this command. Independent Host clients are unaffected.

### 在具名 Windows 登录上观察应用

普通 Work 可以在 `connections` 返回的同一 Windows 引用上查询 `desktop.inspect`。在参数中传 `target` 并按 `invoke` 指引调用，先指定窗口只读观察，再用返回的窗口 ID 请求相应控制。搜索不会启动助手，也不要求重新建立个人协助。Agent 只有历史登录成功的描述、没有可复用的登录或引用时，应说明这个缺口。不能从历史文本提取密码或换机。

R16 的受控通道接受独立的 `saved` 域。真实 SSH 使用同一登录、已知主机与目标地址校验，凭据只通过 Host 的连接回调提供。专机的显示登录、进程注册和可信文档权限不随之转移。单次登录不提升为可复用桌面登录。旧 R14.2 只认识专机与个人协助两种身份，收到具名桌面请求时由 Host 返回 `provider_unsupported_target`。一般命令、文件和原来两类桌面调用继续可用。详见 候选回退边界。
