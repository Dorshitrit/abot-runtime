import { posix } from "node:path";
import ts from "typescript";

export type SourceModule = Readonly<{ path: string; text: string }>;

export function isTestModule(path: string): boolean {
  return /(^|\/)(__tests__|tests)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

/** Static source dependencies, including literal dynamic imports and worker URLs. */
export function buildModuleGraph(modules: readonly SourceModule[]): Map<string, Set<string>> {
  const paths = new Set(modules.map((module) => module.path));
  const graph = new Map<string, Set<string>>();
  for (const module of modules) {
    const dependencies = new Set<string>();
    const source = ts.createSourceFile(module.path, module.text, ts.ScriptTarget.Latest, true);
    const add = (specifier: string) => {
      if (!specifier.startsWith(".")) return;
      const target = posix.normalize(posix.join(posix.dirname(module.path), specifier));
      const resolved = resolveSourceModule(target, paths);
      if (resolved) dependencies.add(resolved);
    };
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        add(node.moduleSpecifier.text);
      }
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
          ts.isStringLiteralLike(node.argument.literal)) add(node.argument.literal.text);
      if (ts.isCallExpression(node) && isModuleLoad(node.expression) &&
          node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) add(node.arguments[0].text);
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
          node.expression.text === "URL" && node.arguments?.[0] &&
          ts.isStringLiteralLike(node.arguments[0])) add(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    // JavaScript entrypoints can have a handwritten sibling declaration for their type surface.
    if (/\.[cm]?js$/.test(module.path)) {
      const declaration = module.path.replace(/\.([cm]?)js$/, ".d.$1ts");
      if (paths.has(declaration)) dependencies.add(declaration);
    }
    graph.set(module.path, dependencies);
  }
  return graph;
}

function isModuleLoad(expression: ts.Expression): boolean {
  return expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(expression) && expression.text === "require");
}

function resolveSourceModule(target: string, paths: ReadonlySet<string>): string | undefined {
  return [target.replace(/\.js$/, ".ts"), target.replace(/\.mjs$/, ".mts"),
    target.replace(/\.cjs$/, ".cts"), target, target + ".ts", target + ".js",
    target + "/index.ts", target + "/index.js", target.replace(/\.js$/, ".d.ts")]
    .find((candidate) => paths.has(candidate));
}

export function findUnreachableModules(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  roots: readonly string[],
): string[] {
  const reached = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const path = queue.pop()!;
    if (reached.has(path) || isTestModule(path)) continue;
    reached.add(path);
    queue.push(...(graph.get(path) ?? []));
  }
  return [...graph.keys()].filter((path) =>
    !isTestModule(path) && !path.endsWith(".d.ts") && !reached.has(path)).sort();
}
