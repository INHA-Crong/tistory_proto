#!/usr/bin/env bash
# 서버 안에서 하는 확인. `sudo bash check.sh`
set -u
S="$(cat "${PG_SECRET_FILE:-/etc/pii-guard/origin-secret}")"
B="http://127.0.0.1:${PG_PORT:-80}"
pass() { echo "OK   $1"; }
fail() { echo "FAIL $1"; FAILED=1; }
FAILED=0
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(code $B/health)" = 403 ] && pass "비밀 헤더 없으면 403" || fail "비밀 헤더 없는 요청이 막히지 않음"
[ "$(code -H "X-PG-Origin: wrong" $B/health)" = 403 ] && pass "틀린 비밀 헤더 403" || fail "틀린 비밀 헤더"
curl -s -H "X-PG-Origin: $S" $B/health | grep -q '"model_loaded":true' && pass "/health: 모델 로드됨" || fail "/health"
[ "$(code -H "X-PG-Origin: $S" $B/demo)" = 404 ] && pass "/demo는 밖에 안 나감(404)" || fail "/demo가 열려 있음"
R="$(curl -s -H "X-PG-Origin: $S" -H 'content-type: application/json' -d '{"text":"저는 홍길동이고 연락처는 010-1234-5678 입니다.","platform":"tistory"}' $B/analyze)"
echo "$R" | grep -q '"전화번호"' && echo "$R" | grep -q '"성명"' && pass "/analyze: 성명·전화번호 탐지" || fail "/analyze 응답: $R"
BIG="$(python3 -c 'print("{\"text\":\"" + "가"*30000 + "\",\"platform\":\"x\"}")')"
[ "$(echo "$BIG" | code -H "X-PG-Origin: $S" -H 'content-type: application/json' --data-binary @- $B/analyze)" = 413 ] && pass "64KB 초과 본문은 413" || fail "본문 크기 제한"
[ "$(code -H "X-PG-Origin: $S" -X POST -H 'content-type: application/json' -d '{"text":"가","platform":"x"}' $B/health)" != 200 ] && pass "/health는 POST 불가" || fail "/health POST"
# 요청 제한: 같은 IP로 빠르게 40번 보내면 429가 나와야 한다 (실행 후 1분쯤 지나야 풀린다)
N=0; for i in $(seq 1 40); do c="$(code -H "X-PG-Origin: $S" -H 'content-type: application/json' -d '{"text":"가","platform":"x"}' $B/analyze)"; [ "$c" = 429 ] && N=$((N+1)); done
[ "$N" -gt 0 ] && pass "요청 제한 동작 (429 ${N}번)" || fail "요청 제한이 동작하지 않음"
echo "---"; [ "$FAILED" = 0 ] && echo "모두 통과" || { echo "실패 항목이 있습니다"; exit 1; }
