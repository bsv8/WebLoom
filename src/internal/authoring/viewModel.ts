import type { ViewModel } from "../../public/viewModel.js";

/** 无 React 依赖。启动与清理按真实订阅计数配对，允许严格模式下重复挂载。 */
export function createViewModel<T>(initial: T, connect?: (publish: (next: T) => void) => () => void): ViewModel<T> {
  let snapshot = initial;
  let stop: (() => void) | undefined;
  let generation = 0;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(changed) {
      const notify = () => changed();
      listeners.add(notify);
      if (listeners.size === 1 && connect) {
        const current = ++generation;
        try {
          stop = connect(next => {
            if (current !== generation || Object.is(snapshot, next)) return;
            snapshot = next;
            for (const listener of [...listeners]) listener();
          });
        } catch (error) {
          listeners.delete(notify);
          generation++;
          throw error;
        }
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size) return;
        generation++;
        const cleanup = stop;
        stop = undefined;
        cleanup?.();
      };
    },
  };
}
