import { createElement, useCallback, useSyncExternalStore, type ComponentType } from "react";
import type { ViewModel } from "../../public/viewModel.js";
import type { PublicPort } from "../../public/api.js";
import type { PluginConsumer } from "../../public/consumer.js";
import { bindView } from "../authoring/assembly.js";
import { PluginConsumerProvider, usePluginConsumer } from "./PluginConsumerProvider.js";

/** 在已签发的插件边界内装配视图。每次挂载独享 Hook 状态，实例切换时清空旧草稿。 */
export function definePluginView<Props extends object, VM>(options: {
  /** 页面逻辑，异步清理和订阅使用 React 的 effect 清理机制。 */
  readonly useViewModel: (props: Props) => VM;
  /** 纯视图只接收数据与命令。 */
  readonly View: ComponentType<{ vm: VM }>;
}) {
  const { View, useViewModel } = options;
  function Mounted({ input }: { input: Props }) {
    const vm = useViewModel(input);
    return <View vm={vm} />;
  }
  return function PluginView(props: Props) {
    const consumer = usePluginConsumer();
    return <Mounted key={consumer.instanceId} input={props} />;
  };
}

/** 任意独立 TypeScript 模型均可接入，保留模型方法的 this。 */
export function useViewModelSnapshot<T>(model: ViewModel<T>): T {
  const subscribe = useCallback((notify: () => void) => model.subscribe(notify), [model]);
  const read = useCallback(() => model.getSnapshot(), [model]);
  return useSyncExternalStore(subscribe, read, read);
}

/** 对外渲染时仍使用提供方身份，不能继承调用插件的 consumer。 */
export function bindReactView<Props extends object>(port: PublicPort<Props>, consumer: PluginConsumer, View: ComponentType<NoInfer<Props>>) {
  return bindView(port, props => (
    <PluginConsumerProvider consumer={consumer}>{createElement(View, props)}</PluginConsumerProvider>
  ));
}
