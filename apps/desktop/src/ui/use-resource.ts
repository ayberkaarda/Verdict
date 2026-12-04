import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../app/backend';

export type Resource<T> =
  | { status: 'loading'; data?: T | undefined }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string; data?: T | undefined };

interface Settled<T> {
  /** The key and load generation this answer belongs to. */
  key: string | null;
  version: number;
  resource: Resource<T>;
}

/**
 * Loads `load()` whenever `key` changes (`null` loads nothing). A reply for an older key is
 * dropped. While a load runs, the last data stays available as `data` so a refreshing screen
 * does not blank; consumers that must not show another key's data check `status`.
 */
export function useResource<T>(
  key: string | null,
  load: () => Promise<T>,
): [Resource<T>, () => void] {
  const [settled, setSettled] = useState<Settled<T>>({
    key: null,
    version: -1,
    resource: { status: 'loading' },
  });
  const [version, setVersion] = useState(0);
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });

  useEffect(() => {
    if (key === null) {
      return undefined;
    }
    let current = true;
    loader.current().then(
      (data) => {
        if (current) {
          setSettled({ key, version, resource: { status: 'ready', data } });
        }
      },
      (error: unknown) => {
        if (current) {
          setSettled((prev) => ({
            key,
            version,
            resource: { status: 'error', message: errorMessage(error), data: prev.resource.data },
          }));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [key, version]);

  const reload = useCallback(() => {
    setVersion((value) => value + 1);
  }, []);
  const fresh = settled.key === key && settled.version === version;
  return [fresh ? settled.resource : { status: 'loading', data: settled.resource.data }, reload];
}
