import {
  failureFromError,
  failureResult,
  readBoundedInteger,
  type ToolImplementation,
  type ToolExecutionContext,
  type ToolModuleDeclaration,
  type RuntimePluginEntrypoint,
  type RuntimePluginLoadContext,
} from "../../../src/plugin-sdk/index.js";

import { isWebPluginError } from "./errors.js";
import { createWebFetchService } from "./fetch-service.js";
import { buildBatchPresentation } from "./fetch-presentation.js";
import { WEB_LIMITS } from "./limits.js";
import {
  createWebSearchCallAdapter,
  parseFetchParams,
  parseSearchControls,
  webFetchCallAdapter,
} from "./parameters.js";
import {
  createPublicHttpClient,
  type PublicHttpClient,
} from "./public-http.js";
import { selectWebSearchService } from "./search-service-selector.js";
import { describeLightLookup } from "./light/lookup-guidance.js";
import { supportsLinkedSearch } from "./light/linked-controls.js";
import { projectLightSearchEventMeta } from "./light/search-metadata.js";
import { lightSearchFailureResult } from "./light/search-unavailable.js";
import { successWithSourceReceipts } from "./source-receipt-budget.js";

import { readingAdapter } from "./reading/controls.js";
import { createReadingStore, type ReadingStore } from "./reading/store.js";
import { readWeb } from "./reading/reader.js";

export type WebPluginDependencies = Readonly<{
  httpClient?: PublicHttpClient;
}>;

// Studio grants and model profiles may narrow the catalog after prepareRequest.
// An existing restriction on direct page access must apply to the new reader too.
function readerAvailable(context?: ToolExecutionContext) {
  const tools = context?.sharedState?.availableTools;
  if (!tools) return true;
  return ["web_open", "web_fetch"].every((name) =>
    tools.some(
      (entry) => entry.toolName === name && entry.pluginName === "web",
    ),
  );
}

function linkedSearchAvailable(
  enabled: boolean,
  reader: ReadingStore | undefined,
  context?: ToolExecutionContext,
): boolean {
  if (!enabled || !reader) return false;
  const tools = context?.sharedState?.availableTools;
  if (!tools) return true;
  return tools.some(
    (entry) =>
      entry.pluginName === "web" &&
      entry.toolName === "web_search" &&
      entry.operationId === "search_linked",
  );
}

function permittedLookup(
  policy: string | undefined,
  discovery: boolean,
  context?: ToolExecutionContext,
) {
  if (!discovery || !context?.sharedState?.availableTools) return;
  const mode = context.executionAuthority?.toolPermissionMode;
  if (mode !== "full_plus" && mode !== "full_access") return;
  if (policy === "supervisor-worker-v1") return { fastLookup: true };
  if (policy === "execution-agent-v1") return { siteLookup: true };
}

function offersLinkedSearch(module: ToolModuleDeclaration): boolean {
  if (module.definition.name !== "web_search") return false;
  return module.normalInvocation.operations.some(
    (operation) => operation.operationId === "search_linked",
  );
}

function withoutLinkedSearch(
  module: ToolModuleDeclaration,
): ToolModuleDeclaration[] {
  if (module.definition.name !== "web_search") return [module];
  const { normalInvocation } = module;
  const operations = normalInvocation.operations.filter(
    (operation) => operation.operationId !== "search_linked",
  );
  if (!operations.length) return [];
  return [{ ...module, normalInvocation: { ...normalInvocation, operations } }];
}

function failure(error: unknown, operation: string, signal?: AbortSignal) {
  const lightFailure = lightSearchFailureResult(error);
  if (lightFailure) return lightFailure;
  if (isWebPluginError(error)) {
    const abortedByCaller =
      signal?.aborted === true && error.code === "web_request_aborted";
    return failureResult({
      ...(abortedByCaller ? { interruption: "aborted" as const } : {}),
      errorCode: error.code,
      message: error.message,
      content: `${operation} failed: ${error.message}`,
    });
  }
  return failureFromError(error, {
    fallbackCode: `${operation}_failed`,
    fallbackMessage: `${operation} failed.`,
    operation,
  });
}

export function createWebPlugin(
  context: RuntimePluginLoadContext,
  dependencies: WebPluginDependencies = {},
): RuntimePluginEntrypoint {
  const httpClient = dependencies.httpClient ?? createPublicHttpClient();
  const fetchService = createWebFetchService(httpClient);
  const braveApiKey = context.secrets?.get("braveSearchApiKey")?.trim() ?? "";
  const retryBaseMs = readBoundedInteger(context.config?.retryBaseMs, {
    name: "retryBaseMs",
    minimum: 0,
    maximum: 10_000,
    defaultValue: WEB_LIMITS.retryBaseMs,
  });
  const searchService = selectWebSearchService({
    apiKey: braveApiKey,
    retryBaseMs,
    httpClient,
    fetchService,
    lightConfig: context.config?.light,
  });

  function capabilities(
    store?: ReadingStore,
    linkedAllowed = false,
    executionPolicy?: string,
  ) {
    function reading(tool: string): ToolImplementation {
      return async (params, executionContext) => {
        try {
          if (!readerAvailable(executionContext))
            return failureResult({
              errorCode: "web_reader_unavailable",
              message: "This request does not have access to the web reader.",
            });
          return await readWeb(tool, store, params, executionContext);
        } catch (error) {
          return failure(error, tool, executionContext?.abortSignal);
        }
      };
    }
    const handlers: RuntimePluginEntrypoint["handlers"] = {
      web_open: reading("web_open"),
      web_find: reading("web_find"),
      web_read: reading("web_read"),
      async web_fetch(params, executionContext) {
        try {
          const urls = parseFetchParams(params);
          if (store && readerAvailable(executionContext)) {
            // An exact URL opened through the original capability is also
            // available to subsequent navigation, without a second download.
            return await readWeb(
              "web_open",
              store,
              { targets: urls },
              executionContext,
            );
          }
          const outcomes = await fetchService.fetchBatch(
            urls,
            executionContext?.abortSignal,
          );
          const first = outcomes.find((result) => "error" in result);
          if (first) {
            return failureResult(
              {
                errorCode: first.errorCode,
                message: first.error,
                content: "web_fetch failed: " + first.error,
              },
              executionContext?.resultBudget,
            );
          }
          const pages = outcomes.flatMap((result) =>
            "page" in result ? [result.page] : [],
          );
          const presentation = buildBatchPresentation(outcomes);
          return successWithSourceReceipts(
            {
              content: presentation.content,
              data: {
                hasData: pages.some((page) => !!page.text),
                itemCount: pages.length,
                eventMeta: {
                  urls: pages.map((page) => page.finalUrl),
                  partialUrls: pages
                    .filter((page) => page.partialContent)
                    .map((page) => page.finalUrl),
                },
              },
            },
            { version: 1, operation: "fetch", sources: presentation.sources },
            executionContext?.resultBudget,
          );
        } catch (error) {
          return failure(error, "web_fetch", executionContext?.abortSignal);
        }
      },
      async web_search(params, executionContext) {
        try {
          const reader =
            store && readerAvailable(executionContext) ? store : undefined;
          const discovery = linkedSearchAvailable(
            linkedAllowed,
            reader,
            executionContext,
          );
          const { queries, options } = parseSearchControls(params, discovery);
          const lookup = permittedLookup(
            executionPolicy,
            discovery && !options.startUrls,
            executionContext,
          );
          const search = await searchService.search(
            queries,
            executionContext?.abortSignal,
            {
              ...options,
              ...lookup,
              ...(reader
                ? { discoveryOnly: true, reference: reader.reference }
                : {}),
            },
          );
          const itemCount =
            search.hits.length +
            (search.lightSearch?.unopenedLinks?.length ?? 0);
          return successWithSourceReceipts(
            {
              content: search.content,
              data: {
                hasData: itemCount > 0,
                itemCount,
                eventMeta: {
                  query: queries[0],
                  queries,
                  urls: search.hits.map(({ url }) => url),
                  fetchedUrls: search.sourceFetches.flatMap(({ page }) =>
                    page ? [page.finalUrl] : [],
                  ),
                  partialFetchedUrls: search.sourceFetches.flatMap(
                    ({ page }) => (page?.partialContent ? [page.finalUrl] : []),
                  ),
                  sourceFetchErrors: search.sourceFetches.flatMap(
                    ({ hit, errorCode, error }) =>
                      error
                        ? [
                            {
                              url: hit.url,
                              errorCode,
                              error,
                            },
                          ]
                        : [],
                  ),
                  coverage: search.coverage,
                  ...(search.filterNotices
                    ? { filterNotices: search.filterNotices }
                    : {}),
                  ...projectLightSearchEventMeta(search.lightSearch),
                },
              },
            },
            search.webSources,
            executionContext?.resultBudget,
          );
        } catch (error) {
          return failure(error, "web_search", executionContext?.abortSignal);
        }
      },
    };
    const adapters: NonNullable<RuntimePluginEntrypoint["adapters"]> = {
      web_open: readingAdapter("web_open", store),
      web_find: readingAdapter("web_find", store),
      web_read: readingAdapter("web_read", store),
      web_fetch: webFetchCallAdapter,
      web_search: createWebSearchCallAdapter(linkedAllowed),
    };
    return { handlers, adapters };
  }
  return {
    ...capabilities(),
    async prepareRequest(modules, preparation) {
      const hasOpen = ["web_fetch", "web_open"].every((name) =>
        modules.some((m) => m.definition.name === name),
      );
      if (!preparation?.requestId || !preparation.requestState || !hasOpen) {
        return modules
          .filter(
            (m) =>
              m.definition.name === "web_search" ||
              m.definition.name === "web_fetch",
          )
          .flatMap(withoutLinkedSearch);
      }
      const store = createReadingStore(
        preparation.requestId,
        preparation,
        fetchService,
      );
      const linkedAllowed =
        modules.some(offersLinkedSearch) &&
        supportsLinkedSearch(braveApiKey, context.config?.light);
      const selected = linkedAllowed
        ? modules
        : modules.flatMap(withoutLinkedSearch);
      const automatic =
        linkedAllowed && preparation.executionPolicy === "supervisor-worker-v1";
      const bound = capabilities(
        store,
        linkedAllowed,
        preparation.executionPolicy,
      );
      return selected.map((module) => ({
        ...module,
        ...(automatic && module.definition.name === "web_search"
          ? { normalInvocation: describeLightLookup(module.normalInvocation) }
          : {}),
        implementation: bound.handlers[module.definition.name]!,
        adapter: bound.adapters[module.definition.name],
      }));
    },
  };
}
