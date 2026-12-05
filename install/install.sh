#!/bin/sh
set -eu

VERSION="0.16.0"
ARCHIVE_SHA256="44c11b1dbd2e463f63d2be1c4dd940f13cfa926c46e5547d9d80df70ddb1effc"
BASE_URL="https://workforce-command-production.vercel.app"
ENROLLMENT_CODE=""
ADAPTER="hermes"
ADAPTER_CONFIG=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url) BASE_URL="$2"; shift 2 ;;
    --code) ENROLLMENT_CODE="$2"; shift 2 ;;
    --adapter) ADAPTER="$2"; shift 2 ;;
    --adapter-config) ADAPTER_CONFIG="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$ENROLLMENT_CODE" ] || { printf "Workforcio one-time code: "; read -r ENROLLMENT_CODE; }

# Cloud consoles and startup scripts (AWS Session Manager, cloud-init) can start a shell without USER or HOME.
USER="${USER:-$(id -un)}"
if [ -z "${HOME:-}" ]; then
  HOME=$(getent passwd "$USER" 2>/dev/null | cut -d: -f6)
  [ -n "$HOME" ] || HOME=$(eval echo "~$USER")
fi
export USER HOME
# Agent CLIs usually live in ~/.local/bin, which browser consoles and `sudo -iu` shells can leave off PATH.
for DIR in "$HOME/.local/bin" "$HOME/.npm-global/bin" /usr/local/bin; do
  case ":$PATH:" in *":$DIR:"*) ;; *) if [ -d "$DIR" ]; then PATH="$PATH:$DIR"; fi ;; esac
done
export PATH

OS=$(uname -s)
INSTALL_DIR="$HOME/.local/share/workforcio-gateway"
RUNTIME_DIR="$HOME/.local/share/workforcio-node"
CONFIG_DIR="$HOME/.config/workforcio-gateway"
TOKEN_FILE="$CONFIG_DIR/token"
CONFIG_FILE="$CONFIG_DIR/config.json"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
PERSISTENCE_STATUS="Manual startup configuration required"

verify_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$2" "$1" | sha256sum -c - >/dev/null 2>&1
  else
    [ "$(shasum -a 256 "$1" | awk '{print $1}')" = "$2" ]
  fi
}
node_major() { "$1" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0; }
sudo_hint() {
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
    echo " You ran this with sudo, so it searched as root. Run the same command without sudo, as $SUDO_USER."
  fi
}

echo "[1/5] Checking this machine"
NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ] || [ "$(node_major "$NODE_BIN")" -lt 20 ]; then
  # Distribution packages are often older than Node.js 20 (Ubuntu 24.04 and Debian 12 ship 18, Amazon Linux 2023
  # installs 18 by default), so the gateway gets its own official Node.js LTS build. It needs no sudo and changes
  # nothing system-wide.
  NODE_RUNTIME_VERSION="24.22.2"
  case "$OS/$(uname -m)" in
    Linux/x86_64|Linux/amd64) NODE_PLATFORM="linux-x64"; NODE_SHA256="361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9" ;;
    Linux/aarch64|Linux/arm64) NODE_PLATFORM="linux-arm64"; NODE_SHA256="95c264150aceb7f3437a29fd6984924f5f8d1511ea3cbd6c508b83f6c555dae2" ;;
    Darwin/x86_64) NODE_PLATFORM="darwin-x64"; NODE_SHA256="d5e336d588c45be0c37dbd52cc29895593009ca4997a77a1fd02815131ed0e52" ;;
    Darwin/arm64) NODE_PLATFORM="darwin-arm64"; NODE_SHA256="aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a" ;;
    *) echo "Workforcio can't install Node.js automatically on $OS $(uname -m). Install Node.js 20+ from https://nodejs.org and run this command again." >&2; exit 1 ;;
  esac
  if [ "$OS" = "Linux" ]; then
    GLIBC=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)
    if [ -z "$GLIBC" ]; then
      echo "This Linux uses musl (for example Alpine), which the official Node.js builds don't support. Install Node.js 20+ with your package manager (apk add nodejs), then run this command again." >&2
      exit 1
    fi
    GLIBC_MINOR=${GLIBC#*.}
    GLIBC_MINOR=${GLIBC_MINOR%%.*}
    if [ "${GLIBC%%.*}" -lt 2 ] || { [ "${GLIBC%%.*}" -eq 2 ] && [ "$GLIBC_MINOR" -lt 28 ]; }; then
      echo "This Linux release is too old for Node.js 20+ (glibc $GLIBC; 2.28 or newer is needed). Use a current image such as Ubuntu 24.04, Debian 12 or Amazon Linux 2023." >&2
      exit 1
    fi
  fi
  NODE_HOME="$RUNTIME_DIR/node-v$NODE_RUNTIME_VERSION-$NODE_PLATFORM"
  if [ ! -x "$NODE_HOME/bin/node" ]; then
    echo "Node.js 20+ was not found. Installing a private Node.js $NODE_RUNTIME_VERSION for the gateway."
    curl -fsSL "https://nodejs.org/dist/v$NODE_RUNTIME_VERSION/node-v$NODE_RUNTIME_VERSION-$NODE_PLATFORM.tar.gz" -o "$TMP_DIR/node.tar.gz" || { echo "This machine couldn't download Node.js from nodejs.org. Check that it can make outbound HTTPS connections, then run this command again." >&2; exit 1; }
    verify_sha256 "$TMP_DIR/node.tar.gz" "$NODE_SHA256" || { echo "Node.js package verification failed." >&2; exit 1; }
    mkdir -p "$RUNTIME_DIR"
    tar -xzf "$TMP_DIR/node.tar.gz" -C "$RUNTIME_DIR"
  fi
  PATH="$NODE_HOME/bin:$PATH"
  export PATH
fi
NODE_MAJOR=$(node_major "$(command -v node)")
[ "$NODE_MAJOR" -ge 20 ] || { echo "Workforcio needs Node.js 20+, but found Node.js $NODE_MAJOR. Install the current LTS release from https://nodejs.org and run this command again." >&2; exit 1; }

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"
echo "[2/5] Downloading the verified Workforcio Gateway"
# Workforcio is served over IPv4 only, so IPv6-only servers (an option at Hetzner and AWS) can't reach it.
curl -fsSL "$BASE_URL/gateway/releases/$VERSION/workforcio-gateway-$VERSION.tar.gz" -o "$TMP_DIR/gateway.tar.gz" || { echo "This machine couldn't reach $BASE_URL. Check that its firewall or security group allows outbound HTTPS (TCP 443) and that it has a public IPv4 address or a NAT gateway." >&2; exit 1; }
verify_sha256 "$TMP_DIR/gateway.tar.gz" "$ARCHIVE_SHA256" || { echo "Gateway package verification failed." >&2; exit 1; }
tar -xzf "$TMP_DIR/gateway.tar.gz" -C "$INSTALL_DIR"

if [ "$ADAPTER" = "hermes" ]; then
  echo "[3/5] Finding your Hermes agents"
  HERMES_PATH=$(command -v hermes || true)
  [ -n "$HERMES_PATH" ] || { echo "Hermes is not installed or is not available in PATH. Install Hermes on this machine, then run the same Workforcio command again.$(sudo_hint)" >&2; exit 1; }
  node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({baseUrl:process.argv[2],tokenFile:process.argv[3],adapter:{type:'hermes',executable:process.argv[4]},heartbeatMs:30000,pollMs:2000},null,2))" "$CONFIG_FILE" "$BASE_URL" "$TOKEN_FILE" "$HERMES_PATH"
elif [ "$ADAPTER" = "openclaw" ]; then
  echo "[3/5] Finding your OpenClaw agents"
  OPENCLAW_PATH=$(command -v openclaw || true)
  [ -n "$OPENCLAW_PATH" ] || { echo "OpenClaw was not found. Install and configure OpenClaw first, then run this command again.$(sudo_hint)" >&2; exit 1; }
  node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({baseUrl:process.argv[2],tokenFile:process.argv[3],adapter:{type:'openclaw',executable:process.argv[4]},heartbeatMs:30000,pollMs:2000},null,2))" "$CONFIG_FILE" "$BASE_URL" "$TOKEN_FILE" "$OPENCLAW_PATH"
elif [ "$ADAPTER" = "generic-cli" ]; then
  [ -n "$ADAPTER_CONFIG" ] || { echo "Custom CLI adapter configuration is required." >&2; exit 1; }
  node -e "const fs=require('fs');const adapter=JSON.parse(Buffer.from(process.argv[4],'base64url'));fs.writeFileSync(process.argv[1],JSON.stringify({baseUrl:process.argv[2],tokenFile:process.argv[3],adapter,heartbeatMs:30000,pollMs:2000},null,2))" "$CONFIG_FILE" "$BASE_URL" "$TOKEN_FILE" "$ADAPTER_CONFIG"
else
  echo "Unsupported adapter: $ADAPTER" >&2; exit 1
fi
chmod 600 "$CONFIG_FILE"
echo "[4/5] Connecting this machine to your Workforcio account"
if [ -s "$TOKEN_FILE" ]; then
  if node -e "const fs=require('fs');const token=fs.readFileSync(process.argv[1],'utf8').trim();fetch(new URL('/api/connector/heartbeat',process.argv[2]),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({agents:[],connectorVersion:process.argv[3]}),signal:AbortSignal.timeout(30000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$TOKEN_FILE" "$BASE_URL" "$VERSION"; then
    echo "This machine is already connected. Its secure gateway token is valid."
  else
    echo "The saved gateway token is no longer valid. Reconnecting with the new one-time code."
    rm -f "$TOKEN_FILE"
    node "$INSTALL_DIR/src/cli.mjs" enroll --url "$BASE_URL" --code "$ENROLLMENT_CODE" --token-file "$TOKEN_FILE"
  fi
else
  node "$INSTALL_DIR/src/cli.mjs" enroll --url "$BASE_URL" --code "$ENROLLMENT_CODE" --token-file "$TOKEN_FILE"
fi

if [ "$OS" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/io.workforcio.gateway.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  NODE_PATH=$(command -v node)
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>io.workforcio.gateway</string><key>ProgramArguments</key><array><string>$NODE_PATH</string><string>$INSTALL_DIR/src/cli.mjs</string><string>run</string><string>--config</string><string>$CONFIG_FILE</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>StandardOutPath</key><string>$CONFIG_DIR/gateway.log</string><key>StandardErrorPath</key><string>$CONFIG_DIR/gateway-error.log</string></dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/io.workforcio.gateway" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  if launchctl print "gui/$(id -u)/io.workforcio.gateway" >/dev/null 2>&1; then
    PERSISTENCE_STATUS="Verified: starts automatically whenever this macOS user logs in"
  else
    echo "Workforcio started, but macOS did not confirm the LaunchAgent. Run the installer again after logging into the desktop." >&2
  fi
else
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  NODE_PATH=$(command -v node)
  RUNNER="$CONFIG_DIR/run-gateway.sh"
  STARTER="$CONFIG_DIR/start-gateway.sh"
  PID_FILE="$CONFIG_DIR/gateway.pid"
  cat > "$RUNNER" <<EOF
#!/bin/sh
PATH="$PATH"
export PATH
while :; do
  "$NODE_PATH" "$INSTALL_DIR/src/cli.mjs" run --config "$CONFIG_FILE"
  STATUS=\$?
  echo "Workforcio Gateway exited with status \$STATUS; restarting in 5 seconds." >&2
  sleep 5
done
EOF
  cat > "$STARTER" <<EOF
#!/bin/sh
PID_FILE="$PID_FILE"
if [ "\${1:-}" = "--restart" ] && [ -s "\$PID_FILE" ]; then
  OLD_PID=\$(cat "\$PID_FILE")
  command -v pkill >/dev/null 2>&1 && pkill -TERM -P "\$OLD_PID" 2>/dev/null || true
  kill "\$OLD_PID" 2>/dev/null || true
  rm -f "\$PID_FILE"
  sleep 1
fi
if [ -s "\$PID_FILE" ] && kill -0 "\$(cat "\$PID_FILE")" 2>/dev/null; then
  exit 0
fi
nohup "$RUNNER" </dev/null >>"$CONFIG_DIR/gateway.log" 2>>"$CONFIG_DIR/gateway-error.log" &
echo \$! > "\$PID_FILE"
EOF
  chmod 700 "$RUNNER" "$STARTER"
  cat > "$UNIT_DIR/workforcio-gateway.service" <<EOF
[Unit]
Description=Workforcio Gateway
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
Environment="PATH=$PATH"
ExecStart=$NODE_PATH $INSTALL_DIR/src/cli.mjs run --config $CONFIG_FILE
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=default.target
EOF
  # Containers and VM images without systemd often run supervisord, which also starts its programs at boot.
  supervisor_ready() {
    SUPERVISOR_DIR="${WORKFORCIO_SUPERVISOR_DIR:-}"
    if [ -z "$SUPERVISOR_DIR" ]; then
      for DIR in /etc/supervisor/conf.d /etc/supervisord.d; do
        if [ -d "$DIR" ]; then SUPERVISOR_DIR="$DIR"; break; fi
      done
    fi
    [ -n "$SUPERVISOR_DIR" ] && command -v supervisorctl >/dev/null 2>&1 || return 1
    AS_ADMIN=""
    if [ ! -w "$SUPERVISOR_DIR" ]; then
      [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1 || return 1
      AS_ADMIN="sudo -n"
    fi
    $AS_ADMIN supervisorctl pid 2>/dev/null | grep -Eq '^[0-9]+$'
  }
  if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable --now workforcio-gateway.service >/dev/null 2>&1; then
    if command -v loginctl >/dev/null 2>&1; then
      if [ "$(id -u)" -eq 0 ]; then
        loginctl enable-linger "$USER" >/dev/null 2>&1 || true
      elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
        sudo -n loginctl enable-linger "$USER" >/dev/null 2>&1 || true
      fi
    fi
    if systemctl --user is-enabled --quiet workforcio-gateway.service && systemctl --user is-active --quiet workforcio-gateway.service; then
      if command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)" = "yes" ]; then
        PERSISTENCE_STATUS="Verified: systemd user service starts at boot and remains available after logout"
      else
        PERSISTENCE_STATUS="Verified: systemd user service starts automatically when $USER logs in"
        echo "For startup before login, an administrator can run: sudo loginctl enable-linger $USER"
      fi
    fi
  elif command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && systemctl show-environment >/dev/null 2>&1; then
    echo "No systemd user session was found. Installing a system service for this headless machine."
    SYSTEM_UNIT="$TMP_DIR/workforcio-gateway.service"
    SERVICE_USER=$(id -un)
    cat > "$SYSTEM_UNIT" <<EOF
[Unit]
Description=Workforcio Gateway
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=$SERVICE_USER
Environment=HOME=$HOME
Environment="PATH=$PATH"
WorkingDirectory=$INSTALL_DIR
ExecStart=$NODE_PATH $INSTALL_DIR/src/cli.mjs run --config $CONFIG_FILE
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOF
    if [ "$(id -u)" -eq 0 ]; then
      install -m 644 "$SYSTEM_UNIT" /etc/systemd/system/workforcio-gateway.service
      systemctl daemon-reload
      systemctl enable --now workforcio-gateway.service
    elif command -v sudo >/dev/null 2>&1; then
      sudo install -m 644 "$SYSTEM_UNIT" /etc/systemd/system/workforcio-gateway.service
      sudo systemctl daemon-reload
      sudo systemctl enable --now workforcio-gateway.service
    else
      echo "Workforcio needs administrator access to install its background service on this headless machine. Install sudo, then run the same Workforcio command again." >&2
      exit 1
    fi
    if systemctl is-enabled --quiet workforcio-gateway.service && systemctl is-active --quiet workforcio-gateway.service; then
      PERSISTENCE_STATUS="Verified: system service starts automatically at VM boot"
    else
      echo "The system service was installed, but its enabled and active states could not be verified." >&2
      exit 1
    fi
  elif supervisor_ready; then
    echo "This machine does not run systemd. Registering the gateway with supervisord."
    if [ -s "$PID_FILE" ]; then
      OLD_PID=$(cat "$PID_FILE")
      kill "$OLD_PID" 2>/dev/null || true
      command -v pkill >/dev/null 2>&1 && pkill -TERM -P "$OLD_PID" 2>/dev/null || true
      rm -f "$PID_FILE"
    fi
    if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -Fq "$STARTER"; then
      crontab -l 2>/dev/null | grep -Fv "$STARTER" > "$TMP_DIR/crontab" || true
      crontab "$TMP_DIR/crontab"
    fi
    case "$SUPERVISOR_DIR" in
      */supervisord.d) SUPERVISOR_CONF="$SUPERVISOR_DIR/workforcio-gateway.ini" ;;
      *) SUPERVISOR_CONF="$SUPERVISOR_DIR/workforcio-gateway.conf" ;;
    esac
    {
      echo "[program:workforcio-gateway]"
      echo "command=$NODE_PATH $INSTALL_DIR/src/cli.mjs run --config $CONFIG_FILE"
      echo "directory=$INSTALL_DIR"
      [ "$(id -u)" -eq 0 ] || echo "user=$(id -un)"
      echo "environment=HOME=\"$HOME\",PATH=\"$PATH\""
      echo "autostart=true"
      echo "autorestart=true"
      echo "startsecs=5"
      echo "stopwaitsecs=30"
      echo "stdout_logfile=$CONFIG_DIR/gateway.log"
      echo "stderr_logfile=$CONFIG_DIR/gateway-error.log"
      echo "stdout_logfile_maxbytes=5MB"
      echo "stderr_logfile_maxbytes=5MB"
    } > "$TMP_DIR/workforcio-gateway.conf"
    $AS_ADMIN install -m 644 "$TMP_DIR/workforcio-gateway.conf" "$SUPERVISOR_CONF"
    $AS_ADMIN supervisorctl reread >/dev/null
    $AS_ADMIN supervisorctl update workforcio-gateway >/dev/null
    # update leaves an unchanged program running the previous files, so restart it onto the version just installed.
    $AS_ADMIN supervisorctl restart workforcio-gateway >/dev/null
    WAITED=0
    until $AS_ADMIN supervisorctl status workforcio-gateway 2>/dev/null | grep -q RUNNING; do
      WAITED=$((WAITED + 1))
      if [ "$WAITED" -ge 20 ]; then
        echo "supervisord did not report the gateway as running. Review $CONFIG_DIR/gateway-error.log for details." >&2
        exit 1
      fi
      sleep 1
    done
    PERSISTENCE_STATUS="Verified: supervisord restarts the gateway and starts it whenever supervisord starts ($SUPERVISOR_CONF)"
  else
    echo "This machine does not run systemd or supervisord. Starting the portable Workforcio background supervisor."
    "$STARTER" --restart
    sleep 1
    if ! [ -s "$PID_FILE" ] || ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "Workforcio could not start its portable background supervisor. Review $CONFIG_DIR/gateway-error.log for details." >&2
      exit 1
    fi
    if command -v crontab >/dev/null 2>&1; then
      CRON_FILE="$TMP_DIR/crontab"
      crontab -l 2>/dev/null | grep -Fv "$STARTER" > "$CRON_FILE" || true
      printf '@reboot %s\n' "$STARTER" >> "$CRON_FILE"
      crontab "$CRON_FILE"
      if crontab -l 2>/dev/null | grep -Fq "@reboot $STARTER"; then
        if command -v pgrep >/dev/null 2>&1 && { pgrep -x cron >/dev/null 2>&1 || pgrep -x crond >/dev/null 2>&1; }; then
          PERSISTENCE_STATUS="Verified: portable supervisor restarts through the active cron service at VM boot"
        else
          PERSISTENCE_STATUS="NOT persistent: no cron daemon is running, so the gateway will stop at the next reboot"
          echo "WARNING: The gateway is running now, but nothing on this machine will start it again after a reboot. Add $STARTER to this machine's startup, or install supervisord, then run this command again." >&2
        fi
      else
        echo "Workforcio could not verify its @reboot startup entry." >&2
        exit 1
      fi
    else
      PERSISTENCE_STATUS="NOT persistent: no systemd, supervisord or crontab was found, so the gateway will stop at the next reboot"
      echo "WARNING: The gateway is running now, but nothing on this machine will start it again after a reboot. Add $STARTER to this machine's startup, or install supervisord, then run this command again." >&2
    fi
  fi
fi

echo "Persistence: $PERSISTENCE_STATUS"
echo "[5/5] Workforcio Gateway $VERSION started. Return to Workforcio; it will confirm when the first heartbeat arrives."
