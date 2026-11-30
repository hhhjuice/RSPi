import { startTransition, useEffect, useState } from "react";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";

export type Stage = "welcome" | "workspace";

function supportsViewTransitions(): boolean {
  return typeof document !== "undefined" && typeof document.startViewTransition === "function";
}

/**
 * 由会话与消息状态推导当前舞台：
 * - 无活跃会话且无消息 -> welcome（粒子海全屏 + 居中漂浮输入框）；
 * - 已有会话或已发出消息 -> workspace（三栏磨砂面板浮起）。
 * 支持 ViewTransition 的浏览器通过 startTransition 触发共享元素跨舞台平滑过渡。
 */
export function useStage(): Stage {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const hasItems = useChatStore((s) => s.items.length > 0);
  const rawStage: Stage = activeSessionId || hasItems ? "workspace" : "welcome";

  const [transitionedStage, setTransitionedStage] = useState<Stage>(rawStage);

  useEffect(() => {
    if (!supportsViewTransitions()) {
      setTransitionedStage(rawStage);
      return;
    }
    if (transitionedStage !== rawStage) {
      startTransition(() => {
        setTransitionedStage(rawStage);
      });
    }
  }, [rawStage, transitionedStage]);

  return supportsViewTransitions() ? transitionedStage : rawStage;
}
