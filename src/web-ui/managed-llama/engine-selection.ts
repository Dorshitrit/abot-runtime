import type { Release } from "./contracts.js";
import type { LlamaInstaller, InstalledLlama } from "./install.js";

type Installer = Pick<LlamaInstaller, "inspect" | "install">;

/** An absent target receipt permits inspection of the previous pin. A damaged
 * receipt is an error and must never silently select a different executable.
 * Only install publishes a new release. A failed download keeps the old choice.
 */
export class ManagedEngineSelection {
  private readonly target: Installer;
  private selected: Installer;
  private older?: Release;

  constructor(
    current: Release,
    private readonly previous: Release | undefined,
    private readonly create: (release: Release) => Installer,
  ) {
    this.target = this.create(current);
    this.selected = this.target;
  }

  get installedRelease(): Release | undefined { return this.older; }

  async refresh(): Promise<InstalledLlama | null> {
    const current = await this.target.inspect();
    this.selected = this.target;
    this.older = undefined;
    if (current || !this.previous) return current;
    const previous = this.create(this.previous);
    const installed = await previous.inspect();
    if (!installed) return null;
    this.selected = previous;
    this.older = this.previous;
    return installed;
  }

  // A reused legacy lifecycle must recheck the selected receipt before spawning.
  inspect(): Promise<InstalledLlama | null> {
    return this.selected.inspect();
  }

  async install(signal: AbortSignal): Promise<void> {
    await this.target.install(signal);
    this.selected = this.target;
    this.older = undefined;
  }
}
