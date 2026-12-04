"use strict";

const { execFile } = require("node:child_process");
const { win32 } = require("node:path");
const { promisify } = require("node:util");
const execute = promisify(execFile);

// Initialize only freshly created objects. Existing grants are always verified as-is.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$PSModuleAutoLoadingPreference = 'None'
$path = $env:ABOT_GMAIL_PRIVATE_PATH
$root = [IO.Path]::GetPathRoot($path)
if ($root -notmatch '^[A-Za-z]:\\$' -or ([IO.DriveInfo]::new($root)).DriveFormat -ne 'NTFS') { exit 1 }
for ($cursor = $path; $cursor; $cursor = [IO.Path]::GetDirectoryName($cursor)) {
  if (([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
}
$token = [Security.Principal.WindowsIdentity]::GetCurrent()
$identity = $token.User
$isDir = ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -ne 0
$item = if ($isDir) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
if ($env:ABOT_GMAIL_INIT_ACL -eq 'directory') {
  if (-not $isDir) { exit 1 }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', $inherit, 'None', 'Allow')
  $acl.AddAccessRule($rule)
  $item.SetAccessControl($acl)
}
$acl = $item.GetAccessControl()
if ($env:ABOT_GMAIL_INIT_ACL -eq 'credential') {
  if ($isDir -or $item.Length -ne 0) { exit 1 }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne $identity.Value) {
    if ($owner -ne $token.Owner.Value) { exit 1 }
    $acl.SetOwner($identity)
    $item.SetAccessControl($acl)
    $acl = $item.GetAccessControl()
  }
}
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $identity.Value) { exit 1 }
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if ($rule.IdentityReference.Value -ne $identity.Value -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { exit 1 }
if ($isDir -and (-not $acl.AreAccessRulesProtected -or $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None')) { exit 1 }
`;

async function verifyWindowsPrivateAccess(path, initialize = "") {
  if (process.platform !== "win32") return;
  const SystemRoot = process.env.SystemRoot || "C:\\Windows";
  if (!/^[A-Z]:\\/i.test(SystemRoot)) throw new Error("gmail_private_storage_unavailable");
  const system32 = win32.join(SystemRoot, "System32");
  try {
    await execute(win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: { SystemRoot, PATH: system32, ABOT_GMAIL_PRIVATE_PATH: path, ABOT_GMAIL_INIT_ACL: initialize },
        windowsHide: true, timeout: 10000, maxBuffer: 16384 });
  } catch {
    throw new Error("gmail_private_storage_unavailable");
  }
}

module.exports = { verifyWindowsPrivateAccess };
