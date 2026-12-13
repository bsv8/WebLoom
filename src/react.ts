// React 绑定子入口；核心入口不会加载 React。

export * from "./internal/react/PluginHostProvider.js";
// 插件实例消费边界只公开 Provider、三个 hooks 和 Props 类型；内部 context、
// usePluginConsumer 与 useIsInsidePluginBoundary 属于防误用实现细节，
// 不作为公共 API 扩散到下游。
export { PluginConsumerProvider, type PluginConsumerProviderProps } from "./internal/react/PluginConsumerProvider.js";
export { usePluginCapability, useOptionalPluginCapability, useHasPluginCapability } from "./internal/react/usePluginCapability.js";
export * from "./internal/react/useCapability.js";
export * from "./internal/react/useRegistry.js";
export * from "./internal/react/usePluginRuntime.js";
export * from "./internal/react/useResource.js";
export * from "./internal/react/useResourceSelector.js";
export * from "./internal/react/renderCounter.js";
export { definePluginView, useViewModelSnapshot, bindReactView } from "./internal/react/definePluginView.js";
