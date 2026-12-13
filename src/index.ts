// WebLoom v4 核心公共入口；不加载 React、Host 装配细节或 Runtime wire。

export * from "./public/capability.js";
export * from "./public/plugin.js";
export * from "./public/lifecycle.js";
export * from "./public/messageBus.js";
export * from "./public/resource.js";
export type { PluginConsumer, PluginConsumerStatus, AvailableConsumerCapability } from "./public/consumer.js";

export { defineCapability } from "./public/capability.js";
export { definePlugin } from "./internal/authoring/definePlugin.js";
export type { DefinePluginOptions } from "./internal/authoring/definePlugin.js";
export type { RuntimePluginDefinition } from "./internal/runtime/pluginDefinitions.js";

export { createWindowApp } from "./internal/runtime/windowRuntime.js";
export type { CreateWindowAppOptions } from "./internal/runtime/windowRuntime.js";
export { connectSharedWorker } from "./internal/runtime/connectSharedWorker.js";
export type { ConnectSharedWorkerOptions, SharedWorkerLike } from "./internal/runtime/connectSharedWorker.js";
export { createRuntimeTrafficBudget } from "./internal/runtime/trafficBudget.js";
export type { RuntimeTrafficBudget } from "./internal/runtime/trafficBudget.js";
export { startSharedWorkerApp } from "./internal/runtime/sharedWorkerHost.js";
export type { ActivePeerSnapshot, StartSharedWorkerAppOptions, SharedWorkerApp, PeerController, PeerExposureOptions, PeerLifecycleEvent } from "./internal/runtime/sharedWorkerHost.js";
export type { AppLike, WindowApp, RuntimeHandle, RuntimeStatusSnapshot, RuntimeStatusListener } from "./internal/runtime/runtimeTypes.js";
export { RuntimeInitializationError, RuntimeUnavailableError } from "./internal/runtime/runtimeTypes.js";

export { createMessageBus } from "./internal/messaging/messageBus.js";
export { createLifecycleScope, createResourceScope } from "./internal/lifecycle/resourceScope.js";

export { defineDaemonBridge, daemonRpcBinding } from "./internal/runtime/daemonPlugin.js";
export type { DaemonTransport, DaemonRpcBinding } from "./internal/runtime/daemonPlugin.js";

export type { PublicApi, PublicPort, PluginContract, MethodPolicy } from "./public/api.js";
export { defineApi, apiDependency, definePort, definePluginContract, describePlugin } from "./internal/authoring/publicApi.js";
export { assemblePlugin, bindApi, bindEvent, bindResource, bindView, eventApi, viewApi, type PluginImplementation } from "./internal/authoring/assembly.js";
export type { ViewModel } from "./public/viewModel.js";
export { createViewModel } from "./internal/authoring/viewModel.js";
