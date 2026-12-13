import { boundEvents } from "../host/eventSource.js";
import type { PluginContract, PublicPort } from "../../public/api.js";
import type { RemoteCapability, Capability, LocalCapability, RpcCapability, RpcHandler, StreamCapability, StreamHandler } from "../../public/capability.js";
import type { RuntimeKind } from "../../public/lifecycle.js";
import type { PluginContext } from "../../public/plugin.js";
import { RESOURCE_REGISTRY, type ResourceDefinition } from "../../public/resource.js";
import { capabilityKey } from "../../public/capability.js";
import { definePlugin } from "./definePlugin.js";
import { defineApi, definePluginContract } from "./publicApi.js";

/** 事件和视图使用普通本地能力，沿用依赖校验和实例失效机制。 */
export function eventApi<T>(port: PublicPort<T>) {
  return defineApi<{ subscribe(listener: (value: T) => void): () => void }>({
    id: "event." + port.id, version: "1", methods: { subscribe: {} },
  });
}

export function viewApi<T>(port: PublicPort<T>) {
  return defineApi<{ render(props: T): unknown }>({
    id: "view." + port.id, version: "1", methods: { render: {} },
  });
}

type Implementation<C> = C extends LocalCapability<infer S> ? S
  : C extends RpcCapability<infer I, infer O> ? RpcHandler<RpcCapability<I, O>>
  : C extends StreamCapability<infer I, infer O> ? StreamHandler<StreamCapability<I, O>>
  : never;

type Binding = {
  readonly kind: "api" | "resource" | "event" | "view";
  readonly target: Capability | PublicPort<unknown>;
  readonly value: unknown;
};

/** 将实际服务或处理函数绑定到公开契约。 */
export function bindApi<C extends Capability>(target: C, value: Implementation<NoInfer<C>>): Binding {
  return { kind: "api", target, value };
}

/** 资源标识取自公开声明，注册表负责绑定真实实例。 */
export function bindResource<T>(target: PublicPort<T>, value: Omit<ResourceDefinition<NoInfer<T>>, "id">): Binding {
  return { kind: "resource", target, value };
}

/** 一个事件源只绑定一次，撤销时解除订阅。 */
export function bindEvent<T>(target: PublicPort<T>, value: (emit: (data: NoInfer<T>) => void) => () => void): Binding {
  return { kind: "event", target, value };
}

/** 渲染回调只接收公开参数，组件实现留在插件内部。 */
export function bindView<T>(target: PublicPort<T>, value: (props: NoInfer<T>) => unknown): Binding {
  return { kind: "view", target, value };
}

type PluginImplementationContext<C extends PluginContract> =
  Omit<PluginContext<C["provides"], C["dependencies"]>, "provide" | "handle">;
export type PluginImplementation<C extends PluginContract> = (
  ctx: PluginImplementationContext<C>
) => readonly Binding[] | Promise<readonly Binding[]>;

/** 先核对所有绑定，再安装到当前实例，拒绝多余、重复或缺失的实现。 */
export function assemblePlugin<C extends PluginContract>(
  contract: C, runtime: RuntimeKind, setup: PluginImplementation<C>,
  privateProvides: readonly RemoteCapability[] = [],
) {
  definePluginContract(contract);
  const { resources = [], events = [], views = [] } = contract;
  if (runtime === "shared-worker" && views.length) throw new TypeError("Worker 不能提供界面");
  const provides = [...contract.provides, ...events.map(eventApi), ...views.map(viewApi)];
  const keys = new Set<string>();
  for (const cap of [...provides, ...privateProvides]) {
    if (keys.has(capabilityKey(cap))) throw new TypeError(`重复绑定能力 ${cap.id}`);
    keys.add(capabilityKey(cap));
  }
  const dependencies = [...contract.dependencies];
  if (resources.length && !dependencies.some(d => d.capability.id === RESOURCE_REGISTRY.id)) {
    dependencies.push({ capability: RESOURCE_REGISTRY });
  }
  return definePlugin({
    id: contract.id, unitId: contract.unitId, runtime, provides, dependencies, privateProvides, permissions: contract.permissions,
    async setup(ctx) {
      const { provide: _provide, handle: _handle, ...context } = ctx;
      const bindings = await setup(context as PluginImplementationContext<C>);
      ctx.scope.assertActive();
      if (!Array.isArray(bindings as unknown)) throw new TypeError(`${contract.id} 的 setup 必须返回绑定数组`);
      const remaining = {
        api: new Set<Binding["target"]>(contract.provides),
        resource: new Set<Binding["target"]>(resources),
        event: new Set<Binding["target"]>(events),
        view: new Set<Binding["target"]>(views),
      };
      for (const { kind, target, value } of bindings) {
        if (!remaining[kind].delete(target)) throw new TypeError(`${contract.id} 未声明或重复绑定 ${kind} ${target.id}`);
        if (kind === "resource") {
          const definition = value as Partial<ResourceDefinition<unknown>>;
          if (typeof definition?.key !== "function" || typeof definition.load !== "function" ||
              !definition.scope || !["immediate", "microtask"].includes(definition.invalidation ?? "")) {
            throw new TypeError(`${target.id} 资源定义不完整`);
          }
        }
        if ((kind === "view" || kind === "event" || (kind === "api" && "kind" in target && target.kind !== "local")) && typeof value !== "function") {
          throw new TypeError(`${target.id} 需要函数实现`);
        }
      }
      for (const group of Object.values(remaining)) {
        for (const target of group) throw new TypeError(`${contract.id} 缺少实现 ${target.id}`);
      }
      for (const { kind, target, value } of bindings) {
        if (kind === "api") {
          const cap = target as Capability;
          if (cap.kind === "local") ctx.provide(cap, value);
          else ctx.handle(cap, value as never);
        } else if (kind === "resource") {
          ctx.capability(RESOURCE_REGISTRY).register({ ...value as ResourceDefinition<unknown>, id: target.id });
        } else if (kind === "view") {
          ctx.provide(viewApi(target as PublicPort<unknown>), { render: value as (props: unknown) => unknown });
        } else {
          const listeners = new Set<(data: unknown) => void>();
          const subscribe = value as (emit: (data: unknown) => void) => () => void;
          const stop = subscribe(data => {
            for (const listener of [...listeners]) {
              try { listener(data); }
              catch (error) { console.error(`事件 ${target.id} 的订阅回调失败`, error); }
            }
          });
          if (typeof stop !== "function") throw new TypeError(`${target.id} 事件源缺少清理函数`);
          ctx.scope.onRevoke(() => { listeners.clear(); stop(); });
          const service = {
            subscribe(listener: (data: unknown) => void) {
              const notify = (data: unknown) => listener(data);
              listeners.add(notify);
              return () => { listeners.delete(notify); };
            },
          };
          boundEvents.add(service);
          ctx.provide(eventApi(target as PublicPort<unknown>), service);
        }
      }
    },
  });
}
