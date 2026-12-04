import { PROTOCOL_VERSION } from '@verdict/shared';

export interface EngineInfo {
  readonly name: string;
  readonly protocolVersion: number;
}

export function getEngineInfo(): EngineInfo {
  return { name: 'verdict-engine', protocolVersion: PROTOCOL_VERSION };
}
