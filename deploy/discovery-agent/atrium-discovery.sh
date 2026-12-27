#!/bin/sh
# Atrium discovery agent (AUT-210). Reports this machine to Atrium so the asset inventory stays current.
#
#   ATRIUM_URL=https://atrium.example.com ATRIUM_DISCOVERY_KEY=atd_... ./atrium-discovery.sh
#
# Run it from cron (for example once an hour). It sends the hostname, serial number, MAC and IP addresses,
# operating system, CPU cores, RAM and installed packages. It sends nothing else and changes nothing on the machine.
# Needs: sh, curl. Works on Linux and macOS.
set -eu

: "${ATRIUM_URL:?Set ATRIUM_URL to your Atrium address}"
: "${ATRIUM_DISCOVERY_KEY:?Set ATRIUM_DISCOVERY_KEY to a key from Assets > Discovery}"

json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\n\r\t'; }
list_json() { # one value per line on stdin -> ["a","b"]
  first=1; printf '['
  while IFS= read -r v; do
    [ -z "$v" ] && continue
    [ $first -eq 1 ] || printf ','
    printf '"%s"' "$(json_escape "$v")"; first=0
  done
  printf ']'
}

host=$(hostname 2>/dev/null || uname -n)
os_name=$(uname -s)
if [ "$os_name" = "Darwin" ]; then
  serial=$(ioreg -l 2>/dev/null | awk -F'"' '/IOPlatformSerialNumber/ {print $4; exit}')
  os="macOS $(sw_vers -productVersion 2>/dev/null)"
  cpu=$(sysctl -n hw.ncpu 2>/dev/null || echo "")
  ram=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))
  macs=$(ifconfig 2>/dev/null | awk '/ether /{print $2}')
  ips=$(ifconfig 2>/dev/null | awk '/inet /{print $2}' | grep -v '^127\.')
  software=$(ls /Applications 2>/dev/null | sed 's/\.app$//')
  maker="Apple"; model=$(sysctl -n hw.model 2>/dev/null || echo "")
else
  serial=$(cat /sys/class/dmi/id/product_serial 2>/dev/null || true)
  os=$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -sr)
  cpu=$(nproc 2>/dev/null || echo "")
  ram=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0) / 1048576 ))
  macs=$(cat /sys/class/net/*/address 2>/dev/null | grep -v '^00:00:00:00:00:00$' || true)
  ips=$(hostname -I 2>/dev/null | tr ' ' '\n' || true)
  if command -v dpkg-query >/dev/null 2>&1; then software=$(dpkg-query -W -f='${Package}\n' 2>/dev/null)
  elif command -v rpm >/dev/null 2>&1; then software=$(rpm -qa --qf '%{NAME}\n' 2>/dev/null)
  else software=""; fi
  maker=$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null || true); model=$(cat /sys/class/dmi/id/product_name 2>/dev/null || true)
fi

body=$(printf '{"hostname":"%s","serial":"%s","os":"%s","cpu":"%s","ramGb":"%s","manufacturer":"%s","model":"%s","macs":%s,"ips":%s,"software":%s}' \
  "$(json_escape "$host")" "$(json_escape "$serial")" "$(json_escape "$os")" "$cpu" "$ram" \
  "$(json_escape "$maker")" "$(json_escape "$model")" \
  "$(printf '%s\n' "$macs" | list_json)" "$(printf '%s\n' "$ips" | list_json)" "$(printf '%s\n' "$software" | head -n 2000 | list_json)")

curl -fsS -X POST "${ATRIUM_URL%/}/api/assets/discovery/report" \
  -H "Content-Type: application/json" -H "X-Discovery-Key: ${ATRIUM_DISCOVERY_KEY}" \
  --data-binary "$body"
echo
