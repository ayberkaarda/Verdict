import { createContext, useContext } from 'react';
import type { HistoryBackend } from '../engine/history-backend';

export const HistoryContext = createContext<HistoryBackend | null>(null);

export function useHistoryBackend(): HistoryBackend {
  const backend = useContext(HistoryContext);
  if (backend === null) {
    throw new Error('No history backend installed');
  }
  return backend;
}
