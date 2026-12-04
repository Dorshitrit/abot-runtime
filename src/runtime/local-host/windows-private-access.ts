import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { WindowsAccessWorker } from "./windows-access-worker.js";
import { currentWindowsAccessWorker } from "./windows-command-access.js";

const execute = promisify(execFile);

// PowerShell 7 callers can pass incompatible modules to Windows PowerShell 5.1.
const privateAccessScript = `
$env:PSModulePath = "$PSHOME\\Modules"
$ErrorActionPreference = 'Stop'
function Test-PrivateAccess([string]$target, [bool]$create) {
  $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $item = Get-Item -LiteralPath $target -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return 2 }
  if ($create) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetOwner($current)
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $propagate = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($current, 'FullControl', $inherit, $propagate, $allow)
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $target -AclObject $acl
  }
  $observed = Get-Acl -LiteralPath $target
  $owner = $observed.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne $current.Value) { return 3 }
  $allowed = @($current.Value, 'S-1-5-18', 'S-1-5-32-544')
  $rules = $observed.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
  $currentCanRead = $false
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
    if ($rule.IdentityReference.Value -notin $allowed) { return 4 }
    if ($rule.IdentityReference.Value -eq $current.Value) { $currentCanRead = $true }
  }
  if (-not $currentCanRead) { return 5 }
  return 0
}
`;

const verifyOnce = privateAccessScript + `
exit (Test-PrivateAccess $env:ABOT_LOCAL_HOST_PRIVATE_PATH ($env:ABOT_LOCAL_HOST_CREATE_PRIVATE -eq '1'))
`;

// Only the Windows owner has this pipe. Each request contains an operation byte
// and a literal UTF-16LE path, so neither filenames nor guest output execute as code.
const commandAccessScript = privateAccessScript + `
$utf16 = [Text.UnicodeEncoding]::new($false, $false, $true)
while ($null -ne ($line = [Console]::ReadLine())) {
  if ($line.Length -lt 2 -or $line[0] -cnotin @('C', 'V')) { exit 1 }
  try {
    $target = $utf16.GetString([Convert]::FromBase64String($line.Substring(1)))
    $verdict = Test-PrivateAccess $target ($line[0] -ceq 'C')
  } catch { $verdict = 1 }
  [Console]::WriteLine([int]$verdict)
}
`;

const argumentsFor = (script: string) => [
  "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
];
const verifyOnceArgs = argumentsFor(verifyOnce);
const commandArgs = argumentsFor(commandAccessScript);

export async function verifyWindowsPrivateAccess(
  path: string,
  newlyCreatedDirectory = false,
): Promise<void> {
  // The Windows sandbox owner runs with a System32-only PATH.
  const root = process.env.SystemRoot ?? "C:\\Windows";
  if (!/^[a-z]:\\/iu.test(root)) throw new Error("windows_system_root_invalid");
  const file = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const worker = currentWindowsAccessWorker(() => new WindowsAccessWorker(file, commandArgs));
  if (worker) return worker.verify(path, newlyCreatedDirectory);
  await execute(file, verifyOnceArgs, {
    windowsHide: true, timeout: 10_000, maxBuffer: 16_384,
    env: {...process.env, ABOT_LOCAL_HOST_PRIVATE_PATH: path, ABOT_LOCAL_HOST_CREATE_PRIVATE: newlyCreatedDirectory ? "1" : "0"},
  });
}
