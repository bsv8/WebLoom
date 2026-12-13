import type { Capability, CapabilityBridge } from "../../public/capability.js";
import { WebLoomError } from "../../public/lifecycle.js";

/** 同端只信 Host 创建的消费 Scope，不能由调用参数声明插件身份。 */
export function assertCaller(capability: Capability, pluginId?: string) {
  if (capability.kind !== "local" && capability.allow && (!pluginId || !capability.allow.includes(pluginId))) {
    throw new WebLoomError("permission_denied", `插件 ${pluginId ?? "未绑定"} 无权调用 ${capability.id}，允许 ${capability.allow.join(", ")}`, "dispatch", { capabilityId: capability.id });
  }
}

/** 跨端只在当前连接的存活单元中解析框架附加的实例号。每次复核均重新读取快照。 */
export function admittedCaller(capability: Capability, bridge: CapabilityBridge, instanceId?: string) {
  if (capability.kind === "local" || !capability.allow || !instanceId) return undefined;
  const unit = bridge.remoteUnits?.().find(item => item.instanceId === instanceId);
  return unit && (unit.state === "enabled" || unit.state === "starting") && capability.allow.includes(unit.pluginId)
    ? instanceId : undefined;
}
