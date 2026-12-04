import type { z } from 'zod';
import { FRAME_PARSE_ERROR } from './framing.js';
import { JSON_RPC_ERROR_CODES, jsonRpcRequestSchema } from './json-rpc.js';
import type { JsonRpcResponse } from './json-rpc.js';
import type { Exposure, contract } from './methods.js';

type MethodTable = Readonly<
  Record<string, { params: z.ZodType; result: z.ZodType; exposure: Exposure }>
>;

export type MethodHandlers<C extends MethodTable = typeof contract> = {
  [N in keyof C as C[N]['exposure'] extends 'shell-local' ? never : N]?: (
    params: z.output<C[N]['params']>,
  ) => Promise<z.input<C[N]['result']>>;
};

function errorResponse(id: number | null, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id, error: { code, message } };
}

export async function dispatchRequest<C extends MethodTable>(
  methods: C,
  handlers: MethodHandlers<NoInfer<C>>,
  rawFrame: unknown,
): Promise<JsonRpcResponse> {
  if (rawFrame === FRAME_PARSE_ERROR) {
    return errorResponse(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Parse error');
  }
  const request = jsonRpcRequestSchema.safeParse(rawFrame);
  if (!request.success) {
    return errorResponse(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid request');
  }

  const { id, method: name, params } = request.data;
  const method = Object.hasOwn(methods, name) ? methods[name] : undefined;
  if (!method || method.exposure === 'shell-local') {
    return errorResponse(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found');
  }

  // The same method name selects the handler and the schemas that validate its input and output.
  const engineHandlers = handlers as Record<string, (params: unknown) => Promise<unknown>>;
  const handler = Object.hasOwn(engineHandlers, name) ? engineHandlers[name] : undefined;
  if (!handler) {
    return errorResponse(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found');
  }

  try {
    const parsedParams = await method.params.safeParseAsync(params);
    if (!parsedParams.success) {
      const issues = parsedParams.error.issues.map(({ path, message }) => ({
        path: path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
        message,
      }));
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          message: 'Invalid params',
          data: issues,
        },
      };
    }

    const result = await method.result.safeParseAsync(await handler(parsedParams.data));
    if (result.success && result.data !== undefined) {
      return { jsonrpc: '2.0', id, result: result.data };
    }
  } catch {
    // Handler and schema exceptions become a protocol error.
  }
  return errorResponse(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, 'Internal error');
}
