import { z } from 'zod';

/** Version of the engine JSON-RPC protocol spoken between the front ends and the engine. */
export const PROTOCOL_VERSION = 1;

export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
