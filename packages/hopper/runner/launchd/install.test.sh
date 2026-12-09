#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home/.config/factory-hopper" "$tmp/bin"
printf '{}\n' > "$tmp/home/.config/factory-hopper/config.json"
chmod 600 "$tmp/home/.config/factory-hopper/config.json"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/orca"
chmod +x "$tmp/bin/orca"
mkdir -p "$tmp/claude-bin"
cp "$tmp/bin/orca" "$tmp/claude-bin/claude"
HOME="$tmp/home" PATH="$tmp/bin:$tmp/claude-bin:$PATH" FACTORY_LAUNCHD_RENDER_ONLY=1 \
	sh "$root/packages/hopper/runner/launchd/install.sh"
plist="$tmp/home/Library/LaunchAgents/com.mcwestling.factory-hopper.runner.plist"
# The Fable check's judge needs `claude` on the Runner's PATH.
case "$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:PATH' "$plist")" in
  "$tmp/bin:$tmp/claude-bin:"*) ;;
  *) echo "runner.plist PATH lacks claude's directory" >&2; exit 1 ;;
esac
menu_plist="$tmp/home/Library/LaunchAgents/com.mcwestling.factory-hopper.menubar.plist"
plutil -lint "$plist"
plutil -lint "$menu_plist"
grep -q '<key>RunAtLoad</key>' "$plist"
grep -q '<key>KeepAlive</key>' "$plist"
grep -q "$tmp/home/Library/Logs/factory-hopper/runner.log" "$plist"

# Menu bar LaunchAgent runs the executable directly, restarts on non-zero exit, and logs to menubar.log.
menu_bin="$tmp/home/Applications/Factory Hopper.app/Contents/MacOS/FactoryHopperMenuBar"
menu_log="$tmp/home/Library/Logs/factory-hopper/menubar.log"
[ "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$menu_plist")" = "$menu_bin" ]
if /usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$menu_plist" >/dev/null 2>&1; then
  echo "menubar.plist passed extra ProgramArguments instead of running the executable directly" >&2
  exit 1
fi
[ "$(/usr/libexec/PlistBuddy -c 'Print :RunAtLoad' "$menu_plist")" = "true" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :KeepAlive:SuccessfulExit' "$menu_plist")" = "false" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :StandardOutPath' "$menu_plist")" = "$menu_log" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :StandardErrorPath' "$menu_plist")" = "$menu_log" ]

# --app-only also creates the log directory and renders the menu plist without Runner config.
rm -rf "$tmp/home/Library/Logs" "$menu_plist"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" FACTORY_LAUNCHD_RENDER_ONLY=1 \
	sh "$root/packages/hopper/runner/launchd/install.sh" --app-only
[ -d "$tmp/home/Library/Logs/factory-hopper" ]
plutil -lint "$menu_plist"
[ "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$menu_plist")" = "$menu_bin" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :KeepAlive:SuccessfulExit' "$menu_plist")" = "false" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :StandardOutPath' "$menu_plist")" = "$menu_log" ]
[ "$(/usr/libexec/PlistBuddy -c 'Print :StandardErrorPath' "$menu_plist")" = "$menu_log" ]
app="$tmp/home/Applications/Factory Hopper.app"
plutil -lint "$app/Contents/Info.plist"
[ -x "$app/Contents/MacOS/FactoryHopperMenuBar" ]
[ -f "$app/Contents/Resources/runner/launchd/install.sh" ]

runner="$app/Contents/Resources/runner/runner.ts"
cli_runner=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist")
[ "$cli_runner" = "$runner" ]
case "$cli_runner" in "$root"/*) exit 1 ;; esac
for file in runner/runner.ts runner/launchd/install.sh runner/launchd/runner.plist job.ts parse-issue.ts settings.ts contract.ts; do
  [ -f "$app/Contents/Resources/$file" ]
done
[ "$(cat "$app/Contents/Resources/checkout")" = "$root" ]
HOME="$tmp/home" PATH="$tmp/bin:$PATH" FACTORY_LAUNCHD_RENDER_ONLY=1   sh "$app/Contents/Resources/runner/launchd/install.sh" --install-runner
bundled_runner=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist")
[ "$bundled_runner" = "$cli_runner" ]

# A failed build must leave the existing Runner LaunchAgent untouched.
cp "$plist" "$tmp/before.plist"
printf '#!/bin/sh\nexit 1\n' > "$tmp/bin/swiftc"
chmod +x "$tmp/bin/swiftc"
if HOME="$tmp/home" PATH="$tmp/bin:$PATH" FACTORY_LAUNCHD_RENDER_ONLY=1   sh "$root/packages/hopper/runner/launchd/install.sh"; then
  echo "installation accepted a failed build" >&2
  exit 1
fi
cmp "$plist" "$tmp/before.plist"

# A staged build writes only the staging directory.
rm -f "$tmp/bin/swiftc"
staged="$tmp/staged.app"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" sh "$root/packages/hopper/runner/launchd/install.sh" --build-app "$staged"
for file in runner/runner.ts runner/launchd/install.sh runner/launchd/runner.plist menubar/menubar.plist job.ts parse-issue.ts settings.ts contract.ts; do
  cmp "$staged/Contents/Resources/$file" "$root/packages/hopper/$file"
done
[ -x "$staged/Contents/MacOS/FactoryHopperMenuBar" ]
cmp "$plist" "$tmp/before.plist"

# The build stamps its time in UTC, which the menu shows as "Build: <time>".
before=$(date -u '+%Y-%m-%d %H:%M UTC')
HOME="$tmp/home" PATH="$tmp/bin:$PATH" sh "$root/packages/hopper/runner/launchd/install.sh" --build-app "$staged"
after=$(date -u '+%Y-%m-%d %H:%M UTC')
built=$(/usr/libexec/PlistBuddy -c 'Print :FactoryBuildTime' "$staged/Contents/Info.plist")
[ "$built" = "$before" ] || [ "$built" = "$after" ] || { echo "build time $built isn't $before" >&2; exit 1; }

# Install, --app-only and --reload-app restart the menu bar app only through launchctl, never pkill or open.
log="$tmp/calls"
loaded_flag="$tmp/menu-loaded"
disabled_flag="$tmp/menu-disabled"
fail_bootstrap="$tmp/fail-bootstrap"
cat > "$tmp/bin/launchctl" <<EOF
#!/bin/sh
echo "launchctl \$*" >> "$log"
case "\$1 \$2" in
  "print-disabled "*) [ -f "$disabled_flag" ] && echo '	"com.mcwestling.factory-hopper.menubar" => disabled' || true ;;
  "print "*".menubar") [ -f "$loaded_flag" ] ;;
  "bootout "*".menubar") rm -f "$loaded_flag" ;;
  "bootstrap "*)
    case "\$3" in
      *.menubar.plist)
        [ -f "$fail_bootstrap" ] && exit 5
        : > "$loaded_flag" ;;
    esac ;;
esac
EOF
printf '#!/bin/sh\necho "pkill $*" >> "%s"\nexit 99\n' "$log" > "$tmp/bin/pkill"
printf '#!/bin/sh\necho "open $*" >> "%s"\nexit 99\n' "$log" > "$tmp/bin/open"
chmod +x "$tmp/bin/launchctl" "$tmp/bin/pkill" "$tmp/bin/open"
for option in "" --app-only --reload-app; do
  : > "$log"
  : > "$loaded_flag"
  rm -f "$disabled_flag" "$fail_bootstrap"
  printf '<plist>stale</plist>\n' > "$menu_plist"
  HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
    sh "$root/packages/hopper/runner/launchd/install.sh" $option
  if grep -qE '^(pkill|open) ' "$log"; then
    echo "install.sh $option called pkill or open" >&2
    cat "$log" >&2
    exit 1
  fi
  [ "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$menu_plist")" = "$menu_bin" ]
  [ "$(/usr/libexec/PlistBuddy -c 'Print :KeepAlive:SuccessfulExit' "$menu_plist")" = "false" ]
  bootout=$(grep -n "^launchctl bootout gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log" | cut -d: -f1)
  bootstrap=$(grep -n "^launchctl bootstrap gui/$(id -u) .*menubar.plist$" "$log" | cut -d: -f1)
  [ -n "$bootout" ] && [ -n "$bootstrap" ] && [ "$bootout" -lt "$bootstrap" ] || {
    echo "install.sh $option didn't bootout then bootstrap the menu bar agent" >&2
    cat "$log" >&2
    exit 1
  }
  if grep -q "^launchctl disable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log"; then
    echo "install.sh $option disabled an enabled menu bar agent" >&2
    cat "$log" >&2
    exit 1
  fi

  # When Start at login was disabled, reloading still refreshes and restarts the app, then restores disabled.
  : > "$log"
  rm -f "$loaded_flag"
  : > "$disabled_flag"
  HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
    sh "$root/packages/hopper/runner/launchd/install.sh" $option
  enable=$(grep -n "^launchctl enable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log" | cut -d: -f1)
  bootstrap=$(grep -n "^launchctl bootstrap gui/$(id -u) .*menubar.plist$" "$log" | cut -d: -f1)
  disable=$(grep -n "^launchctl disable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log" | cut -d: -f1)
  [ -n "$enable" ] && [ -n "$bootstrap" ] && [ -n "$disable" ] && [ "$enable" -lt "$bootstrap" ] && [ "$bootstrap" -lt "$disable" ] || {
    echo "install.sh $option didn't reload and restore disabled login switch" >&2
    cat "$log" >&2
    exit 1
  }
done

# Even if bootstrap fails on a disabled agent, --reload-app restores disabled and exits non-zero.
: > "$log"
: > "$disabled_flag"
: > "$fail_bootstrap"
if HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
  sh "$root/packages/hopper/runner/launchd/install.sh" --reload-app; then
  echo "install.sh --reload-app accepted a failed bootstrap" >&2
  exit 1
fi
grep -q "^launchctl disable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log"
rm -f "$disabled_flag" "$fail_bootstrap"

# Login switch: --disable-app-login disables without killing the running app;
# --enable-app-login enables and only bootstraps when not already loaded.
: > "$log"
: > "$loaded_flag"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
  sh "$root/packages/hopper/runner/launchd/install.sh" --disable-app-login
grep -q "^launchctl disable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log"
if grep -q "^launchctl bootout " "$log"; then
  echo "--disable-app-login booted out the running menu bar app" >&2
  cat "$log" >&2
  exit 1
fi

: > "$log"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
  sh "$root/packages/hopper/runner/launchd/install.sh" --enable-app-login
grep -q "^launchctl enable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log"
if grep -q "^launchctl bootstrap " "$log"; then
  echo "--enable-app-login bootstrapped an already-loaded menu bar agent" >&2
  cat "$log" >&2
  exit 1
fi

: > "$log"
rm -f "$loaded_flag"
HOME="$tmp/home" PATH="$tmp/bin:$PATH" \
  sh "$root/packages/hopper/runner/launchd/install.sh" --enable-app-login
grep -q "^launchctl enable gui/$(id -u)/com.mcwestling.factory-hopper.menubar$" "$log"
grep -q "^launchctl bootstrap gui/$(id -u) .*menubar.plist$" "$log"
