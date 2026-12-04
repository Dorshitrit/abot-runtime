import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { redactSecretText } from "../../../computer-access/security/secret-text.js";
import type { WorkspaceBaseline, WorkspaceOmissions } from "./contracts.js";

const dependencyTrees = new Set(["node_modules", ".pnpm-store", ".pnp", ".yarn", ".venv", "venv", "__pycache__", ".gradle", ".m2", ".bundle", "vendor"]);
const privateNames = new Set([
  ".abot-file-output-root", ".git", ".svn", ".hg", ".bzr", ".runtime", ".codex", ".agents", ".claude", ".cursor", ".kube",
  ".ssh", ".gnupg", ".aws", ".azure", ".config", ".docker", ".keychain", ".npm", ".cache",
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".netrc", "_netrc", ".gitconfig", ".git-credentials", ".gitmodules", ".gitattributes",
  ".envrc", ".profile", ".bashrc", ".zshrc", ".bash_history", ".zsh_history", ".vscode", ".idea",
  "credentials", "secrets", "private-keys", "keychains", "keychain", "secrets.json", "credentials.json", "shadow", "passwd",
  "runtime.config.json", "request-runner.config.json", "local.settings.json", "serviceaccount.json",
]);
const privateExt = /\.(?:pem|crt|p12|pfx|key|kdbx?|keystore|jks|ovpn|mobileprovision|keychain(?:-db)?|tfstate(?:\.backup)?|sqlite3?|ldb)$/iu;
const sensitiveBasename = /(?:^|[._-])(?:secrets?|credentials?|passwords?|passwd|tokens?|api[_-]?key|private[_-]?key|service[_-]?account|oauth|kubeconfig)(?:$|[._-])/iu;
const osRoots = ["/bin", "/sbin", "/etc", "/usr", "/dev", "/proc", "/sys", "/root", "/boot", "/run", "/System", "/Library", "/Applications", "/private/etc"];

export const excludedInventoryNames = [...dependencyTrees, ...privateNames];

export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

/** Return the verified selection when a personal folder needs it for subsequent writeback. */
export function checkProjectSourceRoot(root: string,
  {rootIdentity, selectedProject, trustedAgentWorkRoot}: Pick<WorkspaceBaseline, "rootIdentity" | "selectedProject" | "trustedAgentWorkRoot">) {
  if (selectedProject && (selectedProject.directory !== root || selectedProject.device !== rootIdentity.device ||
      selectedProject.inode !== rootIdentity.inode || selectedProject.birthtimeNs !== rootIdentity.birthtimeNs))
    throw new Error("sandbox_project_source_changed");
  if (root === parse(root).root || isWithin(root, homedir()) || root === resolve(tmpdir())) {
    throw new Error("sandbox_workspace_broad_root");
  }
  if (["/private", "/private/tmp", "/tmp", "/var", "/private/var", "/home", "/Users", "/opt", "/Volumes"].includes(root)) {
    throw new Error("sandbox_workspace_broad_root");
  }
  if (process.platform !== "win32" && osRoots.some(osRoot => isWithin(osRoot, root))) throw new Error("sandbox_workspace_system_root");
  if (process.platform === "win32") {
    const { root: drive } = parse(root);
    if (["Windows", "Program Files", "Program Files (x86)", "ProgramData", "System Volume Information", "$Recycle.Bin"]
        .some(component => isWithin(resolve(drive, component), root))) throw new Error("sandbox_workspace_system_root");
  }
  const homeRelative = relative(homedir(), root);
  if (/^(?:Library|AppData)(?:[\\/]|$)/iu.test(homeRelative)) throw new Error("sandbox_workspace_broad_root");
  const personalFolder = /^(?:Desktop|Documents|Downloads|Pictures|Movies|Music|Videos)$/iu.test(homeRelative);
  if (personalFolder && !selectedProject) throw new Error("sandbox_workspace_broad_root");
  const parts = root.slice(parse(root).root.length).split(sep).filter(Boolean);
  const runtimeIndex = parts.findIndex(part => part.toLowerCase() === ".runtime");
  const dedicatedAgentWork = root === trustedAgentWorkRoot && runtimeIndex >= 0 &&
    parts.slice(runtimeIndex + 1).some(part => part.toLowerCase() === "agent-work");
  if (parts.some((part, index) => omissionForName(part) === "protectedPath" &&
      !(dedicatedAgentWork && index === runtimeIndex))) throw new Error("sandbox_workspace_sensitive_root");
  return personalFolder ? selectedProject : undefined;
}

export function omissionForName(name: string): keyof WorkspaceOmissions | undefined {
  const lower = name.toLowerCase();
  if (dependencyTrees.has(lower)) return "dependencyTree";
  if (privateNames.has(lower) || lower.startsWith(".env") || lower.endsWith(".env") ||
      /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.vault|\.sops)(?:\.|$)/u.test(lower) ||
      privateExt.test(name) || sensitiveBasename.test(name)) return "protectedPath";
  if (!name || name === "." || name === ".." || /[\u0000-\u001f\u007f\ufffd<>:"|?*\\/]/u.test(name) ||
      /[. ]$/u.test(name) || /^(?:nul|con|prn|aux|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(name)) return "unsupportedName";
}

export function protectedWorkspaceText(text: string): boolean {
  return redactSecretText(text) !== text ||
    /\b(?:npm_[A-Za-z0-9]{24,}|AIza[A-Za-z0-9_-]{32,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})/u.test(text) ||
    /(?:^|[\r\n])\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|PRIVATE_KEY)\s*=\s*\S/iu.test(text);
}

export function requiredProjectManifest(path: string): boolean {
  return ["package.json", "package-lock.json", "pyproject.toml", "cargo.toml", "cargo.lock", "go.mod", "go.sum"].includes(basename(path).toLowerCase());
}
