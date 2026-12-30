import { WINDOWS_EXEC_JOB_SOURCE } from "./windows-job-source.js";

/** No execution-policy override: setup must succeed before any supplied command runs. */
function windowsExecBootstrap(readEnvelope: readonly string[]): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { Write-Error 'Windows policy blocks the EXEC helper. No command ran. Do not retry or bypass this restriction; ask the user to contact their administrator.' -ErrorAction Continue; exit 126 }",
    "$abotExecOriginalPSModulePath=$env:PSModulePath",
    "try {",
    "$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')",
    "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
    ...readEnvelope,
    "Add-Type -TypeDefinition $abotExecEnvelope.source",
    "[AbotExecJob]::Attach()",
    "} catch { [Console]::Error.WriteLine('The Windows EXEC helper is unavailable or blocked. No command ran. Do not retry or bypass the restriction; the user must resolve helper availability first.'); exit 126 }",
    "$env:PSModulePath=$abotExecOriginalPSModulePath",
    "$global:LASTEXITCODE=0",
    ". ([ScriptBlock]::Create($abotExecEnvelope.command))",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
  ].join(";\n");
}

export const WINDOWS_EXEC_BOOTSTRAP = windowsExecBootstrap([
  "$abotExecEnvelope=[Console]::In.ReadToEnd() | ConvertFrom-Json",
]);

export function windowsExecLaunch(command: string, stdin?: string) {
  const envelope = Buffer.from(JSON.stringify({ source: WINDOWS_EXEC_JOB_SOURCE, command }), "utf8");
  if (stdin === undefined) return { bootstrap: WINDOWS_EXEC_BOOTSTRAP, input: envelope };

  // The script receives only the envelope byte count. Read exactly that prefix
  // without a buffered text reader, so the command inherits the remaining stdin.
  const bootstrap = windowsExecBootstrap([
    "$abotExecReader=[IO.BinaryReader]::new([Console]::OpenStandardInput())",
    `$abotExecBytes=$abotExecReader.ReadBytes(${envelope.length})`,
    `if ($abotExecBytes.Length -ne ${envelope.length}) { throw 'Incomplete EXEC setup' }`,
    "$abotExecEnvelope=[Text.Encoding]::UTF8.GetString($abotExecBytes) | ConvertFrom-Json",
  ]);
  return { bootstrap, input: Buffer.concat([envelope, Buffer.from(stdin, "utf8")]) };
}
