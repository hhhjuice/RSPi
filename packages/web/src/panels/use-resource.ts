import { useCallback, useEffect, useRef, useState } from "react";

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function useStableRowKeys<T extends object>(prefix = "row") {
  const keysRef = useRef(new WeakMap<T, string>());
  const seqRef = useRef(1);
  const getKey = useCallback((row: T) => {
    let key = keysRef.current.get(row);
    if (!key) keysRef.current.set(row, (key = `${prefix}-${seqRef.current++}`));
    return key;
  }, [prefix]);
  const replaceRow = useCallback(<U extends T>(oldRow: U, nextRow: U): U => {
    keysRef.current.set(nextRow, getKey(oldRow));
    return nextRow;
  }, [getKey]);
  return { getKey, replaceRow };
}

export function useResource<T>(read: () => Promise<T>, version = 0) {
  const prevRead = useRef(read);
  const seqRef = useRef(0);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ data?: T; error?: string }>({});

  useEffect(() => {
    let active = true;
    const seq = ++seqRef.current;
    if (prevRead.current !== read) setState({});
    prevRead.current = read;
    void read().then(
      (data) => { if (active && seq === seqRef.current) setState({ data }); },
      (err) => { if (active && seq === seqRef.current) setState({ error: errorMessage(err) }); },
    );
    return () => { active = false; };
  }, [read, version, retry]);

  const reload = useCallback(() => setRetry((n) => n + 1), []);
  const mutate = useCallback((data: T) => { seqRef.current += 1; setState({ data }); }, []);
  return { ...state, reload, mutate };
}

export async function runAsync<T>(
  setBusy: (b: boolean) => void,
  onError: (msg: string) => void,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  setBusy(true);
  onError("");
  try { return await fn(); } catch (e) { onError(errorMessage(e)); return undefined; } finally { setBusy(false); }
}
