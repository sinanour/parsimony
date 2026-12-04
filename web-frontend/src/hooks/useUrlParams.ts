import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

/** A value to write: a string, a list (repeated key), or undefined to remove the key. */
export type UrlParamValue = string | readonly string[] | undefined;

/**
 * Reads/writes a flat set of query parameters; setting a value to undefined, '' or its default removes it.
 * A list is written as a repeated key, and an empty list as a bare key (`?k=`), so "none" survives a reload.
 * `list(k)` reads one back: null when the key is absent, otherwise its non-empty values.
 */
export function useUrlParams<K extends string>(defaults: Record<K, string>) {
  const [params, setParams] = useSearchParams();
  const values = useMemo(() => {
    const v = { ...defaults };
    for (const k of Object.keys(defaults) as K[]) {
      const p = params.get(k);
      if (p !== null) v[k] = p;
    }
    return v;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  const list = useCallback((k: K): string[] | null => (params.has(k) ? params.getAll(k).filter((x) => x !== '') : null), [params]);

  const update = useCallback(
    (changes: Partial<Record<K, UrlParamValue>>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(changes) as [K, UrlParamValue][]) {
            next.delete(k);
            if (Array.isArray(v)) {
              if (v.length === 0) next.append(k, '');
              for (const x of v) next.append(k, x);
            } else if (typeof v === 'string' && v !== '' && v !== defaults[k]) next.set(k, v);
          }
          return next;
        },
        { replace: true },
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setParams],
  );

  return [values, update, list] as const;
}
