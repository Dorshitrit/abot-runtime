import { lstat, readdir, readlink } from "node:fs/promises";
import { posix } from "node:path";
import {
  alternativePaths, alternativesDirectory, exceedsAlternativeSelectionLimit, isMountedGuestPath, type AlternativeSelection,
} from "./plan.js";
import { mountedExecutable, systemDirectoryTree } from "./tools.js";

type AlternativePaths = NonNullable<ReturnType<typeof alternativePaths>>;

// Most names in the directory are manual pages and libraries that never become a command.
const alternativeInventoryLimit = 2048;

function exceedsAlternativeInventoryLimit(count: number): boolean {
  return count > alternativeInventoryLimit;
}

async function isTrustedAlternativesDirectory(): Promise<boolean> {
  return systemDirectoryTree(alternativesDirectory).then(() => true, () => false);
}

async function rootOwnedLinkTarget(path: string): Promise<string | undefined> {
  const link = await lstat(path).catch(() => undefined);
  if (!link?.isSymbolicLink()) return undefined;
  if (link.uid !== 0) return undefined;
  return readlink(path).catch(() => undefined);
}

function pointsAtOwnSelection(paths: AlternativePaths, commandTarget: string): boolean {
  return posix.resolve(posix.dirname(paths.command), commandTarget) === paths.selection;
}

/** The program selected for a command that is linked through the alternatives directory. */
async function selectedProgram(name: string): Promise<string | undefined> {
  const paths = alternativePaths(name);
  if (!paths) return undefined;
  const commandTarget = await rootOwnedLinkTarget(paths.command);
  if (!commandTarget) return undefined;
  if (!pointsAtOwnSelection(paths, commandTarget)) return undefined;
  return rootOwnedLinkTarget(paths.selection);
}

async function runsInGuest(program: string, roots: string[], coreutilsAliases: readonly string[]): Promise<boolean> {
  return mountedExecutable(program, roots, coreutilsAliases).then(() => true, () => false);
}

async function usableSelection(name: string, roots: string[], coreutilsAliases: readonly string[]): Promise<AlternativeSelection | undefined> {
  const program = await selectedProgram(name);
  if (!program) return undefined;
  // The view links to this exact path, so the path itself must lie in a mounted root.
  if (!isMountedGuestPath(program, roots)) return undefined;
  if (!await runsInGuest(program, roots, coreutilsAliases)) return undefined;
  return { name, program };
}

/** Debian's alternatives system routes ordinary commands such as awk through /etc/alternatives.
 * The host's /etc is not mounted, so the isolated view gets its own /etc/alternatives with one
 * link for each selection whose program the guest can already run.
 * A selection that does not qualify, or a directory that is not a trusted system directory,
 * leaves the command unavailable as it was. Discovery never blocks a sandbox start. */
export async function discoverAlternativeSelections(roots: string[], coreutilsAliases: readonly string[]): Promise<AlternativeSelection[]> {
  if (!await isTrustedAlternativesDirectory()) return [];
  const names = await readdir(alternativesDirectory).catch(() => []);
  if (exceedsAlternativeInventoryLimit(names.length)) return [];
  const candidates = await Promise.all([...names].sort().map(name => usableSelection(name, roots, coreutilsAliases)));
  const selections = candidates.filter((selection): selection is AlternativeSelection => selection !== undefined);
  if (exceedsAlternativeSelectionLimit(selections.length)) return [];
  return selections;
}
