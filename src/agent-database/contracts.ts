/** Application-owned data. No dependency on a model, session, HTTP server or tool registry. */
export type Cell = string | boolean | null;
export type Fields = Record<string, unknown>;
export type Values = Record<string, Cell>;
export type ColumnType = "text" | "number" | "date" | "boolean" | "choice";

export interface Column {
  id: string;
  name: string;
  type: ColumnType;
  options?: string[];
  deletedAt?: string;
}

export interface TableEdit {
  updatedAt: string;
  updatedBy: "user" | "agent";
}

interface EditStamp extends TableEdit {
  createdAt: string;
  revision: number;
  deletedAt?: string;
}

export interface Row extends EditStamp {
  id: string;
  values: Values;
}

export interface Table extends EditStamp {
  id: string;
  name: string;
  description: string;
  schemaRevision: number;
  columns: Column[];
  rows: Row[];
}

export type TableView = Omit<Table, "rows" | "deletedAt"> & { rowCount: number };
export type RowView = Omit<Row, "deletedAt">;
export type TrashTarget = "table" | "row" | "column";

export interface TrashItem {
  kind: TrashTarget;
  id: string;
  tableId: string;
  tableName: string;
  label: string;
  deletedAt: string;
  expiresAt: string;
}

export interface ChangeResult {
  tableId: string;
  changed: number;
  revision: number;
}

export interface ChangeReceipt {
  id: string;
  digest: string;
  result: ChangeResult;
}

export interface AgentPreferences {
  firstName?: string;
  preferredLanguage?: string;
  timeZone?: string;
  responseStyle?: "concise" | "detailed" | "step_by_step" | "technical";
}

export interface AgentNotes extends Partial<TableEdit> {
  notes: string;
  details: string;
  preferences?: AgentPreferences;
  sharedWith?: string[];
  revision: number;
}

export interface DatabaseSnapshot {
  version: 1;
  tables: Table[];
  agentNotes?: Omit<AgentNotes, "details"> & { details?: string } & TableEdit;
  receipts: ChangeReceipt[];
}

export interface SnapshotStore {
  read(): Promise<DatabaseSnapshot>;
  transaction<T>(apply: (snapshot: DatabaseSnapshot) => { result: T; changed: boolean; cleanup?: boolean }): Promise<T>;
}

export class TableError extends Error {
  constructor(
    readonly code: string, message: string, readonly status = 400,
    readonly cell?: { index: number; column: string },
  ) {
    super(message);
    this.name = "TableError";
  }
}
