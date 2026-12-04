import { z } from 'zod';

const jsonrpc = z.literal('2.0');
const id = z.number().int().nonnegative();

export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

export const jsonRpcRequestSchema = z.object({
  jsonrpc,
  id,
  method: z.string(),
  params: z.unknown().optional(),
});

export const jsonRpcSuccessResponseSchema = z.strictObject({
  jsonrpc,
  id,
  result: z.unknown().nonoptional(),
});

export const jsonRpcErrorResponseSchema = z.strictObject({
  jsonrpc,
  id: id.nullable(),
  error: z.object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
});

export const jsonRpcResponseSchema = z.union([
  jsonRpcSuccessResponseSchema,
  jsonRpcErrorResponseSchema,
]);

export const jsonRpcNotificationSchema = z.strictObject({
  jsonrpc,
  method: z.literal('engine.event'),
  params: z.unknown().nonoptional(),
});

export type JsonRpcRequest = z.infer<typeof jsonRpcRequestSchema>;
export type JsonRpcResponse = z.infer<typeof jsonRpcResponseSchema>;
export type JsonRpcNotification = z.infer<typeof jsonRpcNotificationSchema>;
