// 无领域含义的测试辅助入口。

export * from "./internal/host/createPluginHost.js";
export * from "./internal/host/runtimeUnitImplementationRegistry.js";
export * from "./internal/lifecycle/resourceScope.js";
export * from "./internal/messaging/messageBus.js";
export * from "./internal/host/capabilityRegistry.js";
export * from "./internal/transport/serviceBridge.js";
export * from "./internal/transport/messagePortServiceTransport.js";
export { createResourceRegistry } from "./internal/resources/resourceRegistry.js";
export { createResourceStore } from "./internal/resources/resourceStore.js";
export * from "./internal/testing/fakes.js";
export { connectSharedWorkerForTesting } from "./internal/runtime/connectSharedWorker.js";
export { startSharedWorkerAppForTesting } from "./internal/runtime/sharedWorkerHost.js";
export type { StartSharedWorkerAppForTestingOptions, SharedWorkerScopeLike } from "./internal/runtime/sharedWorkerHost.js";
export type { SharedWorkerFactory } from "./internal/runtime/connectSharedWorker.js";
