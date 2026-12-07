import {
  AST_NODE_TYPES as A,
  simpleTraverse,
  type TSESTree,
} from '@typescript-eslint/typescript-estree';
import { name, text } from '../../project/ast-helpers.js';

type Node = TSESTree.Node;
type ModuleName = 'child_process' | 'cors';
export interface ModuleBinding {
  readonly module: ModuleName;
  readonly member?: string;
}

export function unwrap(node: Node): Node;
export function unwrap(node: Node | null | undefined): Node | undefined;
export function unwrap(node: Node | null | undefined): Node | undefined {
  let current = node ?? undefined;
  while (current !== undefined) {
    switch (current.type) {
      case A.TSAsExpression:
      case A.TSTypeAssertion:
      case A.TSNonNullExpression:
      case A.TSSatisfiesExpression:
      case A.ChainExpression:
        current = current.expression;
        break;
      default:
        return current;
    }
  }
  return undefined;
}

export function staticKey(key: Node, computed: boolean): string | undefined {
  return computed ? text(unwrap(key)) : name(key);
}

export function memberName(node: TSESTree.MemberExpression): string | undefined {
  return staticKey(node.property, node.computed);
}

function sourceModule(value: string | undefined): ModuleName | undefined {
  if (value === 'node:child_process' || value === 'child_process') return 'child_process';
  return value === 'cors' ? value : undefined;
}

function importedMember(module: ModuleName, member: string | undefined): ModuleBinding | null {
  if (member === undefined) return null;
  return member === 'default' ? { module } : { module, member };
}

export function requiredModule(node: Node | null | undefined): ModuleBinding | null {
  const expression = unwrap(node);
  if (expression?.type === A.MemberExpression) {
    const source = requiredModule(expression.object);
    if (source !== null && source.member === undefined) {
      return importedMember(source.module, memberName(expression));
    }
  }
  // `await import('child_process')` resolves to the module namespace.
  if (expression?.type === A.AwaitExpression && expression.argument.type === A.ImportExpression) {
    const module = sourceModule(text(unwrap(expression.argument.source)));
    return module === undefined ? null : { module };
  }
  if (expression?.type !== A.CallExpression) return null;
  // `require(…)`, and `module.require(…)` or `process.mainModule.require(…)` alike.
  const callee = unwrap(expression.callee);
  const isRequire =
    callee.type === A.Identifier
      ? callee.name === 'require'
      : callee.type === A.MemberExpression && memberName(callee) === 'require';
  if (!isRequire) return null;
  const module = sourceModule(text(unwrap(expression.arguments[0])));
  return module === undefined ? null : { module };
}

/** The binding an identifier has in `scope` while bindings are still being collected. */
function lookup(scope: Scope, identifier: string): ModuleBinding | null {
  for (let current: Scope | undefined = scope; current !== undefined; current = current.outer) {
    const binding = current.bindings.get(identifier);
    if (binding !== undefined) return binding;
  }
  return null;
}

/**
 * A module binding read through an existing local: `const run = cp.exec` or
 * `const { exec } = cp`, where `cp` holds the module.
 */
function aliasedModule(node: Node | null | undefined, scope: Scope): ModuleBinding | null {
  const expression = unwrap(node);
  if (expression?.type === A.Identifier) return lookup(scope, expression.name);
  if (expression?.type !== A.MemberExpression) return null;
  const receiver = unwrap(expression.object);
  if (receiver.type !== A.Identifier) return null;
  const source = lookup(scope, receiver.name);
  return source !== null && source.member === undefined
    ? importedMember(source.module, memberName(expression))
    : null;
}

type FunctionNode =
  TSESTree.ArrowFunctionExpression | TSESTree.FunctionDeclaration | TSESTree.FunctionExpression;

function isFunction(node: Node): node is FunctionNode {
  return (
    node.type === A.FunctionDeclaration ||
    node.type === A.FunctionExpression ||
    node.type === A.ArrowFunctionExpression
  );
}

interface Scope {
  readonly outer: Scope | undefined;
  readonly owner: FunctionNode | undefined;
  readonly bindings: Map<string, ModuleBinding | null>;
}

function bind(scope: Scope, pattern: Node, binding: ModuleBinding | null): void {
  switch (pattern.type) {
    case A.Identifier:
      scope.bindings.set(pattern.name, binding);
      break;
    case A.ObjectPattern:
      for (const property of pattern.properties) {
        if (property.type === A.RestElement) bind(scope, property.argument, null);
        else {
          const member =
            binding !== null && binding.member === undefined
              ? importedMember(binding.module, staticKey(property.key, property.computed))
              : null;
          bind(scope, property.value, member);
        }
      }
      break;
    case A.ArrayPattern:
      for (const element of pattern.elements) {
        if (element !== null) bind(scope, element, null);
      }
      break;
    case A.AssignmentPattern:
      bind(scope, pattern.left, null);
      break;
    case A.RestElement:
      bind(scope, pattern.argument, null);
      break;
    case A.TSParameterProperty:
      bind(scope, pattern.parameter, null);
      break;
    default:
      break;
  }
}

function declarationScope(scope: Scope, declaration: Node | undefined): Scope {
  if (declaration?.type !== A.VariableDeclaration || declaration.kind !== 'var') return scope;
  let current = scope;
  while (current.outer !== undefined && current.outer.owner === current.owner) {
    current = current.outer;
  }
  return current;
}

function collectBindings(node: Node, scope: Scope, parent: Node | undefined): void {
  if (node.type === A.ImportDeclaration && node.importKind !== 'type') {
    const module = sourceModule(node.source.value);
    for (const specifier of node.specifiers) {
      if (specifier.type === A.ImportSpecifier && specifier.importKind === 'type') continue;
      const binding =
        module === undefined
          ? null
          : specifier.type === A.ImportSpecifier
            ? importedMember(module, name(specifier.imported))
            : { module };
      bind(scope, specifier.local, binding);
    }
  } else if (node.type === A.TSImportEqualsDeclaration && node.importKind !== 'type') {
    const reference = node.moduleReference;
    const module =
      reference.type === A.TSExternalModuleReference
        ? sourceModule(text(reference.expression))
        : undefined;
    bind(scope, node.id, module === undefined ? null : { module });
  } else if (node.type === A.VariableDeclarator) {
    bind(
      declarationScope(scope, parent),
      node.id,
      requiredModule(node.init) ?? aliasedModule(node.init, scope),
    );
  } else if (isFunction(node)) {
    if (node.type !== A.ArrowFunctionExpression && node.id !== null) {
      bind(node.type === A.FunctionDeclaration ? (scope.outer ?? scope) : scope, node.id, null);
    }
    for (const parameter of node.params) bind(scope, parameter, null);
  } else if (node.type === A.ClassDeclaration && node.id !== null) {
    bind(scope, node.id, null);
  } else if (node.type === A.CatchClause && node.param !== null) {
    bind(scope, node.param, null);
  }
}

export function sourceBindings(ast: TSESTree.Program): {
  readonly nodes: readonly Node[];
  readonly owner: (node: Node) => FunctionNode | undefined;
  readonly resolve: (node: Node, identifier: string) => ModuleBinding | null | undefined;
} {
  const root: Scope = { outer: undefined, owner: undefined, bindings: new Map() };
  const scopes = new WeakMap<Node, Scope>();
  const nodes: Node[] = [];
  simpleTraverse(ast, {
    enter(node, parent) {
      const outer = parent === undefined ? root : (scopes.get(parent) ?? root);
      const owner = isFunction(node) ? node : outer.owner;
      const newScope =
        owner !== outer.owner ||
        node.type === A.BlockStatement ||
        node.type === A.CatchClause ||
        node.type === A.ForStatement ||
        node.type === A.ForInStatement ||
        node.type === A.ForOfStatement ||
        node.type === A.SwitchStatement;
      const scope: Scope = newScope ? { outer, owner, bindings: new Map() } : outer;
      scopes.set(node, scope);
      nodes.push(node);
      collectBindings(node, scope, parent);
    },
  });
  return {
    nodes,
    owner: (node) => scopes.get(node)?.owner,
    resolve(node, identifier) {
      for (let scope = scopes.get(node); scope !== undefined; scope = scope.outer) {
        const binding = scope.bindings.get(identifier);
        if (binding !== undefined) return binding;
      }
      return undefined;
    },
  };
}
