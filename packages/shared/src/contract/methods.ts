import { z } from 'zod';

export type Exposure = 'renderer' | 'internal' | 'shell-local';

export function defineMethod<
  Name extends string,
  Params extends z.ZodType,
  Result extends z.ZodType,
  MethodExposure extends Exposure,
>(
  name: Name,
  definition: { params: Params; result: Result; exposure: MethodExposure },
) {
  const { params, result, exposure } = definition;
  return Object.freeze({ name, params, result, exposure });
}

export const contract = Object.freeze({
  'engine.ping': defineMethod('engine.ping', {
    params: z.object({ message: z.string().max(200) }),
    result: z.object({
      message: z.string(),
      engineVersion: z.string(),
      receivedAt: z.number().int(),
    }),
    exposure: 'renderer',
  }),
  'engine.shutdown': defineMethod('engine.shutdown', {
    params: z.strictObject({}),
    result: z.object({ ok: z.literal(true) }),
    exposure: 'internal',
  }),
  'shell.pickFolder': defineMethod('shell.pickFolder', {
    params: z.strictObject({ title: z.string().max(120).optional() }),
    result: z.object({ path: z.string().nullable() }),
    exposure: 'shell-local',
  }),
});

export type MethodName = keyof typeof contract;
export type ParamsOf<N extends MethodName> = z.infer<(typeof contract)[N]['params']>;
export type ResultOf<N extends MethodName> = z.infer<(typeof contract)[N]['result']>;
