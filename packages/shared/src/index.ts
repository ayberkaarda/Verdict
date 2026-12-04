import { z } from 'zod';

export * from './contract/index.js';
export * from './domain/index.js';
export * from './events/index.js';
export * from './history/index.js';
export * from './providers/index.js';

/** Version of the engine JSON-RPC protocol spoken between the front ends and the engine. */
export const PROTOCOL_VERSION = 1;

export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
export * from './dsl/index.js';
