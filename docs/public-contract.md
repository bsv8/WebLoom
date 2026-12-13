# 公开契约与自动装配

应用选择插件，插件维护公开行为和内部实现，WebLoom 生成启动代码。审查一个插件时从它自己的 public 目录进入。框架自身的契约在 src/public，运行时、传输和装配实现在 src/internal。

## 应用配置

工作区根目录的 `webloom.json` 只接受应用标识、插件目录列表和可选的构建目标。路径相对于配置文件。

```json
{
  "id": "notes-app",
  "plugins": ["plugins/notes"],
  "target": "vite"
}
```

每个插件也有一份 `webloom.json`。以下是最小的 Window 插件。

```json
{
  "id": "notes",
  "window": {
    "contract": "public/index.ts",
    "setup": "internal/setup.ts"
  }
}
```

同一个插件可同时配置 window 和 worker。每个环境选择一对契约与实现入口，使用同一个插件 ID。可在契约里用 unitId 区分单元。每个环境最多一个单元，Worker 构建图不引用页面实现。没有某类接口时省略相应文件。

| 公开文件 | 审查内容 |
| --- | --- |
| api.ts、types.ts | 签名、公开数据、单位、错误、副作用、特殊白名单 |
| dependencies.ts | 能力来源、使用的方法、依赖原因、是否可选 |
| resources.ts | 可观察数据和失效语义 |
| events.ts | 事件载荷和触发时机 |
| views.ts | 界面输入和回调 |
| index.ts | 归集本单元契约，默认导出 definePluginContract 的结果 |

## 一份声明，一组绑定

`plugins/notes/public/index.ts` 可以先集中写，再按职责拆分。生成器在 Node 中加载公开声明以生成目录，公开模块应无业务副作用，不访问浏览器、不导入内部模块、不读取秘密。

```ts
import { defineApi, definePluginContract, definePort } from "webloom-framework";

interface Notes {
  /** 取当前标题。 */
  read(): string;
  /** 修改标题，返回旧值并通知订阅者。 */
  rename(next: string): string;
}

export const notes = defineApi<Notes>({
  id: "notes.service", version: "1",
  methods: { read: {}, rename: { allow: ["editor"] } },
});
export const title = definePort<string>("notes.title", "当前标题");
export const changed = definePort<string>("notes.changed", "标题已更新");
export const preview = definePort<{ title: string }>("notes.preview", "标题预览");

export default definePluginContract({
  id: "notes", provides: [notes], dependencies: [],
  resources: [title], events: [changed], views: [preview],
});
```

`plugins/notes/internal/setup.ts` 只默认导出实现函数。其参数可访问已声明的依赖、Scope 和消费实例。公开服务由框架统一登记。绑定必须引用同一份声明对象，不能重新构造同名对象。

```ts
import { bindApi, bindResource, bindEvent, bindView, type PluginImplementation } from "webloom-framework";
import contract, { notes, title, changed, preview } from "../public/index.js";

const setup: PluginImplementation<typeof contract> = () => {
  let current = "";
  const listeners = new Set<(value: string) => void>();
  function subscribe(listener: (value: string) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  return [
    bindApi(notes, {
      read: () => current,
      rename(next) {
        const old = current;
        current = next;
        for (const notify of listeners) notify(next);
        return old;
      },
    }),
    bindResource(title, {
      scope: "global", key: () => [title.id], invalidation: "immediate",
      load: async () => current,
      subscribe: (_args, _ctx, invalidate) => subscribe(invalidate),
    }),
    bindEvent(changed, subscribe),
    bindView(preview, props => props.title),
  ];
};
export default setup;
```

- 消费方在 dependencies 中用 `apiDependency(notes, "read")` 列出方法，通过 `ctx.capability(notes).read()` 调用。提供方省略 allow 时，已声明依赖的插件可用。空名单无效。普通内部函数留在实现内。
- 资源由实例拥有的注册表管理。框架自动补入注册表依赖，撤销后清理。读取遵循既有资源缓存和宿主访问策略，声明不会授予其他插件读取私有 loader 的能力。
- 通过 `{ capability: eventApi(changed) }` 或 `{ capability: viewApi(preview) }` 声明本地依赖。消费方分别调用 `ctx.capability(eventApi(changed)).subscribe(listener)` 和 `ctx.capability(viewApi(preview)).render(props)`。事件源返回清理函数，提供方和订阅方撤销时各自解除绑定。
- 事件和 View 在所属环境登记。跨端通知使用显式 Stream。Worker 不能声明 View。界面路由、菜单和产品交互依旧属于对应插件。
- 公开能力、资源、事件和界面的遗漏、多余、重复绑定由实例启动阶段拒绝。启动失败按既有 Host 语义反映在单元状态中。静态检查不会执行 setup。

## RPC、Stream 和私有入口

在插件配置的 worker 或 window 项增加 `"expose": ["notes.read"]`，只允许明确列出的 RPC、Stream 通过连接暴露。暴露名单按能力 ID 匹配，要求同一单元中唯一。调用方身份由框架从消费 Scope 取实例号，接收方从当前连接的存活单元中核对插件 ID。公开函数白名单与私有能力票据分别检查。RPC 返回与流交付时继续校验，业务参数不能指定调用者。

```ts
import { defineCapability } from "webloom-framework";

const text = {
  parse(value: unknown): string {
    if (typeof value !== "string") throw new TypeError("需要文本");
    return value;
  },
};
export const read = defineCapability({
  kind: "rpc", id: "notes.read", version: "1",
  request: text, response: text, allow: ["editor"],
});
export const updates = defineCapability({
  kind: "stream", id: "notes.updates", version: "1",
  request: text, item: text, allow: ["editor"],
});
```

把上述能力加入 provides，用 bindApi 绑定 RPC 处理函数或返回异步迭代器的 Stream 处理函数。页面依赖 Worker 使用 `{ capability: read, sourceRuntime: "shared-worker" }`。Worker 回调当前页面使用 `{ capability: callback, source: "peer" }` 并从当前调用的 `call.peer` 获取。首次快照到达前必需依赖可处于等待状态。可选依赖通过 consumer.subscribe 观察就绪与撤销。

需要同插件 Window 调用 Worker 私有入口时，插件级 `privateWorker` 可指向 internal 下的共享声明模块，默认导出只读的 `{ capability, grantId }` 数组。由产品已有的私有授权配置提供非空票据，禁止写入公开契约、目录或版本库。生成器只导入该模块并绑定所属 Window 单元身份。Worker 通过 ctx.handlePrivate 实现，页面通过 ctx.privateCapability 获取。不要把私有能力加入公开 provides 或 expose。

## 生成、检查与启动

```sh
pnpm exec webloom generate
pnpm exec webloom check
```

在应用根目录执行。generated 是框架专用目录，包含 window.ts、可选的 worker.ts 和 catalog.json。应用只从 generated/window.js 导入 start 并执行 `const dispose = await start()`，退出时 `await dispose()`。Vite 使用 sharedworker&url 产出 Worker，应用需加载 vite/client 类型。默认 esm 目标要求将两个入口分别编译到同一目录的 window.js 和 worker.js。生成器当前支持一个 Window 和一个 SharedWorker。高级多槽位装配仍由底层 API 提供。

在构建前执行 check，禁止应用另写装配代码。check 只读比对生成内容，检查公开模块依赖方向、跨插件引用、启动器导入、插件入口导出、依赖拓扑、白名单和显式暴露。对于直接命名导入的能力，可检查常见的 capability 调用和局部变量方法访问。动态转交对象、任意别名和运行期生成代码无法靠静态扫描穷举。拒绝不可解析的动态模块路径。运行时保留真实实例检查。整个机制面向可信内部项目，不负责隔离恶意同进程代码。

catalog.json 只记录可序列化契约。参数与返回值以 TypeScript 公开类型为准。更改公开契约后重新生成并审查差异。使用生产包时从项目的 pnpm 脚本调用检查，应用不能修改框架模板。

## 已有宿主的受控装配

已有宿主需要自己管理身份、启动时机、跨标签页连接和私有票据时，应用配置可选 `"target": "host"`。它沿用相同的插件清单、公开声明、依赖图和生成物比对。宿主内建的本地服务按运行环境显式列出，例如 `"hostCapabilities": { "window": [{ "kind": "local", "id": "i18n", "version": "1" }] }`。内建能力不得覆盖插件提供方。跨环境授权和私有票据由宿主负责，此目标不接受 `expose` 和 `privateWorker`。

每个 internal 入口只默认导出一个工厂。Window 工厂无参数，Worker 工厂接收一个本插件的宿主输入对象。返回值包含 manifest 和 setup，建议由 `assemblePlugin` 创建。生成的 Window 模块导出 `createPlugins()`，Worker 模块导出 `createPlugins(inputs)`，inputs 按插件 ID 分组。只有生成器直接导入这些入口。工厂返回时核对公开单元、能力、依赖来源、可选性、权限及受限能力的对象身份。生成的数组被冻结，宿主将其交给本运行环境唯一的 Host。

此目标信任宿主启动代码。检查范围包括插件间的 public 引用边界、公开模块载入图、实现入口、依赖和调用限制。插件可使用工作区包和同包共享模块。宿主提供的函数参数、共享模块内部及动态分发仍需产品侧审查。普通应用使用默认或 Vite 目标，由框架直接启动。

## React 与独立 ViewModel

使用 webloom-framework/react 的 definePluginView 组合 useViewModel 与纯 View。通过 `bindReactView(preview, ctx.consumer, Component)` 对外提供组件，渲染使用提供方身份。组件内部声明交互，纯 View 只读取 vm。不同插件实例不复用草稿。

独立 TypeScript 模型只实现 ViewModel<T> 的 getSnapshot 和 subscribe。createViewModel(initial, connect) 在首个订阅时启动，最后一个订阅释放时清理，旧连接的迟到更新无效。在 React 中用 useViewModelSnapshot(model) 读取，模型按页面实例稳定持有。无需引入独立响应式引擎。
