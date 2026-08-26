#!/bin/sh
set -e
PASS=0
FAIL=0
SKIP=0

run_test() {
name="$1"
shift
if "$@"; then
PASS=$((PASS + 1))
echo "PASS: $name"
else
FAIL=$((FAIL + 1))
echo "FAIL: $name"
fi
}

skip_test() {
SKIP=$((SKIP + 1))
echo "SKIP: $1"
}

. "$(dirname "$0")/test_parsers.sh"
run_parser_tests

echo "Results: $PASS passed, $FAIL failed, $SKIP skipped"
[ "$FAIL" -eq 0 ]
