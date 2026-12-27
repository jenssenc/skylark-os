/** 页面和保留挂载的页签共用同一可见期。重新打开同一对象也要丢弃上次尚未送出的操作。 */
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { WorkspaceHeaderActiveContext } from "../components/workspace/WorkspaceHeaderContext";

const readDocumentVisibility = () => !document.hidden;
function subscribeDocumentVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

export function useCoreViewLifetime(key: string) {
  const workspaceActive = useContext(WorkspaceHeaderActiveContext);
  const visible = useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisibility, () => true);
  const [visibilityEpoch, setVisibilityEpoch] = useState(0);
  const active = workspaceActive && visible;
  const lifetime = useMemo(() => ({ active, live: true }), [active, key, visibilityEpoch]);
  const current = useRef(lifetime);
  current.current = lifetime;
  useLayoutEffect(() => {
    lifetime.live = true;
    const invalidate = () => { lifetime.live = false; setVisibilityEpoch(value => value + 1); };
    document.addEventListener("visibilitychange", invalidate);
    return () => { lifetime.live = false; document.removeEventListener("visibilitychange", invalidate); };
  }, [lifetime]);
  return { active, visibilityEpoch,
    isCurrent: useCallback(() => current.current === lifetime && lifetime.active && lifetime.live, [lifetime]) };
}
