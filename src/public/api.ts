import type { Capability, CapabilityDependency, LocalCapability } from "./capability.js";

/** 单个公开函数的调用范围。省略 allow 时，所有已声明该依赖的插件均可调用。 */
export interface MethodPolicy {
  /** 提供方指定的插件 ID 白名单，不接受运行单元或实例作为身份凭据。 */
  readonly allow?: readonly string[];
}

/** 每个函数必须在公开清单中出现。实现对象中额外的成员不会被发布。 */
export interface PublicApi<T extends object> extends LocalCapability<T> {
  readonly methods: { readonly [K in keyof T]-?: K extends string
    ? T[K] extends (...args: never[]) => unknown ? MethodPolicy : never
    : never };
}

/** 公开的资源、事件或界面。类型参数分别描述数据、事件载荷或界面参数。 */
export interface PublicPort<T> {
  /** 宿主注册时使用的稳定标识。 */
  readonly id: string;
  /** 面向调用者的中文说明。 */
  readonly description: string;
  /** 仅用于类型推导，不携带数据或实现。 */
  readonly __type?: T;
}

/** 单个运行单元的公开声明。与 definePlugin 共用 provides 和 dependencies。 */
export interface PluginContract {
  /** 插件标识。 */
  readonly id: string;
  /** 同一插件的多个运行单元使用不同标识。 */
  readonly unitId?: string;
  /** 本单元提供的能力，包括本地 API、RPC 和流。 */
  readonly provides: readonly Capability[];
  /** 本单元消费的能力，保留来源、可选性及原因。 */
  readonly dependencies: readonly CapabilityDependency[];
  /** 运行单元需要的宿主权限。 */
  readonly permissions?: readonly string[];
  /** 对外可观察的资源。 */
  readonly resources?: readonly PublicPort<unknown>[];
  /** 对外通知的事件。 */
  readonly events?: readonly PublicPort<unknown>[];
  /** 对外可用的界面。 */
  readonly views?: readonly PublicPort<unknown>[];
}
