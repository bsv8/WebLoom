#!/usr/bin/env node
// 只接受声明式 JSON。框架持有两端入口模板，业务插件不能插入装配回调。
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { build } from "esbuild";
import ts from "typescript";
import { validatePluginGraph } from "../dist/advanced.js";
import { assemblePlugin, describePlugin, definePluginContract, capabilityKey, eventApi, viewApi, RESOURCE_REGISTRY } from "../dist/index.js";

const root = realpathSync(process.cwd());
const output = join(root, "generated");
const read = file => readFileSync(file, "utf8");
const inside = (dir, file) => file === dir || file.startsWith(dir + sep);
const local = file => relative(root, file).split(sep).join("/");
const quote = JSON.stringify;
const fail = message => { throw new Error(message); };
const json = (dir, keys) => {
  const config = JSON.parse(read(join(dir, "webloom.json")));
  if (!config || Array.isArray(config) || typeof config !== "object") fail("配置需要 JSON 对象");
  for (const key of Object.keys(config)) if (!keys.includes(key)) fail("未知装配字段 " + key);
  if (typeof config.id !== "string" || !config.id.trim()) fail("缺少 id");
  return config;
};
const fileAt = (dir, name, category) => {
  if (typeof name !== "string" || !name || name.includes("\\")) fail("无效路径 " + name);
  const file = realpathSync(resolve(dir, name));
  if (!inside(category, file) || file === category) fail("越界路径 " + name);
  return file;
};

function collect() {
  const app = json(root, ["id", "plugins", "target", "hostCapabilities"]);
  if (!Array.isArray(app.plugins) || !app.plugins.length) fail("plugins 需要插件目录列表");
  if (app.target !== undefined && !["esm", "vite", "host"].includes(app.target)) fail("target 只支持 esm、vite 或 host");
  if (app.hostCapabilities !== undefined) {
    if (app.target !== "host" || !app.hostCapabilities || typeof app.hostCapabilities !== "object" || Array.isArray(app.hostCapabilities)) fail("只有 host 目标可声明宿主能力");
    for (const [side, caps] of Object.entries(app.hostCapabilities)) {
      if (!["window", "worker"].includes(side) || !Array.isArray(caps)) fail("宿主能力需要按 window / worker 分组");
      for (const cap of caps) {
        if (cap?.kind !== "local" || ![cap.id,cap.version].every(x=>typeof x === "string" && x.trim()) || Object.keys(cap).length !== 3) fail("宿主能力只接受本地能力的 kind、id、version");
      }
    }
  }
  const plugins = [], units = [];
  for (const name of app.plugins) {
    const dir = fileAt(root, name, root);
    const config = json(dir, ["id", "window", "worker", "privateWorker"]);
    if (inside(output, dir) || plugins.some(p => p.id === config.id || inside(p.dir, dir) || inside(dir, p.dir))) fail("重复或重叠插件 " + name);
    const pkg = existsSync(join(dir, "package.json")) ? JSON.parse(read(join(dir, "package.json"))).name : undefined;
    const packageRoot = app.target === "host" && ts.findConfigFile(dir, ts.sys.fileExists, "package.json");
    const owner = { id: config.id, dir, pkg, publicDir: join(dir, "public"),
      shared: packageRoot && inside(root, packageRoot) && dirname(packageRoot) !== root ? dirname(packageRoot) : undefined };
    if (config.privateWorker !== undefined) {
      if (app.target === "host") fail("host 的私有票据由宿主管理");
      if (!config.window || !config.worker) fail("私有 Worker 入口需要同插件的 Window 单元");
      owner.privateModule = fileAt(dir, config.privateWorker, join(dir, "internal"));
    }
    plugins.push(owner);
    if (!config.window && !config.worker) fail(name + " 未声明运行单元");
    for (const side of ["window", "worker"]) {
      const entry = config[side];
      if (entry === undefined) continue;
      if (!entry || Object.keys(entry).some(k => !["contract", "setup", "expose"].includes(k))) fail(name + " 运行单元配置错误");
      const contract = fileAt(dir, entry.contract, owner.publicDir);
      const setup = fileAt(dir, entry.setup, join(dir, "internal"));
      const expose = entry.expose ?? [];
      if (app.target === "host" && entry.expose !== undefined) fail("host 目标由宿主管理对外暴露");
      if (!Array.isArray(expose) || new Set(expose).size !== expose.length || expose.some(id => typeof id !== "string")) fail(name + " 暴露名单错误");
      units.push({ owner, side, contract, setup, expose, runtime: side === "window" ? "window-main" : "shared-worker" });
    }
  }
  return { app, plugins, units };
}

function checkImports(plugins, units, host) {
  const config = ts.findConfigFile(root, ts.sys.fileExists);
  const options = config ? ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, dirname(config)).options : {};
  options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;
  const ownerOf = file => plugins.find(p => inside(p.dir, file));
  const cache = ts.createModuleResolutionCache(root, s => s, options);
  const modules = new Map();
  const entrypoints = new Set(units.map(u => u.setup));
  const restricted = new Set(["startSharedWorkerApp", "createWindowApp", "connectSharedWorker", "assemblePlugin", "definePlugin"]);
  function scan(file) {
    const owner = ownerOf(file);
    const isPublic = owner && inside(owner.publicDir, file);
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const reject = (node, reason) => fail(local(file) + ":" + (1 + source.getLineAndCharacterOfPosition(node.getStart()).line) + " " + reason);
    if (source.parseDiagnostics.length) reject(source, "无法解析源码，请先修复语法错误");
    let defaults = 0;
    const edges = [], imported = new Map(), reads = [];
    modules.set(file, { edges, reads });
    function check(node, spec) {
      if (host && !owner && (!spec || !ts.isStringLiteralLike(spec))) return;
      if (!spec || !ts.isStringLiteralLike(spec)) reject(node, "动态模块路径不能验证");
      const id = spec.text;
      // 已有 Host 管理运行环境和私有授权。宿主不能导入单元工厂，插件不能自行创建 Host。
      if (host && !owner) {
        if (!id.startsWith("node:")) {
          const resolved = ts.resolveModuleName(id, file, options, ts.sys, cache).resolvedModule;
          if (resolved && entrypoints.has(realpathSync(resolved.resolvedFileName))) reject(node, "只有生成器可以导入插件装配入口");
        }
        return;
      }
      if (!owner && id.startsWith(".") && ["window.ts","window.js","window"].some(name => resolve(dirname(file),id) === join(output,name))) return;
      if (host && id === "webloom-framework/advanced" && node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.every(x => (x.propertyName ?? x.name).text === "createScopedRegistryView")) return;
      if (id === "webloom-framework/advanced" || id === "webloom-framework/testing") reject(node, "应用不能自行装配 Host");
      if (id === "webloom-framework") {
        const bindings = node.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.some(x => restricted.has((x.propertyName ?? x.name).text) && !(host && (x.propertyName ?? x.name).text === "assemblePlugin" && !isPublic))) reject(node, "只有生成器可导入启动或装配入口");
        return;
      }
      const resolved = ts.resolveModuleName(id, file, options, ts.sys, cache).resolvedModule;
      const target = resolved && realpathSync(resolved.resolvedFileName);
      const pkg = plugins.find(p => p.pkg && (p.pkg === id || id.startsWith(p.pkg + "/")));
      const other = (target && ownerOf(target)) || pkg;
      if (owner && target && other === owner && !inside(owner.publicDir,target)) edges.push(target);
      if (target && other && inside(other.publicDir,target) && ts.isImportDeclaration(node)) {
        const names = node.importClause?.namedBindings;
        if (names && ts.isNamedImports(names)) for (const symbol of names.elements) {
          imported.set(symbol.name.text, { target, name: (symbol.propertyName ?? symbol.name).text });
        }
      }
      if (other && (other !== owner || isPublic) && !(target && inside(other.publicDir, target))) reject(node, "只能引用插件 public：" + id);
      if (owner && target && inside(root, target) && !other && !target.includes(sep+"node_modules"+sep)) {
        const shared = host && !isPublic && owner.shared && inside(owner.shared, target);
        const workspace = host && !id.startsWith(".") && !id.startsWith("/") && resolved.isExternalLibraryImport;
        if (!shared && !workspace) reject(node, "插件不能通过宿主模块连接业务：" + id);
      }
      if (target && inside(output, target) && (owner || target !== join(output,"window.ts"))) reject(node, "只允许宿主启动生成的 Window 入口");
      if (target && entrypoints.has(target)) reject(node, "只有生成器可以导入插件装配入口");
      if (!target && (id.startsWith(".") || id.startsWith("/")) && /\.[cm]?[jt]sx?$/.test(id)) reject(node, "无法解析 " + id);
    }
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) check(node, node.moduleSpecifier);
      if ((!host || owner) && ts.isNewExpression(node) && ["SharedWorker", "window.SharedWorker", "globalThis.SharedWorker"].includes(node.expression.getText(source))) reject(node, "SharedWorker 由生成器创建");
      if (ts.isImportEqualsDeclaration(node)) reject(node, "请使用静态 ESM 导入");
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require")) check(node, node.arguments[0]);
      if (entrypoints.has(file) && node.parent === source) {
        const mods = ts.getModifiers(node) ?? [];
        if (ts.isExportDeclaration(node) || mods.some(m => m.kind === ts.SyntaxKind.ExportKeyword) && !mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) reject(node, "实现入口只允许默认导出 setup");
        if (ts.isExportAssignment(node) || mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) defaults++;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (owner && !isPublic) {
      const variables = new Map();
      function inspect(node) {
        if (ts.isCallExpression(node)) {
          const expression = node.expression;
          const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : expression.getText(source);
          const arg = node.arguments[0];
          if (["capability","optionalCapability","usePluginCapability","useOptionalPluginCapability"].includes(method) && arg && ts.isIdentifier(arg) && imported.has(arg.text)) {
            const read = { ...imported.get(arg.text), file, methods: new Set() };
            reads.push(read);
            if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) variables.set(node.parent.name.text,read);
            if (ts.isPropertyAccessExpression(node.parent)) read.methods.add(node.parent.name.text);
          }
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
          variables.get(node.expression.text)?.methods.add(node.name.text);
        }
        ts.forEachChild(node,inspect);
      }
      inspect(source);
    }
    if (entrypoints.has(file) && defaults !== 1) fail(local(file) + " 需要唯一默认导出");
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (file === output || entry.name.startsWith(".") || ["node_modules","dist","coverage"].includes(entry.name)) continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".d.ts")) scan(file);
    }
  }
  walk(root);
  for (const unit of units) {
    const visited = new Set();
    unit.reads = [];
    function trace(file) {
      if (visited.has(file)) return;
      visited.add(file);
      const mod = modules.get(file);
      if (!mod) return;
      unit.reads.push(...mod.reads);
      mod.edges.forEach(trace);
    }
    trace(unit.setup);
  }
}

// 先检查加载图再读取公开声明。不能通过桶文件或路径别名加载内部实现。
async function catalogFor(units, plugins, app) {
  const reads = units.flatMap(u=>u.reads);
  const refs = reads.map((r,i) => "export {"+r.name+" as r"+i+"} from "+quote(r.target));
  const result = await build({
    stdin: { contents: units.map((u,i) => "export {default as c"+i+"} from "+quote(u.contract)).concat(refs).join(";"), resolveDir: root },
    bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent",
    alias: { "webloom-framework": realpathSync(new URL("../dist/index.js", import.meta.url)) },
  });
  for (const name of Object.keys(result.metafile.inputs)) {
    if (name === "<stdin>") continue;
    const file = realpathSync(resolve(root, name));
    const plugin = plugins.find(p => inside(p.dir, file));
    if (plugin && !inside(plugin.publicDir, file)) fail("公开声明加载了内部模块 " + name);
  }
  const loaded = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
  reads.forEach((r,i) => r.cap = loaded["r"+i]);
  const providers = new Map();
  const resources = new Set();
  const key = (side, cap) => side + "/" + capabilityKey(cap);
  for (const [i,unit] of units.entries()) {
    const c = definePluginContract(loaded["c"+i]);
    if (c.id !== unit.owner.id) fail("插件标识不匹配 " + local(unit.contract));
    if (unit.side === "worker" && c.views?.length) fail("Worker 不允许注册 View");
    for (const resource of c.resources ?? []) {
      const resourceKey = unit.side + "/" + resource.id;
      if (resources.has(resourceKey)) fail("重复资源 " + resource.id);
      resources.add(resourceKey);
    }
    unit.contractValue = c;
    unit.info = describePlugin(c);
    for (const cap of [...c.provides, ...(c.events ?? []).map(p=>eventApi(p)), ...(c.views ?? []).map(p=>viewApi(p))]) {
      const k = key(unit.side,cap);
      if (providers.has(k)) fail("重复能力 " + cap.id);
      providers.set(k, { unit, cap });
    }
    for (const id of unit.expose) {
      if (c.provides.filter(cap => cap.id === id && cap.kind !== "local").length !== 1) fail("暴露项必须对应唯一 RPC 或 Stream：" + id);
    }
  }
  // 复用 Host 的拓扑校验。空绑定仅用于取静态 manifest，绝不启动 setup。
  for (const runtime of ["window-main","shared-worker"]) {
    const manifests = units.filter(u=>u.runtime === runtime).map(u=>assemblePlugin(u.contractValue, runtime, () => []).manifest);
    const side = runtime === "window-main" ? "window" : "worker";
    const builtins = app.hostCapabilities?.[side] ?? [];
    for (const cap of builtins) if (providers.has(key(side, cap))) fail("宿主能力与插件重复 " + cap.id);
    validatePluginGraph(manifests, { runtime, builtinCapabilities:new Set([RESOURCE_REGISTRY, ...builtins]), externalRuntimeDependencies:true });
  }
  for (const unit of units) {
    for (const {file,cap,methods} of unit.reads) {
      if (!cap?.kind || !cap?.id) continue;
      const matches = x => capabilityKey(x) === capabilityKey(cap);
      const dependency = unit.contractValue.dependencies.find(d => matches(d.capability));
      if (!dependency && !unit.contractValue.provides.some(matches)) fail(local(file)+" 未声明依赖 "+cap.id);
      if (cap.kind === "local") for (const name of methods) {
        const policy = providers.get(key(unit.side, cap))?.cap.methods?.[name];
        if (dependency?.methods && !dependency.methods.includes(name)) fail(local(file)+" 未声明函数 "+cap.id+"."+name);
        if (policy?.allow && !policy.allow.includes(unit.info.id)) fail(local(file)+" 无权调用 "+cap.id+"."+name);
      }
    }
    for (const dep of unit.contractValue.dependencies) {
      const cap = dep.capability;
      const side = dep.source === "peer" ? (unit.side === "worker" ? "window" : "worker") :
        dep.sourceRuntime === "shared-worker" ? "worker" : dep.sourceRuntime === "window-main" ? "window" : unit.side;
      if (unit.side === "worker" && side === "window" && dep.source !== "peer") fail("Worker 回调页面必须使用 peer 依赖 " + cap.id);
      const provider = providers.get(key(side,cap));
      if (!provider) {
        if (side === unit.side && app.hostCapabilities?.[side]?.some(b => capabilityKey(b) === capabilityKey(cap))) continue;
        if (dep.optional || key(side, cap) === key(unit.side,RESOURCE_REGISTRY)) continue;
        fail(unit.info.id + " 缺少提供方 " + cap.id);
      }
      if (side !== unit.side && (cap.kind === "local" || !provider.unit.expose.includes(cap.id))) fail("未暴露跨端能力 " + cap.id);
      if (provider.cap.allow && !provider.cap.allow.includes(unit.info.id)) fail(unit.info.id + " 无权调用 " + cap.id);
      for (const name of dep.methods ?? []) {
        const policy = provider.cap.methods?.[name];
        if (!policy || (policy.allow && !policy.allow.includes(unit.info.id))) fail(unit.info.id + " 不可调用 " + cap.id + "." + name);
      }
    }
  }
  return units.map(u => ({...u.info, runtime:u.runtime, expose:u.expose}));
}

// 宿主提供按插件 ID 隔离的输入。生成器固定工厂和单元的对应关系，核对工厂实际返回的公开契约。
function hostEntry(units, side) {
  const worker = side === "worker";
  const runtime = worker ? "shared-worker" : "window-main";
  const code = [
    "// WebLoom 自动生成。只修改公开契约和 webloom.json。",
    'import { assemblePlugin, capabilityKey, type CapabilityDescriptor, type RuntimeUnitDescriptor } from "webloom-framework";',
  ];
  const inputs = [], entries = [];
  for (const [i,u] of units.entries()) {
    if (u.side !== side) continue;
    const spec = file => quote(relative(output,file).split(sep).join("/").replace(/\.tsx?$/, ".js"));
    const id = quote(u.info.id);
    code.push("import factory"+i+" from "+spec(u.setup)+";", "import contract"+i+" from "+spec(u.contract)+";");
    if (worker) inputs.push("  readonly "+id+": Parameters<typeof factory"+i+">[0];");
    const arg = worker ? "inputs["+id+"]" : "";
    entries.push("    checked(factory"+i+"("+arg+"), contract"+i+"),");
  }
  code.push(
    'import type { PluginContract } from "webloom-framework";',
    'type Unit = Pick<RuntimeUnitDescriptor, "id" | "runtime" | "provides" | "dependencies" | "permissions">;',
    'function checked<T extends { capabilities?: readonly CapabilityDescriptor[]; manifest: { id: string; units?: readonly Unit[] }; setup: (...args: never[]) => unknown }>(plugin: T, contract: PluginContract): T {',
    '  const runtime = '+quote(runtime)+';',
    '  const expected = assemblePlugin(contract, runtime, () => []).descriptor;',
    '  const units = plugin.manifest.units?.filter(unit => unit.runtime === runtime);',
    '  const unit = units?.[0];',
    '  const keys = (caps: readonly CapabilityDescriptor[]) => JSON.stringify(caps.map(capabilityKey).sort());',
    '  const deps = (items: NonNullable<Unit["dependencies"]>) => JSON.stringify(items.map(d => JSON.stringify([capabilityKey(d.capability), d.source ?? d.sourceRuntime ?? runtime, !!d.optional])).sort());',
    '  if (plugin.manifest.id !== contract.id || units?.length !== 1 || !unit || unit.id !== (contract.unitId ?? contract.id) || typeof plugin.setup !== "function"',
    '    || keys(unit.provides ?? []) !== keys(expected.provides ?? []) || deps(unit.dependencies ?? []) !== deps(expected.dependencies ?? [])',
    '    || JSON.stringify(unit.permissions ?? []) !== JSON.stringify(contract.permissions ?? [])) throw new Error("装配单元与公开契约不一致 " + contract.id);',
    '  for (const cap of contract.provides) {',
    '    if (!("methods" in cap || "allow" in cap)) continue;',
    '    const actual = (plugin.capabilities ?? unit.provides)?.find(c => capabilityKey(c) === capabilityKey(cap));',
    '    if (actual !== cap) throw new Error("受限能力必须使用公开契约原对象 " + cap.id);',
    '  }',
    '  return plugin;',
    '}',
    ...(worker ? ['export function createPlugins(inputs: {', ...inputs, '}) {'] : ['export function createPlugins() {']),
    '  return Object.freeze([', ...entries, '  ] as const);', '}', '',
  );
  return code.join("\n");
}

function entry(app, units, side) {
  if (app.target === "host") return hostEntry(units,side);
  const worker = side === "worker";
  const connected = !worker && units.some(u=>u.side === "worker");
  const code = [
    "// WebLoom 自动生成。只修改公开契约和 webloom.json。",
    'import { assemblePlugin, ' + (worker ? "startSharedWorkerApp" : connected ? "createWindowApp, connectSharedWorker" : "createWindowApp") + ' } from "webloom-framework";',
  ];
  if (connected) code.push('import { attachRemote } from "webloom-framework/advanced";');
  if (connected && app.target === "vite") code.push('import workerUrl from "./worker.ts?sharedworker&url";');
  const plugins = [], expose = [], grants = [];
  const spec = file => quote(relative(output, file).split(sep).join("/").replace(/\.tsx?$/, ".js"));
  for (const [i,u] of units.entries()) {
    if (u.side !== side) continue;
    code.push("import contract"+i+" from "+spec(u.contract)+";", "import setup"+i+" from "+spec(u.setup)+";");
    let privateArg = "";
    if (u.owner.privateModule) {
      const caller = units.find(x=>x.owner === u.owner && x.side === "window").info;
      code.push("import private"+i+" from "+spec(u.owner.privateModule)+";");
      grants.push("...private"+i+".map(({capability, grantId}) => ({ capability, grantId, pluginId: "+quote(caller.id)+", unitId: "+quote(caller.unitId)+" }))");
      if (worker) {
        privateArg = ", private"+i+".map(p => p.capability)";
        expose.push("...private"+i+".map(p => p.capability)");
      }
    }
    plugins.push("assemblePlugin(contract"+i+", "+quote(u.runtime)+", setup"+i+privateArg+")");
    for (const id of u.expose) {
      expose.push("remote(contract"+i+".provides, "+quote(id)+")");
    }
  }
  if (expose.some(x=>x.startsWith("remote("))) code.push(
    'import type { Capability, RemoteCapability } from "webloom-framework";',
    'function remote(list: readonly Capability[], id: string): RemoteCapability {',
    '  const cap = list.find(item => item.id === id && item.kind !== "local");',
    '  if (!cap || cap.kind === "local") throw new TypeError("未声明的远端能力 " + id);',
    '  return cap;',
    '}',
  );
  code.push("const plugins = ["+plugins.join(", ")+"] as const;");
  code.push("const privateCapabilities = ["+grants.join(", ")+"] as const;");
  const id = quote(app.id);
  const url = app.target === "vite" ? "workerUrl" : 'new URL("./worker.js", import.meta.url)';
  if (worker) {
    code.push("startSharedWorkerApp({ id: "+id+", plugins, privateCapabilities, expose: ["+expose.join(", ")+"] });");
  } else {
    code.push("export async function start() {", "  const app = await createWindowApp({ id: "+id+", plugins, privateCapabilities, externalRuntimeDependencies: true });");
    if (connected) {
      code.push(
        "  try {",
        '    const worker = connectSharedWorker({ id: '+id+', name: '+id+', url: '+url+', client: { app, expose: ['+expose.join(", ")+'] } });',
        "    try {",
        "      const detach = await attachRemote(app, worker);",
        "      return async () => { detach(); try { await worker.dispose(); } finally { await app.dispose(); } };",
        "    } catch (error) { await worker.dispose(); throw error; }",
        "  } catch (error) { await app.dispose(); throw error; }");
    } else code.push("  return () => app.dispose();");
    code.push("}");
  }
  return code.join("\n")+"\n";
}

async function main(command) {
  if (!["generate","check"].includes(command)) fail("用法：webloom generate 或 webloom check");
  if (existsSync(output) && lstatSync(output).isSymbolicLink()) fail("generated 不允许符号链接");
  const { app, plugins, units } = collect();
  checkImports(plugins, units, app.target === "host");
  const catalog = await catalogFor(units, plugins, app);
  const expected = new Map([
    ["window.ts", entry(app, units, "window")],
    ["catalog.json", JSON.stringify(catalog, null, 2)+"\n"],
  ]);
  if (units.some(u=>u.side === "worker")) expected.set("worker.ts", entry(app, units, "worker"));
  if (command === "generate") mkdirSync(output, {recursive:true});
  for (const file of readdirSync(output)) {
    if (!expected.has(file) || !lstatSync(join(output,file)).isFile()) fail("生成目录包含额外文件 " + file);
  }
  for (const [name, body] of expected) {
    const file = join(output, name);
    if (command === "generate") writeFileSync(file, body);
    else if (!existsSync(file) || read(file) !== body) fail(name + " 与公开契约不一致，请运行 webloom generate");
  }
  console.log("WebLoom " + command + " 完成，插件 " + plugins.length + "，单元 " + units.length);
}
main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
