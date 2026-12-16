import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT } from "../../../agent-database/notes.js";

export const TABLE_OPERATIONS = ["catalog", "read", "note_details", "create", "rows", "schema", "delete", "trash", "restore", "notes"] as const;
export const TABLE_READ_PAGE_SIZE = 10;
export const TABLE_OPERATIONS_HELP = {
  note_details: "Read Agent Notes details on demand. Start with {}, then pass nextOffset as offset until absent.",
  notes: `Update Agent Notes when the summary is in context. {notes?:string,details?:string}. Put essentials in notes (summary, ${AGENT_NOTES_LIMIT} characters). Read existing details fully with note_details before replacing them (up to ${AGENT_NOTES_DETAILS_LIMIT}). Omit unchanged fields. An empty string clears only that field.`,
  catalog: "Discover tables by name, description or cell. For a known name, go directly to read. {search?,offset?}",
  read: `Read before editing existing data. Pass the table name directly. Use search here to find rows. {table,search?,columns?:[name],filters?:[{column,operator,value?}],sort?:{column,direction},sum?,group?,offset?,limit?,columnOffset?}. Request 1–${TABLE_READ_PAGE_SIZE} rows (default ${TABLE_READ_PAGE_SIZE}). To continue, set offset to nextOffset. eq/contains/gte/lte/empty, asc/desc. Sum and group use column names. Follow nextStart with {table,row,columns:[name],start}, nextOptionOffset with {table,columns:[name],optionOffset}.`,
  trash: "List deleted items for restore. {offset?}",
  create: "Create directly. {name,description?,columns:[{name,type,options?}],rows?:[values]}. Types text, number (decimal string), date (YYYY-MM-DD), boolean, choice (options array). Values are objects keyed by column name.",
  rows: "A name or catalog entry alone cannot authorize edits. Unless created in this request, the table must first be read in this request via read_tables operation read with {table}, even for inserts. Append with insert using objects keyed by column name. {table,insert?:[values],update?:[{row,values}],delete?:[row]}. Use row refs from read. Read each changed cell fully. Omit unchanged columns, null clears a cell.",
  schema: "Change a read table. {table,name?,description?,columns?,drop?,order?}. Add {name,type,options?} or edit {column:oldName,name?,type?,options?} in columns. Drop by old names, order by all final names. Unmentioned columns remain.",
  delete: "Move a read table to Trash. {table}",
  restore: "Restore one item by reference from trash. {item}",
} as const;
