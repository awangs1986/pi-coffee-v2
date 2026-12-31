# Work SSH and remote test directories

Work uses the [selected remote test machine](../adr/0025-test-targets.md)
and its [authorized login](../adr/0026-remote-access.md). Use the key button
in the composer for a private, one-use login. Removing the Work connection
editor preserves saved connections, dedicated test settings and SSHME.
In an existing Work, open **远程计算机 · 测试服务器** and expand
**已保存的 SSH 凭据** to revoke a previous login or update its password.
The list follows the current Work's conversation, project and account access.

## Same-machine recovery

The machine is the remote test target already selected for this work, whether
the default or the user's replacement. It can never be the production Host.
Keep its authorized login. An empty named connection list says nothing about
the dedicated test machine. Do not substitute the Host username.

The configured directory is a preference. An ordinary managed command first
enters it, preparing a missing folder and its necessary parents as the same
user. WSL verifies the mapping in the default distribution. A preparation
failure reports the phase and reason. When the business command is known not
to have started, the Agent can use `runner.exec` with `workdir: "login"` on
that same binding to locate a suitable test directory. Confirm the project,
revision, edits, permissions and dependencies, then explicitly enter that
directory in the remote command. If the user names a directory, pass its
absolute path as `workdir`. A failure to create or enter that directory
ends the operation. Ask before using a different path. Keep the user's
saved settings intact.
No suitable location means stop. Connection probes, maintenance, transfers
and staged input verification use their own locations.

`dispatch` describes the remote request. `businessStarted` reports
`not_started`, `started` or `unknown`. `testStarted` only reports observed
test cases. Creating a directory can precede a command that never starts.
The original operation keeps evidence of a confirmed launch even if its
result is unknown. Check that operation and do not replay it.
