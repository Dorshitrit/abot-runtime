/**
 * WSL distributions may share the kernel's cgroup hierarchy. A guest-local
 * passwd entry therefore does not prove that its numeric user slice is private.
 * These scripts inspect before provisioning and never stop or migrate an account.
 */
export const wslAccountConflictToken = "ABOT_WSL_ACCOUNT_CONFLICT";
const firstUid = 20_000, uidCount = 40_000, candidateLimit = 128;

const inspectAccount = String.raw`
abot_account_conflict() {
  printf '%s\n' ${wslAccountConflictToken} >&2
  exit 1
}
abot_read_account() {
  [ -d /sys/fs/cgroup ] && [ -r /sys/fs/cgroup/cgroup.controllers ] && [ ! -L /sys/fs/cgroup ] ||
    abot_account_conflict
  if [ -e /sys/fs/cgroup/user.slice ] || [ -L /sys/fs/cgroup/user.slice ]; then
    [ -d /sys/fs/cgroup/user.slice ] && [ -r /sys/fs/cgroup/user.slice ] && [ -x /sys/fs/cgroup/user.slice ] &&
      [ ! -L /sys/fs/cgroup/user.slice ] || abot_account_conflict
  fi
  abot_record=$(awk -F: '
    { owners[$3]++ }
    $1 == "abot" { count++; uid=$3; gid=$4 }
    END {
      if (count == 0) { print "missing"; exit }
      if (count != 1 || uid !~ /^[0-9]+$/ || gid !~ /^[0-9]+$/ ||
          uid < 1 || uid > 4294967294 || gid < 1 || gid > 4294967294 || owners[uid] != 1) exit 2
      printf "%.0f:%.0f\n", uid, gid
    }' /etc/passwd 2>/dev/null) || abot_account_conflict
  if [ "$abot_record" = missing ]; then
    abot_account_present=0
    return
  fi
  abot_account_present=1
  abot_account_uid=$(printf '%s\n' "$abot_record" | cut -d: -f1)
  abot_account_gid=$(printf '%s\n' "$abot_record" | cut -d: -f2)
  [ "$(id -u abot 2>/dev/null)" = "$abot_account_uid" ] || abot_account_conflict
  [ "$(id -g abot 2>/dev/null)" = "$abot_account_gid" ] || abot_account_conflict
  awk -F: -v gid="$abot_account_gid" '$3 == gid { count++ } END { exit count != 1 }' /etc/group 2>/dev/null ||
    abot_account_conflict
}
abot_check_cgroup_tree() {
  local directory="$1" member child owner
  abot_group_nodes=$((abot_group_nodes + 1))
  [ "$abot_group_nodes" -le 4096 ] || abot_account_conflict
  [ -d "$directory" ] && [ -r "$directory" ] && [ -x "$directory" ] && [ ! -L "$directory" ] || abot_account_conflict
  owner=$(stat -c %u "$directory" 2>/dev/null) || abot_account_conflict
  case "$owner" in 0|"$abot_account_uid") ;; *) abot_account_conflict ;; esac
  [ -f "$directory/cgroup.procs" ] && [ -r "$directory/cgroup.procs" ] && [ ! -L "$directory/cgroup.procs" ] ||
    abot_account_conflict
  while IFS= read -r member || [ -n "$member" ]; do
    # A shared cgroup reports 0 for a process outside this PID namespace.
    case "$member" in ''|*[!0-9]*|0) abot_account_conflict ;; esac
  done < "$directory/cgroup.procs"
  for child in "$directory"/*; do
    [ ! -L "$child" ] || abot_account_conflict
    if [ -d "$child" ]; then abot_check_cgroup_tree "$child"; fi
  done
}
abot_check_existing_cgroup() {
  abot_expected_group="/user.slice/user-$abot_account_uid.slice"
  abot_group="/sys/fs/cgroup$abot_expected_group"
  if [ ! -e "$abot_group" ] && [ ! -L "$abot_group" ]; then return; fi
  abot_group_nodes=0
  abot_check_cgroup_tree "$abot_group"
}
abot_local_id_occupied() {
  if awk -F: -v candidate="$1" '$3 == candidate { found=1 } END { exit !found }' "$2" 2>/dev/null; then
    return 0
  else
    abot_lookup_status=$?
  fi
  [ "$abot_lookup_status" -eq 1 ] || abot_account_conflict
  return 1
}
abot_candidate_free() {
  local candidate="$1"
  if abot_local_id_occupied "$candidate" /etc/passwd; then return 1; fi
  if abot_local_id_occupied "$candidate" /etc/group; then return 1; fi
  [ ! -e "/sys/fs/cgroup/user.slice/user-$candidate.slice" ] &&
    [ ! -L "/sys/fs/cgroup/user.slice/user-$candidate.slice" ]
}
`;

/** Read-only and safe for nobody; a new guest without an abot account is valid. */
export const wslAccountReadOnlyCheck = inspectAccount + String.raw`
abot_read_account
if [ "$abot_account_present" = 1 ]; then abot_check_existing_cgroup; fi
`;

/** Select only; this runs before apt, linger, or any systemd unit mutation. */
export function wslAccountPreflight(identity: string): string {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("guest_identity_invalid");
  const offset = Number.parseInt(identity.slice(0, 8), 16) % uidCount;
  return inspectAccount + String.raw`
abot_read_account
abot_create_account=0
if [ "$abot_account_present" = 1 ]; then
  abot_check_existing_cgroup
else
  if awk -F: '$1 == "abot" { found=1 } END { exit !found }' /etc/group 2>/dev/null; then
    abot_account_conflict
  else
    abot_lookup_status=$?
  fi
  [ "$abot_lookup_status" -eq 1 ] || abot_account_conflict
  abot_attempt=0
  while [ "$abot_attempt" -lt ${candidateLimit} ]; do
    abot_candidate=$((${firstUid} + (${offset} + abot_attempt) % ${uidCount}))
    if abot_candidate_free "$abot_candidate"; then
      abot_account_uid="$abot_candidate"
      abot_account_gid="$abot_candidate"
      abot_create_account=1
      break
    fi
    abot_attempt=$((abot_attempt + 1))
  done
  [ "$abot_create_account" = 1 ] || abot_account_conflict
fi
`;
}

/** Create once. A partial failure is preserved; no ID migration or cleanup occurs. */
export const wslAccountCreation = String.raw`
abot_selected_uid="$abot_account_uid"
if [ "$abot_create_account" = 1 ]; then
  abot_candidate_free "$abot_selected_uid" || abot_account_conflict
  useradd --create-home --shell /bin/bash --user-group --uid "$abot_selected_uid" abot >/dev/null 2>&1 ||
    abot_account_conflict
fi
abot_read_account
[ "$abot_account_present" = 1 ] && [ "$abot_account_uid" = "$abot_selected_uid" ] || abot_account_conflict
[ "$abot_create_account" = 0 ] || [ "$abot_account_gid" = "$abot_selected_uid" ] || abot_account_conflict
abot_check_existing_cgroup
`;

/** Recheck immediately before any systemd writes after package/account preparation. */
export const wslAccountBeforeSystemd = String.raw`
abot_read_account
[ "$abot_account_present" = 1 ] && [ "$abot_account_uid" = "$abot_selected_uid" ] || abot_account_conflict
abot_check_existing_cgroup
`;
