import { AST_NODE_TYPES as A, simpleTraverse, type TSESTree } from '@typescript-eslint/typescript-estree';
import { callName, name, parseSource, property, text } from './ast-helpers.js';

type Node = TSESTree.Node;
type Bindings = ReadonlyMap<string, Node>;

export interface PortSetting {
  port?: number;
  env?: string;
}

export function parsePort(value: string | number | undefined): number | undefined {
  if (value === undefined || (typeof value === 'string' && !/^\d+$/.test(value))) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function constants(statements: readonly Node[], inherited?: Bindings): Bindings {
  const bindings = new Map(inherited);
  for (const node of statements) {
    const declaration = node.type === A.ExportNamedDeclaration ? node.declaration : node;
    if (declaration?.type !== A.VariableDeclaration || declaration.kind !== 'const') continue;
    for (const item of declaration.declarations) {
      if (item.id.type === A.Identifier && item.init) bindings.set(item.id.name, item.init);
    }
  }
  return bindings;
}

function resolve(node: Node | undefined, bindings: Bindings): Node | undefined {
  const seen = new Set<Node>();
  while (node && !seen.has(node)) {
    seen.add(node);
    if (node.type === A.Identifier) node = bindings.get(node.name);
    else if (node.type === A.TSAsExpression || node.type === A.TSSatisfiesExpression || node.type === A.TSNonNullExpression) {
      node = node.expression;
    } else return node;
  }
  return undefined;
}

function memberName(node: TSESTree.MemberExpression): string | undefined {
  return node.computed ? text(node.property) : name(node.property);
}

function isMember(node: Node, object: string, key: string): node is TSESTree.MemberExpression {
  return node.type === A.MemberExpression && node.object.type === A.Identifier &&
    node.object.name === object && memberName(node) === key;
}

function portSetting(node: Node | undefined, bindings: Bindings, seen = new Set<Node>()): PortSetting | undefined {
  const value = resolve(node, bindings);
  if (!value || seen.has(value)) return undefined;
  seen.add(value);
  if (value.type === A.CallExpression && value.callee.type === A.Identifier && value.callee.name === 'Number') {
    return portSetting(value.arguments[0], bindings, seen);
  }
  if (value.type === A.LogicalExpression && (value.operator === '??' || value.operator === '||')) {
    const left = portSetting(value.left, bindings, seen);
    if (left?.env === undefined || left.port !== undefined) return left;
    const fallback = portSetting(value.right, bindings, seen)?.port;
    return fallback === undefined ? left : { env: left.env, port: fallback };
  }
  if (value.type === A.MemberExpression && isMember(value.object, 'process', 'env')) {
    const env = memberName(value);
    return env === undefined ? undefined : { env };
  }
  const port = parsePort(value.type === A.Literal && typeof value.value === 'number' ? value.value : text(value));
  return port === undefined ? undefined : { port };
}

export function configPort(file: string, content: string, sections: readonly string[]): PortSetting | undefined {
  const ast = parseSource(file, content);
  if (!ast) return undefined;
  let bindings = constants(ast.body);
  let config: Node | undefined;
  for (const statement of ast.body) {
    if (statement.type === A.ExportDefaultDeclaration) config = statement.declaration;
    if (statement.type !== A.ExpressionStatement || statement.expression.type !== A.AssignmentExpression) continue;
    const { left, right } = statement.expression;
    if (isMember(left, 'module', 'exports')) config = right;
  }
  config = resolve(config, bindings);
  if (config?.type === A.CallExpression && /^(?:defineConfig|defineNuxtConfig)$/.test(callName(config) ?? '')) {
    config = resolve(config.arguments[0], bindings);
  }
  if (config?.type === A.ArrowFunctionExpression || config?.type === A.FunctionExpression) {
    const body = config.body;
    if (body.type === A.BlockStatement) {
      bindings = constants(body.body, bindings);
      config = body.body.find((statement) => statement.type === A.ReturnStatement)?.argument ?? undefined;
    } else config = body;
  }
  const object = resolve(config, bindings);
  for (const section of sections) {
    const options = resolve(property(object, section)?.value, bindings);
    const setting = portSetting(property(options, 'port')?.value, bindings);
    if (setting !== undefined) return setting;
  }
  return undefined;
}

function nextPort(call: TSESTree.CallExpression, bindings: Bindings): PortSetting | undefined {
  if (!['spawn', 'spawnSync'].includes(callName(call) ?? '')) return undefined;
  const args = resolve(call.arguments[1], bindings);
  if (args?.type !== A.ArrayExpression) return undefined;
  if (text(resolve(call.arguments[0], bindings)) !== 'next') {
    const bin = resolve(args.elements[0] ?? undefined, bindings);
    const binPath = bin?.type === A.CallExpression && callName(bin) === 'resolve' ? text(bin.arguments[0]) : text(bin);
    if (binPath !== 'next/dist/bin/next') return undefined;
  }
  for (const [index, arg] of args.elements.entries()) {
    const flag = text(resolve(arg ?? undefined, bindings));
    if (flag === '-p' || flag === '--port') return portSetting(args.elements[index + 1] ?? undefined, bindings);
    const port = parsePort(/^--port=(\d+)$/.exec(flag ?? '')?.[1]);
    if (port !== undefined) return { port };
  }
  return undefined;
}

export function entryPort(file: string, content: string, next: boolean): PortSetting | undefined {
  const ast = parseSource(file, content);
  if (!ast) return undefined;
  const bindings = constants(ast.body);
  let setting: PortSetting | undefined;
  simpleTraverse(ast, {
    enter(node) {
      if (setting !== undefined || node.type !== A.CallExpression) return;
      if (node.callee.type === A.MemberExpression && memberName(node.callee) === 'listen') {
        const first = resolve(node.arguments[0], bindings);
        const value = first?.type === A.ObjectExpression ? property(first, 'port')?.value : node.arguments[0];
        setting = portSetting(value, bindings);
      } else if (next) setting = nextPort(node, bindings);
    },
  });
  return setting;
}
