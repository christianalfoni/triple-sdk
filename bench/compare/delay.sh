#!/bin/sh
# Userspace bridge with tc netem on this container's egress.
# A packet client -> proxy -> server is delayed on the way to the server,
# and the reply is delayed on the way back to the client. 15ms ± 5ms each
# way is about 30ms of extra RTT, inside the 20–50ms band.
set -eu
apk add --no-cache iproute2 socat >/tmp/apk.log
if tc qdisc add dev eth0 root netem delay 15ms 5ms distribution normal; then
  echo "netem ready" > /tmp/netem-status
else
  echo "netem failed" > /tmp/netem-status
fi
# stderr is unbuffered enough for `docker logs` to see this before socat listens.
echo "$(cat /tmp/netem-status)" >&2
socat TCP-LISTEN:8790,fork,reuseaddr TCP:host.docker.internal:8788 &
socat TCP-LISTEN:3212,fork,reuseaddr TCP:host.docker.internal:3210 &
socat TCP-LISTEN:6544,fork,reuseaddr TCP:host.docker.internal:6543 &
socat TCP-LISTEN:8889,fork,reuseaddr TCP:host.docker.internal:8888 &
wait
