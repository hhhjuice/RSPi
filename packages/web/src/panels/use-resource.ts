import { useEffect, useRef, useState } from "react";

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
