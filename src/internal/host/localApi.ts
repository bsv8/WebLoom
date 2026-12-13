import { boundEvents } from "./eventSource.js";
import type { MethodPolicy } from "../../public/api.js";
import { type LifecycleScope, LifecycleScopeRevokedError, WebLoomError } from "../../public/lifecycle.js";
import type { CapabilityRegistration, CapabilityRegistry } from "./capabilityRegistry.js";

/** 每个消费实例单独缓存。只信任提供方实际注册的清单，同名消费方声明不能替换策略。 */
export function createLocalApiResolver(registry: CapabilityRegistry, pluginId: string, consumerScope: LifecycleScope, active: () => boolean) {
  const cache = new WeakMap<CapabilityRegistration, object>();
  return (entry: CapabilityRegistration): unknown => {
    const { capability, value, scope } = entry;
    if (capability.kind !== "local") throw new TypeError("需要本地能力");
    if (!("methods" in capability)) return registry.get(capability);
    const cached = cache.get(entry);
    if (cached) return cached;
    const methods = capability.methods as Record<string, MethodPolicy>;
    const client = Object.create(null);
    for (const [name, { allow }] of Object.entries(methods)) {
      const handler = Reflect.get(value as object, name);
      if (typeof handler !== "function") throw new TypeError(`缺少公开函数 ${capability.id}.${name}`);
      client[name] = (...args: unknown[]) => {
        if (!active() || (scope && scope.state !== "active") || registry.registration(capability) !== entry) {
          throw new LifecycleScopeRevokedError(`插件 ${pluginId} 的 ${capability.id}.${name} 句柄已失效`);
        }
        if (allow && !allow.includes(pluginId)) {
          throw new WebLoomError("permission_denied",
            `插件 ${pluginId} 无权调用 ${capability.id}.${name}，允许的插件为 ${allow.join(", ")}`,
            "validate", { capabilityId: capability.id });
        }
        const result = Reflect.apply(handler, value, args);
        if (boundEvents.has(value as object) && typeof result === "function") {
          const release = consumerScope.onRevoke(() => result());
          return () => { release(); result(); };
        }
        return result;
      };
    }
    cache.set(entry, Object.freeze(client));
    return client;
  };
}
