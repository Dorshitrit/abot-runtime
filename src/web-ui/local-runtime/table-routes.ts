import type { IncomingMessage, ServerResponse } from "node:http";
import { AGENT_NOTES_DETAILS_LIMIT, AGENT_NOTES_LIMIT, createAgentDatabase, TableError } from "../../agent-database/index.js";
import { fields } from "../../agent-database/validation.js";
import { withFileLock } from "../../runtime/adapters/long-term-memory/file-lock.js";
import { acceptConfigMutationRequest } from "./config-mutation-request.js";
import { readBody, readJsonBody, sendJson } from "./http.js";
import { RequestBodyInputError } from "./request-body-error.js";

const queryPath = "/web-api/runtime/tables/query";
const changePath = "/web-api/runtime/tables/change";
const accessPath = "/web-api/runtime/tables/access";
const maxRequestBytes = 4 * 1024 * 1024;

function requestedTableEnvironment(request: IncomingMessage): string | undefined {
  const { searchParams } = new URL(request.url ?? "/", "http://localhost");
  if (searchParams.size !== 1) return;
  const id = searchParams.get("environment");
  if (!id || id.trim() !== id) return;
  return id;
}

async function dispatch(database: ReturnType<typeof createAgentDatabase>, path: string, body: Record<string, unknown>) {
  if (path === queryPath) {
    const page = await database.query(body);
    if (!("notes" in page)) return page;
    return { ...page, limits: { notes: AGENT_NOTES_LIMIT, details: AGENT_NOTES_DETAILS_LIMIT } };
  }
  if (path === changePath) return database.change(body);
  return Object.keys(body).length ? database.changeAccess(body) : database.access();
}

function sendTableError(response: ServerResponse, error: unknown): void {
  if (error instanceof TableError) {
    sendJson(response, error.status, { error: error.code, message: error.message, cell: error.cell });
    return;
  }
  if (error instanceof RequestBodyInputError) {
    sendJson(response, error.statusCode, { error: error.code, message: error.message });
    return;
  }
  if (error instanceof Error && error.message === "request_body_too_large") {
    sendJson(response, 413, { error: "tables_request_too_large", message: "Table requests must fit in 4 MiB." });
    return;
  }
  // Environment, filesystem and lock diagnostics can contain private paths.
  sendJson(response, 503, { error: "tables_unavailable", message: "Table storage is unavailable for this environment." });
}

/** The URL selects the environment. Storage paths and writer identity are never client inputs. */
export class WebTableRoutes {
  private readonly stores = new Map<string, {
    runtimeDirectory: string;
    database: ReturnType<typeof createAgentDatabase>;
  }>();

  constructor(
    private readonly directory: (environmentId: string) => string | undefined,
    private readonly supervisors: (environmentId: string) => { id: string; label: string }[],
  ) {}

  async handle(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== queryPath && pathname !== changePath && pathname !== accessPath) return false;
    response.setHeader("cache-control", "private, no-store");
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJson(response, 405, { error: "method_not_allowed", message: "Use POST for table requests." });
      return true;
    }
    if (!acceptConfigMutationRequest(request, response)) return true;
    const environmentId = requestedTableEnvironment(request);
    if (!environmentId) {
      sendJson(response, 400, { error: "tables_environment_required", message: "Select one environment." });
      return true;
    }
    try {
      const body = readJsonBody(await readBody(request, { maxBytes: maxRequestBytes }));
      const database = this.storeFor(environmentId);
      if (!database) {
        sendJson(response, 404, { error: "tables_environment_not_found", message: "Environment not found." });
        return true;
      }
      const optionsRequested = pathname === queryPath && body.kind === "personalization-options";
      const result = optionsRequested ? this.optionsFor(environmentId, body) : await dispatch(database, pathname, body);
      sendJson(response, 200, { ...result });
    } catch (error) {
      sendTableError(response, error);
    }
    return true;
  }

  private optionsFor(environmentId: string, input: unknown) {
    fields(input, ["kind"]);
    const serverTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { serverTimeZone, supervisors: this.supervisors(environmentId) };
  }

  private storeFor(environmentId: string) {
    const runtimeDirectory = this.directory(environmentId);
    if (!runtimeDirectory) return;
    const current = this.stores.get(environmentId);
    if (current?.runtimeDirectory === runtimeDirectory) return current.database;
    const database = createAgentDatabase({ runtimeDirectory, environmentId, withLock: withFileLock });
    this.stores.set(environmentId, { runtimeDirectory, database });
    return database;
  }
}
