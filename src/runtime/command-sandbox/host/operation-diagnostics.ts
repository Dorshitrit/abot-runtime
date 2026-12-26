const stageLabels = {
  lima_download: "downloading the pinned Lima release",
  lima_extract: "extracting the verified Lima release",
  lima_inspect: "checking the private Lima VM",
  lima_idle: "checking whether the private Lima VM has active sandbox commands",
  lima_stop: "stopping the private Lima VM for its helper update",
  lima_create: "creating the private Lima VM",
  lima_start: "starting and provisioning the private Lima VM",
  wsl_version: "checking WSL 2",
  wsl_registration: "checking WSL registration",
  wsl_account_prelogin: "checking ownership of the WSL user resource group",
  wsl_running: "checking whether the WSL distribution is running",
  wsl_image_repack: "preparing the WSL image",
  wsl_image_configuration: "configuring the WSL image",
  wsl_storage_access: "preparing access to the WSL virtual disk directory",
  wsl_import: "importing the WSL distribution",
  wsl_identity: "verifying the imported WSL identity",
  guest_bootstrap: "installing the sandbox guest",
  guest_attestation: "verifying the sandbox guest",
  guest_readiness: "checking sandbox resource limits and isolation",
  guest_update: "updating the installed sandbox helper",
} as const;

export type HostOperationStage = keyof typeof stageLabels;
const hostFailureReasons = ["host_operation_failed", "host_operation_timed_out", "host_output_exceeded"] as const;
export type HostOperationFailureReason = typeof hostFailureReasons[number];

const attestationChecks = new Map<string, string>([
  ["ABOT_ATTEST_ACCOUNT", "the sandbox user account"],
  ["ABOT_ATTEST_IDENTITY", "the sandbox installation identity"],
  ["ABOT_ATTEST_PERMISSIONS", "ownership and permissions of the installed sandbox files"],
  ["ABOT_ATTEST_BINFMT", "the guest policy protecting Windows interoperability"],
  ["ABOT_ATTEST_MOUNTS", "the sandbox filesystem mount policy"],
  ["ABOT_ATTEST_NODE", "Node.js 22.12 or newer in the sandbox"],
  ["ABOT_ATTEST_SCRATCH", "the sandbox scratch filesystem"],
  ["ABOT_ATTEST_HELPER", "the integrity of the installed sandbox helper"],
]);

// Only recognized error identifiers may leave this boundary. Never retain an
// arbitrary message, command line, filesystem path or nested Error cause.
const knownOsErrors = new Set([
  "ERROR_UNHANDLED_EXCEPTION", "ERROR_ACCESS_DENIED", "ERROR_FILE_NOT_FOUND", "ERROR_PATH_NOT_FOUND",
  "ERROR_DISK_FULL", "ERROR_NOT_SUPPORTED", "ERROR_INVALID_PARAMETER",
  "WSL_E_DISTRO_NOT_FOUND", "WSL_E_DISTRO_ALREADY_EXISTS", "WSL_E_INSTALL_PROCESS_FAILED",
  "WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED", "HCS_E_HYPERV_NOT_INSTALLED", "HCS_E_SERVICE_NOT_AVAILABLE",
  "HCS_E_CONNECTION_TIMEOUT", "HCS_E_OPERATION_TIMEOUT", "E_ACCESSDENIED", "E_INVALIDARG", "E_FAIL",
  "ENOENT", "EACCES", "EPERM", "ABOT_WSL_ACCOUNT_CONFLICT", "ABOT_SANDBOX_READINESS_CHECK_FAILED",
  "0x80070002", "0x80070003", "0x80070005", "0x8007000d", "0x80070020", "0x80070032",
  "0x80070057", "0x80070070", "0x8007019e", "0x800701bc", "0x80070422", "0x80070569",
  "0x80004005", "0x80370102",
  "ENOSPC", "EDQUOT", "EROFS", "ENOEXEC", "LIMA_TEMPLATE_REJECTED", "LIMA_DOWNLOAD_DNS",
  "LIMA_VIRTUALIZATION_ERROR", "ABOT_SANDBOX_COMMAND_ACTIVE",
]);

function knownOsError(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = /^0x/i.test(value) ? value.toLowerCase() : value;
  return knownOsErrors.has(normalized) ? normalized : undefined;
}

export function knownHostFailureCode(value: string): string | undefined {
  return hostFailureReasons.find(reason => reason === value) ?? knownOsError(value);
}

function hostOperationOsCode(stage: HostOperationStage, value: unknown): string | undefined {
  if (stage === "guest_attestation" && typeof value === "string" && attestationChecks.has(value)) return value;
  return knownOsError(value);
}

function reportedErrorCodeFromLine(line: string): string | undefined {
  // WSL's component chain is stable even when the explanatory text is localized.
  const wsl = /(?:^|\s)Wsl\/(?:[A-Za-z][A-Za-z0-9_]*\/){0,8}([A-Za-z0-9_]+)(?=\s|$)/.exec(line);
  if (wsl) return knownOsError(wsl[1]);
  const direct = /^(?:Error code:\s*)?([A-Za-z0-9_]+)$/.exec(line.trim());
  return direct ? knownOsError(direct[1]) : undefined;
}

function decodedOutputLines(bytes: Buffer): string[] {
  // wsl.exe may ignore WSL_UTF8 and write UTF-16LE, including split chunks.
  return (["utf8", "utf16le"] as const).flatMap(encoding =>
    bytes.toString(encoding).replace(/^\uFEFF/, "").split(/\r?\n/));
}

function limaError(line: string): string | undefined {
  if (/field `param` key [^\r\n]{1,100} is not used in any provision, probe, copyToHost, or portForward/.test(line))
    return "LIMA_TEMPLATE_REJECTED";
  if (/\bno space left on device\b/i.test(line)) return "ENOSPC";
  if (/\bdisk quota exceeded\b/i.test(line)) return "EDQUOT";
  if (/\bread-only file system\b/i.test(line)) return "EROFS";
  if (/\bpermission denied\b/i.test(line)) return "EACCES";
  if (/\bno such host\b/i.test(line)) return "LIMA_DOWNLOAD_DNS";
  if (/\bVZErrorDomain\b/.test(line)) return "LIMA_VIRTUALIZATION_ERROR";
  return undefined;
}

export function reportedHostOsError(outputs: readonly Buffer[], stage?: HostOperationStage): string | undefined {
  for (const line of outputs.flatMap(decodedOutputLines)) {
    if (stage === "guest_attestation" && attestationChecks.has(line)) return line;
    if (stage?.startsWith("lima_")) {
      const code = limaError(line);
      if (code) return code;
    }
    const code = reportedErrorCodeFromLine(line);
    if (code) return code;
  }
  return undefined;
}

function isHostExitCode(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -2147483648 && value <= 4294967295;
}

export class HostOperationError extends Error {
  readonly exitCode: number | null;
  readonly osCode: string | undefined;
  constructor(readonly stage: HostOperationStage, reason: HostOperationFailureReason, exitCode: number | null, osCode?: unknown) {
    super(reason);
    this.name = "HostOperationError";
    this.exitCode = isHostExitCode(exitCode) ? exitCode : null;
    this.osCode = hostOperationOsCode(stage, osCode);
  }
}

export function hostOperationTraceDetails(error: unknown) {
  if (!(error instanceof HostOperationError)) return {};
  const {stage, exitCode, osCode} = error;
  if (typeof stage !== "string" || !Object.hasOwn(stageLabels, stage)) return {};
  const knownCode = hostOperationOsCode(stage, osCode);
  return {
    hostStage: stage,
    ...(isHostExitCode(exitCode) ? {exitCode} : {}),
    ...(knownCode ? {osCode: knownCode} : {}),
  };
}

function isGuestReadinessCheckFailure(error: HostOperationError): boolean {
  return error.stage === "guest_readiness" && error.osCode === "ABOT_SANDBOX_READINESS_CHECK_FAILED";
}

function limaAdvice(error: HostOperationError): string {
  if (!error.stage.startsWith("lima_")) return "";
  switch (error.osCode) {
    case "LIMA_TEMPLATE_REJECTED": return " Lima rejected the template supplied by ABot. Check for an ABot update before retrying.";
    case "ENOSPC": case "EDQUOT": return " Free disk space for the VM, then retry preparation.";
    case "EACCES": case "EPERM": case "EROFS": return " Check that your account can write to its private sandbox directory.";
    case "LIMA_VIRTUALIZATION_ERROR": return " macOS Virtualization reported an error. Check that this Mac supports running a virtual machine.";
    case "LIMA_DOWNLOAD_DNS": return " Check DNS and network access, then retry preparation.";
    default: return error.stage === "lima_download" ? " Check network access, then retry preparation." : "";
  }
}

export function describeHostOperationError(error: unknown): string | undefined {
  if (!(error instanceof HostOperationError) || !Object.hasOwn(stageLabels, error.stage)) return undefined;
  const check = attestationChecks.get(error.osCode ?? "");
  if (check && error.message === "host_operation_failed")
    return "Sandbox preparation could not verify " + check + ".";
  if (isGuestReadinessCheckFailure(error))
    return "Sandbox preparation stopped because its isolated command readiness check did not complete successfully.";
  if (error.osCode === "ABOT_WSL_ACCOUNT_CONFLICT" &&
      (error.stage === "guest_bootstrap" || error.stage === "wsl_account_prelogin"))
    return "Sandbox preparation stopped because ABot could not verify exclusive use of its WSL user resource group.";
  const detail: string[] = [];
  if (error.message === "host_operation_timed_out") detail.push("timed out");
  if (error.message === "host_output_exceeded") detail.push("output limit exceeded");
  if (error.exitCode !== null) detail.push("exit " + error.exitCode);
  if (error.osCode) detail.push(error.osCode);
  const suffix = detail.length ? " (" + detail.join("; ") + ")" : "";
  return "Sandbox preparation stopped while " + stageLabels[error.stage] + suffix + "." + limaAdvice(error);
}
