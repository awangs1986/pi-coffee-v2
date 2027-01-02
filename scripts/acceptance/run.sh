#!/usr/bin/env bash
# Isolated Linux test runner only. No publication, READY signature or activation.
set -euo pipefail
umask 077
die(){ printf '%s\n' "$*" >&2;exit 1; }
if [[ $# -ne 4 && $# -ne 5 ]]; then
  die 'bash run.sh COMMIT TREE BUNDLE_SHA256 PASSED_REVIEW_SHA256 [prepare|verify|post|archive|all]'
fi
sha=$1; tree=$2; bundle_digest=$3; review_digest=$4; requested=${5:-all}
[[ $sha =~ ^[a-f0-9]{40}$ && $tree =~ ^[a-f0-9]{40}$ && $bundle_digest =~ ^[a-f0-9]{64}$ && $review_digest =~ ^[a-f0-9]{64}$ ]] || die 'invalid candidate identity'
[[ $requested =~ ^(prepare|verify|post|archive|all)$ ]] || die 'unknown phase'
[[ $(uname -s) == Linux && $(uname -m) == x86_64 && $EUID != 0 ]] || die 'use a non-root Linux x86_64 runner user'
cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")"
b=$PWD
[[ -O . && $(stat -c %a .) == 700 && $b =~ ^/[a-zA-Z0-9./_-]+$ ]] || die 'use a private 0700 runner directory'
root=${COFFEE_TOOLS_ROOT:?set COFFEE_TOOLS_ROOT}
node_root=${COFFEE_NODE_ROOT:?set COFFEE_NODE_ROOT}
cache=${COFFEE_NPM_CACHE:?set COFFEE_NPM_CACHE}
mode=${COFFEE_NPM_MODE:-offline}
workers=${COFFEE_WORKERS:-2}
[[ $root == /* && $node_root == /* && $cache == /* ]] || die 'use absolute tool and cache paths'
[[ $mode == offline || $mode == prefer-offline ]] || die 'unsupported npm cache mode'
[[ $workers =~ ^[1-4]$ ]] || die 'use 1 to 4 workers'
export b root sha tree bundle_digest review_digest
export PATH="$root/cut-tools/bin:$node_root/bin:/usr/local/bin:/usr/bin:/bin"
export HOME="$b/candidate-home" npm_config_cache="$cache"
export PLAYWRIGHT_BROWSERS_PATH="$root/cpu-browser" PI_COFFEE_TEST_CODEX_ROOT="$root/cli159"
export PI_COFFEE_MODE_TEST_CLI="$root/cli177/node_modules/.bin/codex"
export PI_COFFEE_TEST_GITEA="$root/cut-tools/gitea-1.27.3-linux-amd64" PI_COFFEE_TEST_RESTIC="$root/cut-tools/restic"
export PI_COFFEE_REMOTE_P0=1 PI_COFFEE_TEST_SSH_RECEIVERS=1
export PI_COFFEE_TEST_SSHPASS=${PI_COFFEE_TEST_SSHPASS:-$root/sshpass/usr/bin/sshpass}
if [[ ! -x "$PI_COFFEE_TEST_SSHPASS" && -x /usr/bin/sshpass ]]; then export PI_COFFEE_TEST_SSHPASS=/usr/bin/sshpass; fi
export PI_COFFEE_TEST_WORKERS="$workers" PI_COFFEE_TEST_TIMEOUT_MS=30000
export PI_COFFEE_MISHU=off PI_COFFEE_XAI_OAUTH=off PI_COFFEE_DESKTOP_SSH=off PI_OFFLINE=1 NO_COLOR=1
export LANG=C.UTF-8 LC_ALL=C.UTF-8 GIT_TERMINAL_PROMPT=0
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$EUID}
export DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}
unset NODE_OPTIONS PI_COFFEE_CHECK_TMP_ROOT GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE CI CODEX_HOME CODEX_SQLITE_HOME PI_CODING_AGENT_DIR
exec 9>>"$b/runner.lock"
flock -n 9 || die 'candidate run already active'
mkdir -p "$HOME"
[[ ! -L output ]] || die 'redirected output'
phase_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
export phase_id
echo "$$" > runner.pid
phase=inputs
finish(){
  local code=$?
  printf '%s  %s  %s  %s\n' "$phase_id" "$phase" "$(date -u +%FT%TZ)" "$code" >> attempts.log
  printf '%s\n' "$code" > "$phase.exit"
}
trap finish EXIT
input_digest(){
  local file=$1 expected=$2
  [[ -f $file && ! -L $file && $(sha256sum "$file"|cut -d' ' -f1) == "$expected" ]] || die "digest mismatch $file"
}
input_digest candidate.bundle "$bundle_digest"
input_digest review.md "$review_digest"
grep -Fq "$sha" review.md || die 'review.md must name the exact approved commit'
export PI_COFFEE_R16_TEST_ASSETS="$b/r16" PI_COFFEE_R14_TEST_ASSETS="$b/assets"
input_digest r16/SHA256SUMS 470434c10ceec9fde57b06d581021823f8fa4400a79d198023371616a3a93a02
(cd r16 && sha256sum --strict --quiet -c SHA256SUMS)
input_digest assets/coffee-094.zip 9d999d8c72c02d8a35262553ac15664e9fcb36b4bdfee5dabe914c41a86e1d16
[[ $(node --version) == v22.23.2 && -f $(dirname "$(command -v node)")/../include/node/node_api.h ]] || die 'Node 22.23.2 headers and runtime required'

check_head(){
  local f status
  [[ -d candidate/.git && ! -L candidate && $(git -C candidate rev-parse HEAD) == "$sha" && $(git -C candidate rev-parse 'HEAD^{tree}') == "$tree" ]] || die 'wrong candidate commit or tree'
  status=$(git -C candidate status --porcelain)
  [[ -z $status ]] || die 'dirty candidate'
  for f in run.sh post.sh check.mjs; do
    [[ -f $f && ! -L $f && ! -L candidate/scripts/acceptance/$f ]] || die "invalid script $f"
    git -C candidate show "HEAD:scripts/acceptance/$f" | cmp - "$f" || die "runner script differs from commit: $f"
    cmp "$f" "candidate/scripts/acceptance/$f" || die "runner script differs from candidate: $f"
  done
  version=$(git -C candidate show HEAD:VERSION)
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $(cat candidate/VERSION) == "$version" ]] || die 'invalid candidate version'
  export version
}
prepare(){
  [[ ! -e candidate && ! -L candidate && ! -e verified.json && ! -e stage && ! -e results && ! -e prepared.ok ]] || die 'prepare requires a fresh directory'
  git bundle list-heads candidate.bundle | awk -v s="$sha" '$1==s{ok=1}END{exit !ok}'
  git -c init.defaultBranch=main init --quiet bundle-check
  git -C bundle-check bundle verify "$b/candidate.bundle" >bundle-check.log 2>&1
  git clone --quiet --no-checkout "$b/candidate.bundle" candidate
  git -C candidate checkout -q --detach "$sha"
  check_head
  {
    printf 'commit=%s\ntree=%s\nversion=%s\n' "$sha" "$tree" "$version"
    printf 'system=%s\n' "$(uname -srmo)"
    node --version; npm --version; git --version
    sha256sum candidate.bundle review.md candidate/package-lock.json candidate/scripts/verification-plan.json assets/coffee-094.zip run.sh post.sh check.mjs
  } > identity.txt
  if [[ -n ${COFFEE_CONTENT_ROOT:-} ]];then
    (cd candidate && node scripts/release-content.mjs prepare "$mode") > install.log 2>&1
  else
    (cd candidate && npm ci "--$mode" --ignore-scripts --no-audit --no-fund) > install.log 2>&1
  fi
  check_head
  sha256sum identity.txt > prepared.ok
}
check_prepared(){
  check_head
  [[ -f prepared.ok && ! -L prepared.ok && $(cat prepared.ok) == "$(sha256sum identity.txt)" ]] || die 'missing or changed prepared identity'
  grep -Fxq "commit=$sha" identity.txt && grep -Fxq "tree=$tree" identity.txt || die 'prepared identity changed'
  sed -n '/^[0-9a-f]\{64\}  /p' identity.txt | sha256sum -c --strict --quiet -
}
require_tools(){
  local cmd tool
  for cmd in cc git tar gzip npm python3 ionice systemd-run; do command -v "$cmd" >/dev/null || die "missing tool $cmd"; done
  /usr/bin/python3 -I -B -c 'import paramiko' || die 'remote SSH receiver unavailable: Python paramiko required'
  for tool in /usr/bin/ssh /usr/bin/scp /usr/bin/sftp "$PI_COFFEE_TEST_SSHPASS" "$PI_COFFEE_TEST_GITEA" "$PI_COFFEE_TEST_RESTIC" "$root/cli159/coffee-codex" "$root/cli159/node_modules/.bin/codex" "$PI_COFFEE_MODE_TEST_CLI"; do
    [[ -x $tool ]] || die "missing tool $tool"
  done
  [[ -f "$root/v1/dist/src/host/native/factory.js" && -d "$root/v1/node_modules" ]] || die 'pristine V1 program required for isolated cutover probe'
  [[ -d $PLAYWRIGHT_BROWSERS_PATH && -S $XDG_RUNTIME_DIR/bus && -f /sys/fs/cgroup/cgroup.controllers ]] || die 'missing browser/user bus/cgroup'
  [[ $("$root/cli159/coffee-codex" --version) == 'codex-cli 0.159.1' && $("$PI_COFFEE_MODE_TEST_CLI" --version) == 'codex-cli 0.177.3' ]] || die 'unexpected Codex CLI'
  input_digest "$PI_COFFEE_TEST_RESTIC" 20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639
  "$PI_COFFEE_TEST_GITEA" --version | grep -F '1.27.3' >/dev/null
  systemctl --user show -p Version >/dev/null
}
verify(){
  check_prepared
  require_tools
  [[ ! -e verify.status && ! -e results && ! -e stage ]] || die 'completed or staged; use post or archive'
  local -a resume=()
  if [[ -e verified.json || -L verified.json || -e full.log || -L full.log ]];then
    [[ $requested == verify && -s verified.json && -f verified.json && ! -L verified.json && -f full.log && ! -L full.log &&
       -d previous && ! -L previous ]] || die 'inspect prior verification before explicit retry'
    # Never retry a successful, running or unobservable operation.
    node candidate/scripts/verify.mjs --status --receipt "$b/verified.json" |
      node -e 'const r=JSON.parse(require("node:fs").readFileSync(0));if(r.commit!==process.env.sha||r.activeStep||r.reason||!["failed","interrupted"].includes(r.status))process.exit(1)'
    resume=(--resume "$b/previous/$phase_id")
  fi
  printf '%s\n' "$$" > verify.pid
  (
    cd candidate
    if [[ ${#resume[@]} == 0 ]];then
      node scripts/review-receipt.mjs --verdict passed --evidence "$b/review.md"
    fi
    node scripts/verify.mjs --require-review .coffee-verification/review.json --receipt "$b/verified.json" \
      --release-review "$b/review.md" --acceptance-log "$b/full.log" "${resume[@]}"
  )
  check_head
  sha256sum verified.json full.log > verify.status
}
check_verified(){
  check_prepared
  [[ -s verified.json && -f verify.status && $(cat verify.status) == "$(sha256sum verified.json full.log)" ]] || die 'missing or changed verification'
  post_key=$(sha256sum run.sh post.sh check.mjs verified.json identity.txt assets/coffee-094.zip |sha256sum|cut -d' ' -f1)
  export post_key
}
post(){
  check_verified
  require_tools
  export PI_COFFEE_TEST_CODEX_ROOT="$root/cli177"
  post_checks=$(node check.mjs verify)
  [[ -n $post_checks ]] || die 'missing post checks'
  export post_checks
  bash post.sh >> post.log 2>&1
  check_head
  printf '%s\n' "$post_key" > post.ok
}
archive(){
  check_verified
  [[ -f post.ok && $(cat post.ok) == "$post_key" ]] || die 'missing or changed post evidence'
  node check.mjs archive
  local out="$b/output-$phase_id"
  mkdir "$out"
  cp verified-summary.json "$out/"
  tar -czf "$out/verified.tgz" verified.json candidate/.coffee-verification/review.json review.md identity.txt
  local -a extra=()
  if [[ -n ${COFFEE_CONTENT_ROOT:-} ]];then
    node candidate/scripts/release-content.mjs pack "$b" "$out"
    extra=(stage-index.json)
  else
    tar -cf - -C stage packages recovery | gzip -1c > "$out/release.tar.gz"
  fi
  tar -czf "$out/proof.tgz" identity.txt attempts.log bundle-check.log install.log full.log post.log results previous run.sh post.sh check.mjs "${extra[@]}"
  (cd "$out" && sha256sum verified-summary.json verified.tgz proof.tgz release.tar.gz >SHA256SUMS)
  mv -T -n "$out" output
  [[ ! -e $out ]] || die 'output already present'
  (set -o noclobber; sha256sum identity.txt verify.status post.ok output/SHA256SUMS > archived.ok)
}
if [[ -e output ]];then
  [[ $requested == all && -d output && -f archived.ok && ! -L archived.ok ]] || die 'archive already present; inspect existing output'
  check_verified
  [[ -f post.ok && $(cat post.ok) == "$post_key" ]] || die 'changed post evidence'
  [[ $(cat archived.ok) == "$(sha256sum identity.txt verify.status post.ok output/SHA256SUMS)" ]] || die 'changed archive evidence'
  (cd output && sha256sum --quiet --strict -c SHA256SUMS) || die 'changed archived bytes'
  trap - EXIT
  printf '%s  reuse  %s  %s\n' "$phase_id" "$sha" "$tree" >> attempts.log
  echo 'reused prepare verify post archive'
  exit 0
fi
mkdir -p previous
for phase in prepare verify post archive; do
  if [[ $requested == all ]];then
    case $phase in
      prepare) if [[ -e prepared.ok ]];then continue;fi;;
      verify) if [[ -e verify.status ]];then continue;fi;;
      post) if [[ -e post.ok ]];then continue;fi;;
    esac
  elif [[ $requested != "$phase" ]];then continue;fi
  printf '%s  %s  %s  %s\n' "$phase_id" "$phase" "$sha" "$tree" >> attempts.log
  "$phase"
  finish
  echo "finished $phase"
done
trap - EXIT
