#!/usr/bin/env bash
set -euo pipefail

app="${1:?请传入 Autoloop 源码目录}"
test_dir="$(cd "$(dirname "$0")" && pwd)"
fixture=$(mktemp -d "$HOME/.steer-mqtt-rpc-test.XXXXXX")
container="steer-mqtt-rpc-${fixture##*.}"
image=eclipse-mosquitto:2.0.23
trap 'docker rm -f "$container" >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
chmod 755 "$fixture"
cat >"$fixture/mosquitto.conf" <<'EOF'
listener 1883
allow_anonymous false
password_file /fixture/passwd
acl_file /fixture/acl
EOF
cat >"$fixture/acl" <<'EOF'
user integration-hub
topic read steer/v1/steer/engines/991/workers/+/up/runtime
topic write steer/v1/steer/engines/991/workers/+/down/runtime
user integration-platform
topic read steer/v1/steer/workers/bootstrap/session-test/up
topic write steer/v1/steer/workers/bootstrap/session-test/down
user steer-managed-bootstrap-test
topic write steer/v1/steer/workers/bootstrap/session-test/up
topic read steer/v1/steer/workers/bootstrap/session-test/down
user steer-managed-worker-a-client
topic write steer/v1/steer/engines/991/workers/worker-a/up/runtime
topic read steer/v1/steer/engines/991/workers/worker-a/down/runtime
user steer-managed-worker-b
topic write steer/v1/steer/engines/991/workers/worker-b/up/runtime
topic read steer/v1/steer/engines/991/workers/worker-b/down/runtime
EOF

password="$(node -e '
  const {createHmac}=require("node:crypto");
  console.log(createHmac("sha256","bootstrap-fixture-secret-123456789")
    .update("steer-worker-session/v1/worker-a-client").digest("base64url"));
')"
docker run --rm -v "$fixture:/fixture" --entrypoint sh "$image" -c '
  set -e
  mosquitto_passwd -b -c /fixture/passwd integration-hub hub-fixture
  mosquitto_passwd -b /fixture/passwd integration-platform platform-fixture
  mosquitto_passwd -b /fixture/passwd steer-managed-bootstrap-test bootstrap-fixture-secret-123456789
  mosquitto_passwd -b /fixture/passwd steer-managed-worker-a-client "$1"
  mosquitto_passwd -b /fixture/passwd steer-managed-worker-b worker-b-fixture
  chmod 644 /fixture/passwd
' -- "$password"
docker run -d --name "$container" -v "$fixture:/fixture:ro" -p 127.0.0.1::1883 "$image" \
  mosquitto -c /fixture/mosquitto.conf >/dev/null
address="$(docker port "$container" 1883/tcp || { docker logs "$container" >&2; exit 1; })"

node "$test_dir/worker-mqtt.mjs" "$app" "mqtt://$address"
