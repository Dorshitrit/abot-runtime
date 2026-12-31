import type { ChangeResult, Fields, TrashItem } from "../../../../agent-database/contracts.js";
import type { AgentNotes, TableAccess } from "../../../../agent-database/index.js";
import type { queryTables } from "../../../../agent-database/queries.js";

type TableQueryResult = ReturnType<typeof queryTables>;

export declare function createTableRequests(options: {
  requestApi: (path: string, options: RequestInit) => Promise<unknown>;
  getEnvironmentId: () => string;
  getConfig: () => { backend: string } | undefined;
}): TableRequests;

export interface TableRequests {
  supportsTables(): boolean;
  getTableAccess(environmentId?: string): Promise<TableAccess>;
  setTableAccess(enabled: boolean, expectedRevision: number, environmentId?: string): Promise<TableAccess>;
  queryTables(input: { kind: "catalog"; search?: string }, environmentId?: string): Promise<Extract<TableQueryResult, { tables: unknown }>>;
  queryTables(input: { kind: "rows"; tableId: string } & Fields, environmentId?: string): Promise<Extract<TableQueryResult, { rows: unknown }>>;
  queryTables(input: { kind: "trash" }, environmentId?: string): Promise<{ items: TrashItem[] }>;
  queryTables(input: { kind: "preferences" }, environmentId?: string): Promise<{
    preferences: Pick<NonNullable<AgentNotes["preferences"]>, "firstName" | "preferredLanguage" | "timeZone">;
  }>;
  queryTables(input: { kind: "personalization-options" }, environmentId?: string): Promise<{
    supervisors: { id: string; label: string }[];
    serverTimeZone: string;
  }>;
  queryTables(input: { kind: "notes" }, environmentId?: string): Promise<AgentNotes & { limits: { notes: number; details: number } }>;
  changeTables(input: Fields, environmentId?: string): Promise<ChangeResult>;
}
