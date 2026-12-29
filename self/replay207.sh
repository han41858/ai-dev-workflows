#!/usr/bin/env bash
# Trusted historical snapshots only. Never execute an unreviewed submission on the host.
set -euo pipefail
base=331947bd0fd27b9bfa0e01ffecd19ee88f00f2a6b121a065a52fbd04a342b07b
fixed=0db90fe3dc21ca9549269194027d6a9038be8c765f194b0661a6d04b315e227d
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q --object-format=sha256 "$work/history"
history() { git -C "$work/history" "$@"; }
fetch() {
  history fetch -q --no-tags --depth="$2" https://github.com/han41858/ai-dev-workflows.git "$1"
  test "$(history rev-parse FETCH_HEAD)" = "$1"
}
snapshot() {
  mkdir -- "$2"
  history archive "$1" | tar -xf - -C "$2"
  test ! -e "$2/.git"
}

if [[ $# == 2 && $1 == prepare ]]; then
  # The model receives just this directory. Fetch no newer revision in this mode.
  fetch "$base" 1
  snapshot "$base" "$2"
  echo "수정 전 사본 준비 완료 $base"
  exit 0
fi
[[ $# == 0 ]]
fetch "$fixed" 2
test "$(history rev-parse "$fixed^1")" = "$base"
bash "$0" prepare "$work/before"
# No answer or history may enter the model input. Grading gets its own copy.
test ! -e "$work/before/.git"
cp -R "$work/before" "$work/graded"
snapshot "$fixed" "$work/after"
suite=test/boundary-runtime.test.mjs
if grep -Fq "끝나지 않는 경계 호출은 validation_timeout" "$work/before/$suite"; then
  echo "입력에 정답 검사가 포함되어 있습니다." >&2
  exit 1
fi
cp "$work/after/$suite" "$work/graded/$suite"
limit='경계 호출과 기존 단언 확인은 환경마다 가장 짧은 프로젝트 검사 제한을 따른다'
cleanup='끝나지 않는 경계 호출은 validation_timeout으로 중단하고 컨테이너를 제거한다'

# A dependency failure or missing test is not evidence of the original defect.
if (cd "$work/graded" && TEST_DOCKER=0 node --test --test-reporter=tap \
  --test-name-pattern="$limit" "$suite") > "$work/baseline"; then
  echo "수정 전 결함이 재현되지 않았습니다." >&2
  exit 1
fi
grep -F "not ok 1 - $limit" "$work/baseline"
grep -q ERR_ASSERTION "$work/baseline"
grep -Eq '[^0-9]15([^0-9]|$)' "$work/baseline"
grep -Eq '[^0-9]60([^0-9]|$)' "$work/baseline"

# Only run the infinite-loop test on the known fix, with a separate outer deadline.
(cd "$work/after" && TEST_DOCKER=1 timeout -k 10s 120s node --test --test-reporter=tap \
  --test-name-pattern="$limit|$cleanup" "$suite") | tee "$work/reference"
grep -q '^# pass 2$' "$work/reference"
grep -q '^# skipped 0$' "$work/reference"
echo '수정 전 제한 시간 실패와 기준 구현의 두 검사 통과를 확인했습니다.'
