import { useCallback, useEffect, useRef, useState } from "react";

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** 为可变列表项分配与对象引用绑定的稳定 React key，避免向序列化载荷写入额外属性。 */
export function useStableRowKeys<T extends object>(prefix = "row") {
  const keysRef = useRef(new WeakMap<T, string>());
  const seqRef = useRef(1);

  const getKey = useCallback(
    (row: T) => {
      let key = keysRef.current.get(row);
      if (!key) {
        key = `${prefix}-${seqRef.current++}`;
        keysRef.current.set(row, key);
      }
      return key;
    },
    [prefix],
  );

  const replaceRow = useCallback(
    <U extends T>(oldRow: U, nextRow: U): U => {
      keysRef.current.set(nextRow, getKey(oldRow));
      return nextRow;
    },
    [getKey],
  );

  return { getKey, replaceRow };
}

/** Ignore stale completions when the selected project, file or version changes. */
export function useResource<T>(read: () => Promise<T>, version = 0) {
  const previousRead = useRef(read);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    if (previousRead.current !== read) setState({});
    previousRead.current = read;
    void read().then(
      (data) => {
        if (active) setState({ data });
      },
      (error) => {
        if (active) setState({ error: errorMessage(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [read, version, retry]);
  return { ...state, reload: () => setRetry((n) => n + 1) };
}
