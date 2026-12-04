import { AST_NODE_TYPES as A, parse, type TSESTree } from '@typescript-eslint/typescript-estree';

type Node = TSESTree.Node;

export function parseSource(file: string, content: string): TSESTree.Program | undefined {
  try {
    return parse(content, { filePath: file, jsx: true, loc: true, loggerFn: false, jsDocParsingMode: 'none' });
  } catch {
    return undefined;
  }
}

export function text(node: Node | null | undefined): string | undefined {
  if (node?.type === A.Literal && typeof node.value === 'string') return node.value;
  if (node?.type === A.TemplateLiteral && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  if (node?.type === A.JSXExpressionContainer) return text(node.expression);
  return undefined;
}

export function name(node: Node | null | undefined): string | undefined {
  if (node?.type === A.Identifier || node?.type === A.JSXIdentifier) return node.name;
  return text(node);
}

export function property(node: Node | undefined, key: string): TSESTree.Property | undefined {
  if (node?.type !== A.ObjectExpression) return undefined;
  for (const prop of node.properties) {
    if (prop.type === A.Property && (!prop.computed || prop.key.type === A.Literal) && name(prop.key) === key) {
      return prop;
    }
  }
  return undefined;
}

export function callName(node: TSESTree.CallExpression): string | undefined {
  if (node.callee.type === A.MemberExpression) return name(node.callee.property);
  return name(node.callee);
}
