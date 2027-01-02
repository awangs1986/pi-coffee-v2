#!/usr/bin/env bash
# Repeat only uncaptured steps for this immutable receipt and these inputs.
set -euo pipefail
umask 077
: "${b:?run via run.sh}" "${root:?}" "${sha:?}" "${phase_id:?}" "${post_key:?}" "${PI_COFFEE_TEST_RESTIC:?}"
cd "$b/candidate"
log="$b/results"; stage="$b/stage"
mkdir -p "$log" "$stage"
printf '{"releaseRoot":"%s/packages","activePublic":"%s/unused","stateDir":"%s/state"}\n' "$stage" "$stage" "$stage" > "$stage/config.json"
marker(){ printf '%s %s\n' "$post_key" "$(sha256sum "$log/$1.log" | cut -d' ' -f1)"; }
step(){
  local label="$1" code
  [[ " ${post_checks:?missing verified post plan} " == *" $label "* ]] || return 0
  shift
  if [[ -f "$log/$label.ok" ]];then
    [[ -s "$log/$label.log" && $(cat "$log/$label.ok") == "$(marker "$label")" ]] || { echo "stale evidence $label";exit 1; }
    return
  fi
  if [[ -e "$log/$label.log" ]];then mv -n "$log/$label.log" "$log/$label.$phase_id.failed.log";fi
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$label"
  if timeout --kill-after=25 300 "$@" > "$log/$label.log" 2>&1;then
    printf '\n' >>"$log/$label.log"
    marker "$label" > "$log/$label.ok.tmp"
    mv "$log/$label.ok.tmp" "$log/$label.ok"
  else
    code=$?
    echo "FAILED $label ($code)"
    exit "$code"
  fi
}
for role in host web browser;do
  step "stage-$role" node scripts/release.mjs stage --config "$stage/config.json" --source "$PWD" --commit "$sha" --role "$role" --verification "$b/verified.json"
done
step http node scripts/probe-v2-staged.mjs "$stage/packages" "$sha"
step http-r14 node scripts/probe-v2-staged.mjs "$stage/packages" "$sha" "$b/assets"
step actual-client node test/fixtures/coffee-client-r12-probe.mjs "$root/cli177/node_modules/.bin/codex"
for ack in 0 1; do
  step "pi-ack-$ack" env V2_ACK_CONTROL="$ack" node scripts/probe-v2-pi-work.mjs
  step "codex-ack-$ack" env V2_ACK_CONTROL="$ack" node scripts/probe-v2-codex.mjs "$root/cli177/node_modules/.bin/codex" work
done
step installed-goal node scripts/probe-v2-goalplus.mjs "$stage/packages/$sha-host"
step standalone-kit node scripts/package-recovery.mjs --output "$stage/recovery" --restic "$PI_COFFEE_TEST_RESTIC"
step startup node scripts/probe-v2-startup.mjs
step roles node scripts/probe-v2-roles.mjs
step native-boundaries node scripts/probe-v2-native-boundaries.mjs
step cutover node scripts/probe-v2-cutover.mjs "$root/v1"
step codex-exit node scripts/probe-v2-codex.mjs "$root/cli177/node_modules/.bin/codex" exit
step mixed-new node scripts/probe-v2-mixed-recovery.mjs "$root/cli177/node_modules/.bin/codex"
step mixed-neighbor node scripts/probe-v2-mixed-recovery.mjs "$root/cli177/node_modules/.bin/codex" --neighbor
for phase in menu network recovery;do step "$phase" node scripts/probe-v2-workbench.mjs "--check-$phase";done
for phase in control preparation before-ack after-ack background;do
  step "browser-$phase" node scripts/probe-v2-workbench.mjs --check-browser "$phase"
done
date -u +%FT%TZ
echo DONE
