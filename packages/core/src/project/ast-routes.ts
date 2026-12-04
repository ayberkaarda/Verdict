import {
  AST_NODE_TYPES as A,
  parse,
  simpleTraverse,
  type TSESTree,
} from '@typescript-eslint/typescript-estree';
import type { RouteEntry } from './types.js';

type Node = TSESTree.Node;
type Source = RouteEntry['source'];
type Server = 'express' | 'fastify' | 'hono';
type AddRoute = (path: string, source: Source, line: number, method?: string) => void;

const httpMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'ALL']);
const servers: Server[] = ['express', 'fastify', 'hono'];
const conventionalReceivers = /^(?:app|router|server|api|fastify|express|hono)$/i;

function text(node: Node | null | undefined): string | undefined {
  if (node?.type === A.Literal && typeof node.value === 'string') return node.value;
  if (node?.type === A.TemplateLiteral && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  if (node?.type === A.JSXExpressionContainer) return text(node.expression);
  return undefined;
}

function name(node: Node | null | undefined): string | undefined {
  if (node?.type === A.Identifier || node?.type === A.JSXIdentifier) return node.name;
  return text(node);
}

function property(node: Node | undefined, key: string): TSESTree.Property | undefined {
  if (node?.type !== A.ObjectExpression) return undefined;
  for (const prop of node.properties) {
    if (prop.type === A.Property && (!prop.computed || prop.key.type === A.Literal) && name(prop.key) === key) {
      return prop;
    }
  }
  return undefined;
}

function callName(node: TSESTree.CallExpression): string | undefined {
  if (node.callee.type === A.MemberExpression) return name(node.callee.property);
  return name(node.callee);
}

function pathJoin(parent: string, child: string): string {
  if (child.startsWith('/')) return child;
  if (!child) return parent || '/';
  return `${parent.replace(/\/$/, '')}/${child}`;
}

function objectRoutes(
  node: Node | undefined,
  parent: string,
  source: 'react-router' | 'vue-router',
  bindings: ReadonlyMap<string, Node>,
  add: AddRoute,
  seen: Set<Node>,
): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (node.type === A.Identifier) {
    objectRoutes(bindings.get(node.name), parent, source, bindings, add, seen);
  }
  if (node.type === A.ArrayExpression) {
    for (const element of node.elements) {
      const path = property(element ?? undefined, 'path');
      const value = text(path?.value);
      const index = property(element ?? undefined, 'index')?.value;
      const current = value === undefined ? parent : pathJoin(parent, value);
      if (path && value !== undefined) add(current, source, path.loc.start.line);
      else if (index?.type === A.Literal && index.value === true) add(current || '/', source, index.loc.start.line);
      objectRoutes(property(element ?? undefined, 'children')?.value, current, source, bindings, add, seen);
    }
  }
  seen.delete(node);
}

function jsxPath(node: TSESTree.JSXOpeningElement, key: string): TSESTree.JSXAttribute | undefined {
  return node.attributes.find((attribute): attribute is TSESTree.JSXAttribute =>
    attribute.type === A.JSXAttribute && name(attribute.name) === key,
  );
}

function reactJsxRoute(
  opening: TSESTree.JSXOpeningElement,
  aliases: ReadonlySet<string>,
  parents: ReadonlyMap<Node, Node>,
  add: AddRoute,
): void {
  if (!aliases.has(name(opening.name) ?? '')) return;
  const own = text(jsxPath(opening, 'path')?.value);
  if (own === undefined && !jsxPath(opening, 'index')) return;
  const paths = [own ?? ''];
  const element = parents.get(opening);
  for (let ancestor = element && parents.get(element); ancestor; ancestor = parents.get(ancestor)) {
    if (ancestor.type !== A.JSXElement || !aliases.has(name(ancestor.openingElement.name) ?? '')) continue;
    const value = text(jsxPath(ancestor.openingElement, 'path')?.value);
    if (value !== undefined) paths.unshift(value);
  }
  add(paths.reduce(pathJoin, ''), 'react-router', opening.loc.start.line);
}

function serverModule(module: string): Server | undefined {
  if (module === 'express' || module === 'fastify' || module === 'hono') return module;
  return undefined;
}

function receiver(
  node: Node | undefined,
  serversByName: ReadonlyMap<string, Server>,
  fallback: Server | undefined,
): Server | undefined {
  if (node?.type === A.Identifier) {
    return serversByName.get(node.name) ?? (conventionalReceivers.test(node.name) ? fallback : undefined);
  }
  if (node?.type === A.NewExpression || node?.type === A.CallExpression) {
    if (node.type === A.CallExpression && callName(node) === 'require') {
      return serverModule(text(node.arguments[0]) ?? '');
    }
    return receiver(node.callee, serversByName, fallback);
  }
  if (node?.type === A.MemberExpression) return receiver(node.object, serversByName, fallback);
  return undefined;
}

function expressRoutePath(callee: TSESTree.CallExpression['callee']): Node | undefined {
  let current: Node = callee;
  while (current.type === A.MemberExpression && current.object.type === A.CallExpression) {
    const previous: TSESTree.CallExpression = current.object;
    const call = callName(previous);
    if (call === 'route') return previous.arguments[0];
    if (call === undefined || !httpMethods.has(call.toUpperCase())) break;
    current = previous.callee;
  }
  return undefined;
}

function serverRoute(node: TSESTree.CallExpression, source: Server, add: AddRoute): void {
  const call = callName(node);
  const first = node.arguments[0];
  if (source === 'fastify' && call === 'route') {
    const url = text(property(first, 'url')?.value) ?? text(property(first, 'path')?.value);
    const method = property(first, 'method')?.value;
    const methods = method?.type === A.ArrayExpression ? method.elements : [method];
    if (url?.startsWith('/')) {
      for (const item of methods) {
        const verb = text(item)?.toUpperCase();
        if (verb && httpMethods.has(verb)) add(url, source, node.loc.start.line, verb);
      }
    }
    return;
  }
  const method = call?.toUpperCase();
  if (!method || !httpMethods.has(method)) return;
  const target = source === 'express' ? expressRoutePath(node.callee) ?? first : first;
  const paths = target?.type === A.ArrayExpression ? target.elements : [target];
  for (const item of paths) {
    const path = text(item);
    if (path?.startsWith('/') || path === '*') add(path === '*' ? '/*' : path, source, node.loc.start.line, method);
  }
}

function decoratorName(decorator: TSESTree.Decorator, aliases: ReadonlyMap<string, string>): string | undefined {
  const expression = decorator.expression;
  const original = expression.type === A.CallExpression ? callName(expression) : name(expression);
  return original === undefined ? undefined : aliases.get(original) ?? original;
}

function decoratorPaths(decorator: TSESTree.Decorator): (string | undefined)[] {
  const expression = decorator.expression;
  const argument = expression.type === A.CallExpression ? expression.arguments[0] : undefined;
  const path = argument?.type === A.ObjectExpression ? property(argument, 'path')?.value : argument;
  if (path?.type === A.ArrayExpression) return path.elements.map(text);
  return [path === undefined ? '' : text(path)];
}

function nestRoutes(
  node: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
  aliases: ReadonlyMap<string, string>,
  add: AddRoute,
): void {
  const controller = node.decorators.find((decorator) => decoratorName(decorator, aliases) === 'Controller');
  if (!controller) return;
  const prefixes = decoratorPaths(controller);
  for (const member of node.body.body) {
    if (member.type !== A.MethodDefinition) continue;
    for (const decorator of member.decorators) {
      const verb = decoratorName(decorator, aliases)?.toUpperCase();
      if (!verb || !httpMethods.has(verb)) continue;
      for (const suffix of decoratorPaths(decorator)) {
        for (const prefix of prefixes) {
          if (prefix !== undefined && suffix !== undefined) {
            const base = pathJoin('', prefix);
            add(pathJoin(base, suffix.replace(/^\//, '')), 'nestjs', decorator.loc.start.line, verb);
          }
        }
      }
    }
  }
}

export function extractAstRoutes(
  file: string,
  content: string,
  frameworks: ReadonlySet<string>,
  add: AddRoute,
): void {
  let ast: TSESTree.Program;
  try {
    ast = parse(content, { filePath: file, jsx: true, loc: true, loggerFn: false, jsDocParsingMode: 'none' });
  } catch {
    // One malformed or unsupported file should leave routes in other files available.
    return;
  }
  const bindings = new Map<string, Node>();
  const serverBindings = new Map<string, Server>();
  const aliases = new Map<string, string>();
  const jsxAliases = new Set(['Route']);
  const parents = new Map<Node, Node>();
  const nodes: Node[] = [];

  simpleTraverse(ast, {
    enter(node, parent) {
      if (parent) parents.set(node, parent);
      if (node.type === A.ImportDeclaration) {
        const module = node.source.value;
        const server = serverModule(module);
        for (const specifier of node.specifiers) {
          if (server) serverBindings.set(specifier.local.name, server);
          if (specifier.type !== A.ImportSpecifier) continue;
          if (!['react-router', 'react-router-dom', 'vue-router', '@nestjs/common'].includes(module)) {
            continue;
          }
          const imported = name(specifier.imported);
          if (imported) aliases.set(specifier.local.name, imported);
          if (imported === 'Route') jsxAliases.add(specifier.local.name);
        }
      }
      if (node.type === A.VariableDeclarator && node.id.type === A.Identifier && node.init) {
        bindings.set(node.id.name, node.init);
      }
      if (
        node.type === A.CallExpression ||
        node.type === A.JSXOpeningElement ||
        node.type === A.ClassDeclaration ||
        node.type === A.ClassExpression
      ) {
        nodes.push(node);
      }
    },
  });

  for (const [binding, init] of bindings) {
    const server = receiver(init, serverBindings, undefined);
    if (server) serverBindings.set(binding, server);
  }
  const detectedServers = servers.filter((server) => frameworks.has(server));
  const fallback = detectedServers.length === 1 ? detectedServers[0] : undefined;

  for (const node of nodes) {
    if (node.type === A.CallExpression) {
      const call = callName(node);
      const original = call === undefined ? undefined : aliases.get(call) ?? call;
      if (frameworks.has('react-router') && (original === 'createBrowserRouter' || original === 'createHashRouter')) {
        objectRoutes(node.arguments[0], '', 'react-router', bindings, add, new Set());
      }
      if (frameworks.has('vue-router') && original === 'createRouter') {
        objectRoutes(property(node.arguments[0], 'routes')?.value, '', 'vue-router', bindings, add, new Set());
      }
      if (node.callee.type === A.MemberExpression) {
        const server = receiver(node.callee.object, serverBindings, fallback);
        if (server && frameworks.has(server)) serverRoute(node, server, add);
      }
    }
    if (node.type === A.JSXOpeningElement && frameworks.has('react-router')) {
      reactJsxRoute(node, jsxAliases, parents, add);
    }
    if (
      (node.type === A.ClassDeclaration || node.type === A.ClassExpression) &&
      frameworks.has('nestjs')
    ) {
      nestRoutes(node, aliases, add);
    }
  }
}
