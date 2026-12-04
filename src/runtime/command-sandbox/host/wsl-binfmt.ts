import { createHash } from "node:crypto";

// WSL distributions share binfmt registrations. The private guest must neither
// register a handler at boot nor unregister other distributions' handlers at shutdown.
const units = ["systemd-binfmt.service", "binfmt-support.service"];
const filename = "90-abot-binfmt.conf";
export const wslBinfmtPaths: readonly string[] = units.map(unit => `etc/systemd/system/${unit}.d/${filename}`);
export const wslBinfmtPolicy = "[Unit]\nConditionPathExists=!/etc/abot-sandbox-installation\n[Service]\nExecStop=\n";

const digest = createHash("sha256").update(wslBinfmtPolicy).digest("hex");
const policyChecks = String.raw`
base=/etc/systemd/system
trusted_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] && [ "$(stat -c %u -- "$1")" = 0 ] &&
    mode=$(stat -c %a -- "$1") && [ $((0$mode & 022)) -eq 0 ]
}
trusted_policy() {
  [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c %u:%a:%h -- "$1")" = 0:644:1 ] &&
    printf '%s  %s\n' ${digest} "$1" | sha256sum -c --status -
}
for dir in / /etc /etc/systemd "$base"; do trusted_dir "$dir" || exit 1; done
`;

function forEachUnit(body: string): string {
  return `for unit in ${units.join(" ")}; do\n  dir="$base/$unit.d"\n  file="$dir/${filename}"\n${body}\ndone\n`;
}

// No systemd client or mutation is needed to attest the installed files.
export const verifyWslBinfmtPolicy = "(" + policyChecks + forEachUnit(`
  trusted_dir "$dir" && trusted_policy "$file" || exit 1`) + ")\n";

// Files surviving an interrupted setup may still be absent from the running manager.
export const verifyActiveWslBinfmtPolicy = "(base=/etc/systemd/system\n" + forEachUnit(`
  state=$(/usr/bin/systemctl show --value --property=LoadState "$unit") || exit 1
  case "$state" in
    masked|not-found) continue ;;
    loaded) ;;
    *) exit 1 ;;
  esac
  reload=$(/usr/bin/systemctl show --value --property=NeedDaemonReload "$unit") || exit 1
  [ "$reload" = no ] || exit 1
  drops=$(/usr/bin/systemctl show --value --property=DropInPaths "$unit") || exit 1
  case " $drops " in *" $file "*) ;; *) exit 1 ;; esac
  stop=$(/usr/bin/systemctl show --value --property=ExecStop "$unit") || exit 1
  [ -z "$stop" ] || exit 1`) + ")\n";

export const installWslBinfmtPolicy = "(" + policyChecks + forEachUnit(`
  if [ -e "$dir" ] || [ -L "$dir" ]; then trusted_dir "$dir" || exit 1; fi
  if [ -e "$file" ] || [ -L "$file" ]; then trusted_policy "$file" || exit 1; fi`) + forEachUnit(`
  if [ ! -d "$dir" ]; then mkdir -m 0755 -- "$dir" || exit 1; fi
  if [ ! -e "$file" ]; then
    (
      tmp=$(mktemp -- "$dir/.abot-binfmt.XXXXXXXX") || exit 1
      trap 'rm -f -- "$tmp"' EXIT
      printf '%s' '${wslBinfmtPolicy}' > "$tmp" && chmod 0644 -- "$tmp" && ln -T -- "$tmp" "$file"
    ) || exit 1
  fi
  trusted_policy "$file" || exit 1`) + `
/usr/bin/systemctl daemon-reload || exit 1
` + verifyActiveWslBinfmtPolicy + ")\n";
