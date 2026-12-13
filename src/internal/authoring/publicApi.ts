import type { MethodPolicy, PluginContract, PublicApi, PublicPort } from "../../public/api.js";
import { capabilityDescriptor, capabilityKey } from "../../public/capability.js";

function identifier(value: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) throw new TypeError("需要非空且无首尾空格的标识");
  return value;
}

/** 定义本地函数清单。复制白名单，避免注册后被调用方改写。 */
export function defineApi<T extends object>(options: Omit<PublicApi<T>, "kind">): PublicApi<T> {
  const methods = Object.entries<MethodPolicy>(options.methods).map(([name, { allow }]) => {
    identifier(name);
    if (allow === undefined) return [name, Object.freeze({})];
    if (!Array.isArray(allow) || !allow.length) throw new TypeError(`${name}.allow 需要至少一个插件 ID`);
    return [name, Object.freeze({ allow: Object.freeze(allow.map(identifier)) })];
  });
  if (!methods.length) throw new TypeError("公开 API 至少需要一个函数");
  return Object.freeze({
    kind: "local", id: identifier(options.id), version: identifier(options.version),
    methods: Object.freeze(Object.fromEntries(methods)),
  }) as PublicApi<T>;
}

/** 声明资源、事件或界面的类型与用途，不加载实现。 */
export function definePort<T>(id: string, description: string): PublicPort<T> {
  return Object.freeze({ id: identifier(id), description: identifier(description) });
}

/** 形成可直接传给 definePlugin 的公开声明。 */
export function definePluginContract<const C extends PluginContract>(contract: C): C {
  identifier(contract.id);
  if (!Array.isArray(contract.provides) || !Array.isArray(contract.dependencies)) throw new TypeError("插件必须声明 provides 和 dependencies 数组");
  if (contract.unitId !== undefined) identifier(contract.unitId);
  for (const dependency of contract.dependencies) {
    const cap = dependency.capability;
    if (cap.kind !== "local" && cap.allow && !cap.allow.includes(contract.id)) throw new TypeError(`插件 ${contract.id} 无权依赖 ${cap.id}`);
    if ("methods" in dependency) {
      const { capability, methods } = dependency;
      if (!Array.isArray(methods) || !("methods" in capability)) throw new TypeError("函数依赖需要公开 API");
      const policies = capability.methods as Record<string, MethodPolicy>;
      for (const name of methods) {
        if (typeof name !== "string" || !Object.hasOwn(policies, name)) throw new TypeError(`未知公开函数 ${capability.id}.${name}`);
        const allow = policies[name]?.allow;
        if (allow && !allow.includes(contract.id)) throw new TypeError(`插件 ${contract.id} 无权依赖 ${capability.id}.${name}，允许的插件为 ${allow.join(", ")}`);
      }
    }
  }
  const provided = new Set<string>();
  for (const capability of contract.provides) {
    const key = capabilityKey(capability);
    if (provided.has(key)) throw new TypeError(`重复提供能力 ${capability.id}`);
    provided.add(key);
  }
  for (const ports of [contract.resources, contract.events, contract.views]) {
    const ids = new Set<string>();
    for (const port of ports ?? []) {
      identifier(port.description);
      if (ids.has(identifier(port.id))) throw new TypeError(`重复公开标识 ${port.id}`);
      ids.add(port.id);
    }
  }
  return Object.freeze(contract);
}

/** 只投影公开事实。不会读取 setup、服务对象、解析器或私有能力。 */
export function describePlugin(contract: PluginContract) {
  return {
    id: contract.id, unitId: contract.unitId ?? contract.id,
    provides: contract.provides.map(cap => ({
      ...capabilityDescriptor(cap),
      ...(cap.kind !== "local" && cap.allow ? { allow: cap.allow } : {}),
      ...(cap.kind === "local" && "methods" in cap ? { methods: cap.methods as Record<string, MethodPolicy> } : {}),
    })),
    dependencies: contract.dependencies.map(({ capability, ...metadata }) => ({
      ...metadata, capability: capabilityDescriptor(capability),
    })),
    permissions: contract.permissions ?? [],
    resources: contract.resources ?? [], events: contract.events ?? [], views: contract.views ?? [],
  };
}


/** 在原有依赖条目上记录实际调用的函数，供装配前审查。 */
export function apiDependency<T extends object>(capability: PublicApi<T>, ...methods: readonly (keyof T & string)[]) {
  if (!methods.length) throw new TypeError("函数依赖需要列出使用的方法");
  return { capability, methods: Object.freeze(methods) } as const;
}
