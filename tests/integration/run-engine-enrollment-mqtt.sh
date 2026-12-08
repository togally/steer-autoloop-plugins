#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "$0")" && pwd)"
fixture="$(mktemp -d "$HOME/.steer-engine-enroll-test.XXXXXX")"
container="steer-engine-enroll-${fixture##*.}"
image=eclipse-mosquitto:2.0.23
trap 'docker rm -f "$container" >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
chmod 755 "$fixture"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$fixture/broker.key" -out "$fixture/broker.crt" 2>/dev/null
chmod 644 "$fixture/broker.key"
cat >"$fixture/mosquitto.conf" <<'EOF'
listener 8883
allow_anonymous false
password_file /fixture/passwd
acl_file /fixture/acl
certfile /fixture/broker.crt
keyfile /fixture/broker.key
EOF
cat >"$fixture/acl" <<'EOF'
user fixture-issuer
topic read steer/v1/steer/engines/bootstrap/+/up
topic write steer/v1/steer/engines/bootstrap/+/down
EOF

docker run --rm -v "$fixture:/fixture" --entrypoint sh "$image" -c '
  set -e
  mosquitto_passwd -b -c /fixture/passwd fixture-issuer issuer-fixture
'
for mode_and_number in new:501 adopt:502 switch:503 replace:504; do
  mode="${mode_and_number%:*}"
  number="${mode_and_number#*:}"
  client="test-steer-autoloop-$number"
  engine="$((number+490))"
  if [[ "$mode" == replace ]]; then engine=991; fi
  formal_password="$(node --input-type=module -e '
    import {createHmac} from "node:crypto";
    const [client,mode] = process.argv.slice(1);
    console.log(createHmac("sha256","isolated-bootstrap-fixture-strong-password")
      .update("steer-engine-session/v1/"+client+"/fixture-engine-"+mode).digest("base64url"));
  ' "$client" "$mode")"
  cat >>"$fixture/acl" <<EOF
user steer-managed-bootstrap-engine-$mode
topic read steer/v1/steer/engines/bootstrap/session-$mode/down
topic write steer/v1/steer/engines/bootstrap/session-$mode/up
user steer-managed-$client
topic write steer/v1/steer/engines/$engine/up/status
EOF
  docker run --rm -v "$fixture:/fixture" --entrypoint sh "$image" -c '
    set -e
    mosquitto_passwd -b /fixture/passwd "steer-managed-bootstrap-engine-$1" isolated-bootstrap-fixture-strong-password
    mosquitto_passwd -b /fixture/passwd "steer-managed-$2" "$3"
  ' -- "$mode" "$client" "$formal_password"
done
chmod 644 "$fixture/passwd"

docker run -d --name "$container" -v "$fixture:/fixture:ro" -p 127.0.0.1::8883 "$image" \
  mosquitto -c /fixture/mosquitto.conf >/dev/null
address="$(docker port "$container" 8883/tcp || { docker logs "$container" >&2; exit 1; })"
node "$test_dir/engine-enrollment-mqtt.mjs" "$fixture" "mqtts://$address"
