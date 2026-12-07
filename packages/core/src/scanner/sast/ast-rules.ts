import { AST_NODE_TYPES as A, type TSESTree } from '@typescript-eslint/typescript-estree';
import { property, text } from '../../project/ast-helpers.js';
import { memberName, requiredModule, sourceBindings, staticKey, unwrap } from './bindings.js';
import type { RuleMatch } from './rules.js';
import { credentialLiteral } from './secrets.js';

type Node = TSESTree.Node;
type Bindings = ReturnType<typeof sourceBindings>;
type OffsetOf = (node: Node) => number;
const QUERY_METHODS = new Set([
  'query',
  'execute',
  'raw',
  'prepare',
  '$queryRawUnsafe',
  '$executeRawUnsafe',
]);
const DIRECT_PROCESS_METHODS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']);
const HEADER_METHODS = new Set(['setHeader', 'header', 'set']);
const SANITIZERS = new Set(['sanitize', 'sanitizeHtml', 'xss']);
/** Names of the global object whose `eval` and `Function` are the global ones. */
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global', 'self']);
/** A child_process method whose name is computed at run time. */
const ANY_METHOD = '*';
const SQL_VERB = /\b(select|insert|update|delete|replace|merge)\b/i;
const SQL_CLAUSE = /\b(from|into|set|where)\b/i;

function literal(node: Node | null | undefined): string | undefined {
  return text(unwrap(node));
}

function isTrue(node: Node | undefined): boolean {
  const expression = unwrap(node);
  return expression?.type === A.Literal && expression.value === true;
}

function sqlConstruction(node: Node | undefined): boolean {
  const root = unwrap(node);
  if (
    root?.type !== A.TemplateLiteral &&
    (root?.type !== A.BinaryExpression || root.operator !== '+')
  ) {
    return false;
  }
  const parts: string[] = [];
  const pending: Node[] = [root];
  let dynamic = false;
  while (pending.length > 0) {
    const part = pending.pop();
    if (part === undefined) break;
    const expression = unwrap(part);
    if (expression.type === A.BinaryExpression && expression.operator === '+') {
      pending.push(expression.right, expression.left);
    } else if (expression.type === A.TemplateLiteral) {
      parts.push(expression.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(' '));
      dynamic ||= expression.expressions.length > 0;
    } else {
      const staticText = text(expression);
      parts.push(staticText ?? ' ');
      dynamic ||= staticText === undefined;
    }
  }
  if (!dynamic) return false;
  const statement = parts.join('');
  const verb = SQL_VERB.exec(statement);
  return verb !== null && SQL_CLAUSE.test(statement.slice(verb.index + verb[0].length));
}

function childProcessMethod(callee: Node, bindings: Bindings): string | undefined {
  if (callee.type === A.Identifier) {
    const binding = bindings.resolve(callee, callee.name);
    return binding?.module === 'child_process' ? binding.member : undefined;
  }
  if (callee.type !== A.MemberExpression) return undefined;
  const receiver = unwrap(callee.object);
  const binding =
    receiver.type === A.Identifier
      ? bindings.resolve(receiver, receiver.name)
      : requiredModule(receiver);
  if (binding?.module !== 'child_process' || binding.member !== undefined) return undefined;
  // A method chosen at run time (`cp[name](…)`) could be any of them.
  return memberName(callee) ?? ANY_METHOD;
}

/** `eval` or `Function` called directly, indirectly (`(0, eval)`) or through the global object. */
function evaluator(callee: Node, bindings: Bindings): string | undefined {
  const target = callee.type === A.SequenceExpression ? unwrap(callee.expressions.at(-1)) : callee;
  if (target?.type === A.Identifier) {
    return bindings.resolve(target, target.name) === undefined ? target.name : undefined;
  }
  if (target?.type !== A.MemberExpression) return undefined;
  const receiver = unwrap(target.object);
  return receiver.type === A.Identifier &&
    GLOBAL_OBJECTS.has(receiver.name) &&
    bindings.resolve(receiver, receiver.name) === undefined
    ? memberName(target)
    : undefined;
}

function shellWithDynamicArgs(args: readonly Node[]): boolean {
  const second = unwrap(args[1]);
  const options = second?.type === A.ObjectExpression ? second : unwrap(args[2]);
  if (!isTrue(property(options, 'shell')?.value) || second === undefined || second === options) {
    return false;
  }
  return (
    second.type !== A.ArrayExpression || second.elements.some((item) => literal(item) === undefined)
  );
}

function rawHtml(node: Node): Node | undefined {
  let contents: Node | undefined;
  if (node.type === A.JSXAttribute && node.name.type === A.JSXIdentifier) {
    if (
      node.name.name === 'dangerouslySetInnerHTML' &&
      node.value?.type === A.JSXExpressionContainer
    ) {
      contents = node.value.expression;
    }
  } else if (
    node.type === A.Property &&
    staticKey(node.key, node.computed) === 'dangerouslySetInnerHTML'
  ) {
    contents = node.value;
  }
  return unwrap(property(unwrap(contents), '__html')?.value);
}

function sanitized(node: Node): boolean {
  if (node.type !== A.CallExpression) return false;
  const callee = unwrap(node.callee);
  if (callee.type === A.Identifier) return SANITIZERS.has(callee.name);
  if (callee.type !== A.MemberExpression || memberName(callee) !== 'sanitize') return false;
  const receiver = unwrap(callee.object);
  return receiver.type === A.Identifier && receiver.name === 'DOMPurify';
}

function assignedLiteral(node: Node, offsetOf: OffsetOf): RuleMatch | undefined {
  let identifier: string | undefined;
  let expression: Node | null | undefined;
  if (node.type === A.VariableDeclarator && node.id.type === A.Identifier) {
    identifier = node.id.name;
    expression = node.init;
  } else if (node.type === A.Property || node.type === A.PropertyDefinition) {
    identifier = staticKey(node.key, node.computed);
    expression = node.value;
  } else if (node.type === A.AssignmentExpression && node.operator === '=') {
    if (node.left.type === A.Identifier) identifier = node.left.name;
    else if (node.left.type === A.MemberExpression) identifier = memberName(node.left);
    expression = node.right;
  }
  const valueNode = unwrap(expression);
  const value = literal(valueNode);
  return valueNode === undefined || value === undefined || identifier === undefined
    ? undefined
    : credentialLiteral(value, identifier, offsetOf(valueNode) + 1);
}

function matchesCorsOptions(
  node: TSESTree.CallExpression,
  callee: Node,
  bindings: Bindings,
): boolean {
  const binding =
    callee.type === A.Identifier ? bindings.resolve(callee, callee.name) : requiredModule(callee);
  const isCors =
    binding === undefined
      ? callee.type === A.Identifier && callee.name === 'cors'
      : binding?.module === 'cors' && binding.member === undefined;
  if (!isCors) return false;
  const options = unwrap(node.arguments[0]);
  return (
    literal(property(options, 'origin')?.value) === '*' &&
    isTrue(property(options, 'credentials')?.value)
  );
}

function callRules(
  node: TSESTree.CallExpression | TSESTree.NewExpression,
  bindings: Bindings,
  offset: number,
  matches: RuleMatch[],
): void {
  const callee = unwrap(node.callee);
  const evaluated = evaluator(callee, bindings);
  if (
    (evaluated === 'Function' || (evaluated === 'eval' && node.type === A.CallExpression)) &&
    node.arguments.some((argument) => literal(argument) === undefined)
  ) {
    matches.push({ ruleId: 'code.eval-non-literal', offset });
  }
  if (node.type !== A.CallExpression) return;
  if (
    callee.type === A.MemberExpression &&
    QUERY_METHODS.has(memberName(callee) ?? '') &&
    sqlConstruction(node.arguments[0])
  ) {
    matches.push({ ruleId: 'sql.string-concat', offset });
  }
  const command = node.arguments[0];
  const method = childProcessMethod(callee, bindings);
  if (command !== undefined && method !== undefined) {
    const dynamicCommand = literal(command) === undefined;
    if ((method === 'exec' || method === 'execSync') && dynamicCommand) {
      matches.push({ ruleId: 'exec.child-process-non-literal', offset, severity: 'critical' });
    } else if (method === ANY_METHOD && dynamicCommand) {
      matches.push({ ruleId: 'exec.child-process-non-literal', offset });
    } else if (
      DIRECT_PROCESS_METHODS.has(method) &&
      (dynamicCommand || shellWithDynamicArgs(node.arguments))
    ) {
      matches.push({ ruleId: 'exec.child-process-non-literal', offset });
    }
  }
  if (matchesCorsOptions(node, callee, bindings)) {
    matches.push({ ruleId: 'cors.wildcard-with-credentials', offset });
  }
}

function corsHeader(node: TSESTree.CallExpression): 'origin' | 'credentials' | undefined {
  const callee = unwrap(node.callee);
  if (callee.type !== A.MemberExpression || !HEADER_METHODS.has(memberName(callee) ?? '')) {
    return undefined;
  }
  const key = literal(node.arguments[0])?.toLowerCase();
  const value = literal(node.arguments[1]);
  if (key === 'access-control-allow-origin' && value === '*') return 'origin';
  if (key === 'access-control-allow-credentials' && value === 'true') {
    return 'credentials';
  }
  return undefined;
}

export function astMatches(ast: TSESTree.Program, offsetOf: OffsetOf): RuleMatch[] {
  const bindings = sourceBindings(ast);
  const matches: RuleMatch[] = [];
  const headers = new Map<Node, { wildcardOffsets: number[]; credentials: boolean }>();
  for (const node of bindings.nodes) {
    const secret = assignedLiteral(node, offsetOf);
    if (secret !== undefined) matches.push(secret);
    const html = rawHtml(node);
    if (html !== undefined && literal(html) === undefined && !sanitized(html)) {
      matches.push({ ruleId: 'xss.dangerously-set-inner-html', offset: offsetOf(node) });
    }
    if (node.type !== A.CallExpression && node.type !== A.NewExpression) continue;
    const offset = offsetOf(node);
    callRules(node, bindings, offset, matches);
    if (node.type !== A.CallExpression) continue;
    const owner = bindings.owner(node);
    const header = corsHeader(node);
    if (owner === undefined || header === undefined) continue;
    const group = headers.get(owner) ?? { wildcardOffsets: [], credentials: false };
    if (header === 'origin') group.wildcardOffsets.push(offset);
    else group.credentials = true;
    headers.set(owner, group);
  }
  for (const { credentials, wildcardOffsets } of headers.values()) {
    if (!credentials) continue;
    for (const offset of wildcardOffsets) {
      matches.push({ ruleId: 'cors.wildcard-with-credentials', offset, confidence: 0.85 });
    }
  }
  return matches;
}
