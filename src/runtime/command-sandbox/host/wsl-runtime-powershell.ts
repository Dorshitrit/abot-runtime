import { interopEnvironment, interopUnavailable } from "./wsl-runtime-interop.js";
import { runHost, type HostInvocation } from "./process.js";
import type { WindowsNodeArch } from "./wsl-windows-node.js";

const family = "ABot-AI.ABotAICompanion_9b4v4r6by2e32";
const packageName = "ABot-AI.ABotAICompanion";
const publisherId = "9b4v4r6by2e32";
function powershell(file: string, script: string): HostInvocation {
  return {file, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ErrorActionPreference='Stop'\n" + script, "utf16le").toString("base64")], env: interopEnvironment(), cwd: "/"};
}

// Check the OS package registration and canonical Store path inside Windows.
// The architecture is that of Windows itself, including on emulated hosts.
const discoverStore = [
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()",
  "$engine = $null",
  "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
  "$module = [IO.Path]::Combine($env:PSModulePath, 'Appx', 'Appx.psd1')",
  "if ([IO.File]::Exists($module)) {",
  " Import-Module -Name $module -ErrorAction Stop",
  " $packages = @(Appx\\Get-AppxPackage -Name '" + packageName + "' -PackageTypeFilter Main -ErrorAction Stop)",
  " foreach ($pkg in $packages) {",
  "  if ($pkg.PackageFamilyName -cne '" + family + "') { continue }",
  "  if ($pkg.Status -ne 'Ok' -or $pkg.SignatureKind -ne 'Store' -or $pkg.IsDevelopmentMode -or $pkg.Architecture.ToString().ToLowerInvariant() -ne $arch) { continue }",
  "  $fullName = '" + packageName + "_' + ([Version]$pkg.Version).ToString(4) + '_' + $arch + '__" + publisherId + "'",
  "  $root = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'WindowsApps', $fullName)",
  "  if ($pkg.PackageFullName -cne $fullName -or $pkg.InstallLocation -ne $root) { continue }",
  "  $engine = [IO.Path]::Combine($root, 'node.exe')",
  "  foreach ($item in @($root,$engine)) {",
  "   if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { throw 'attribute' }",
  "  }",
  " }",
  "}",
  "[Console]::WriteLine($engine)",
].join("\n");

export async function discoverWindowsNode(shell: string, lookupStore = true): Promise<{arch: WindowsNodeArch; engine?: string}> {
  const architecture = await runHost(powershell(shell,
    "[Console]::WriteLine([Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant())"))
    .catch(() => { throw new Error(interopUnavailable); });
  const arch = architecture.trim();
  if (arch !== "x64" && arch !== "arm64") throw new Error(interopUnavailable);
  if (!lookupStore) return {arch};
  // Store discovery is optional. Some Windows installations include the module but
  // disable its service. The pinned upstream binary is still available during setup.
  const store = await runHost(powershell(shell, discoverStore)).catch(() => "");
  const engine = store.trimEnd();
  if (engine && !new RegExp("^([a-z]:\\\\)[^<>:\"|?*\\r\\n]+\\\\WindowsApps\\\\ABot-AI\\.ABotAICompanion_\\d+\\.\\d+\\.\\d+\\.\\d+_" +
      arch + "__" + publisherId + "\\\\node\\.exe$", "i").test(engine)) return {arch};
  return engine ? {arch, engine} : {arch};
}

const windowsText = (text: string) => "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
  Buffer.from(text, "utf8").toString("base64") + "'))";

/** Relay the worker pipes as bytes. Windows PowerShell text pipelines alter binary protocol frames. */
export function windowsWorkerProcess(shell: string, engine: string, bundle: string, operation: string): HostInvocation {
  return powershell(shell, [
    "$start = [Diagnostics.ProcessStartInfo]::new()",
    "$start.UseShellExecute = $false",
    "$start.CreateNoWindow = $true",
    "$start.WorkingDirectory = [Environment]::SystemDirectory",
    "$start.EnvironmentVariables.Clear()",
    "$root = [Environment]::GetFolderPath('Windows')",
    "$local = [Environment]::GetFolderPath('LocalApplicationData')",
    "$start.EnvironmentVariables['SystemRoot'] = $root",
    "$start.EnvironmentVariables['WINDIR'] = $root",
    "$start.EnvironmentVariables['USERPROFILE'] = [Environment]::GetFolderPath('UserProfile')",
    "$start.EnvironmentVariables['LOCALAPPDATA'] = $local",
    "$start.EnvironmentVariables['TEMP'] = [IO.Path]::Combine($local, 'Temp')",
    "$start.EnvironmentVariables['PATH'] = [Environment]::SystemDirectory",
    "$start.FileName = " + windowsText(engine),
    "$start.Arguments = " + windowsText('"' + bundle + '" sandbox-owner ' + operation),
    "$start.RedirectStandardInput = $true", "$start.RedirectStandardOutput = $true", "$start.RedirectStandardError = $true",
    "$worker = [Diagnostics.Process]::Start($start)",
    "$incoming = [Console]::OpenStandardInput()",
    "$buffer = [byte[]]::new(32768)",
    "$reading = $incoming.ReadAsync($buffer,0,$buffer.Length)",
    "$outgoing = $worker.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())",
    "$errors = $worker.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())",
    "while (-not $worker.HasExited) {",
    " if ($null -eq $reading) { $worker.WaitForExit(); break }",
    " if (-not $reading.Wait(20)) { continue }",
    " $count = $reading.Result",
    " if ($count -eq 0) { $worker.StandardInput.Close(); $reading = $null; continue }",
    " $worker.StandardInput.BaseStream.Write($buffer,0,$count)",
    " $worker.StandardInput.BaseStream.Flush()",
    " $reading = $incoming.ReadAsync($buffer,0,$buffer.Length)",
    "}",
    "[Threading.Tasks.Task]::WaitAll(@($outgoing,$errors))",
    "try { $worker.WaitForExit(); exit $worker.ExitCode } finally { $worker.Dispose() }",
  ].join("\n"));
}
