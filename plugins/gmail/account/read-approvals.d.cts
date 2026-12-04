export function saveReadApproval(root: string, identity: string, record: unknown, signal: AbortSignal): Promise<string>;
export function useReadApproval(root: string, identity: string, ref: string, channel: "chat" | "home", consume: boolean, check: (value: unknown) => boolean, approvedChoice?: string): Promise<unknown>;
export function acceptHomeReadApproval(root: string, identity: string, ref: string, choiceId: string, check: (value: unknown) => boolean): Promise<void>;
export function findHomeApproval(root: string, identity: string, target: string): Promise<{ ref: string; record: unknown; approvedChoice?: string } | undefined>;
export function pruneReadApprovals(root: string): Promise<void>;
