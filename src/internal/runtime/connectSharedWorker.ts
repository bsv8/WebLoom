import { admittedCaller } from "./callerPolicy.js";
// Window → SharedWorker 的 v4 双向连接。

import type { CapabilityBridge, CapabilityClient, CapabilityPeer, RemoteCapability, ServiceReference } from "../../public/capability.js";
import { capabilityKey } from "../../public/capability.js";
import type { LifecycleDisposeResult, RuntimeEndpointBinding, RuntimeSnapshot } from "../../public/lifecycle.js";
import { WebLoomError } from "../../public/lifecycle.js";
import { createCapabilityPeerView, createPeerScopeView } from "./peerView.js";
import { cloneFrozenAttributes, createRuntimeBudget, mergeRuntimeLimits, normalizeRuntimeLimits, type RuntimeBudget, type RuntimeLimitsInput } from "../transport/dto.js";
import type { RuntimeTrafficBudget } from "./trafficBudget.js";
import type { WindowApp, RuntimeHandle, RuntimeStatusListener, RuntimeStatusSnapshot } from "./runtimeTypes.js";
import { RuntimeUnavailableError } from "./runtimeTypes.js";
import { createCapabilityBridge } from "../transport/serviceBridge.js";
import { createMessagePortRuntimeTransport, type MessagePortLike } from "../transport/messagePortServiceTransport.js";
import { authorizedPrivateInstance } from "./privateGrant.js";
import { assertPrivateResultPublishable, guardPrivateStream, isAsyncIterable, type PrivateCallValidity } from "./privateCallValidity.js";
import { createMessagePortServiceProvider } from "../transport/messagePortServiceProvider.js";
import { invokeCapabilityHandler } from "../host/capabilityRegistry.js";
import { hostForWindowApp } from "./windowRuntime.js";
import { RUNTIME_ERROR_TYPE, RUNTIME_PROTOCOL_VERSION, RUNTIME_SNAPSHOT_TYPE, type RuntimeWireMessage } from "./runtimeProtocol.js";
import { createRuntimeEndpointBinding, createRuntimeEndpointSession } from "./runtimeSession.js";

export interface SharedWorkerLike {
  /** SharedWorker 主端口。 */
  readonly port: MessagePort;
  /** Worker error callback。 */
  onerror?: (event: Event) => void;
  addEventListener?(type: "error", listener: (event: Event) => void): void;
  removeEventListener?(type: "error", listener: (event: Event) => void): void;
}

export type SharedWorkerFactory = (url: string | URL, options: { type: "module"; name?: string; credentials?: RequestCredentials }) => SharedWorkerLike;

export interface SharedWorkerClientExposure {
  /** 已完成本地初始化的 WindowApp。 */
  readonly app: WindowApp;
  /** 明确暴露给 Worker 的 RPC/stream capability。 */
  readonly expose?: readonly RemoteCapability[];
}

export interface ConnectSharedWorkerOptions {
  /** Worker Runtime 逻辑标识。 */
  readonly id: string;
  /** Worker 构建 URL。 */
  readonly url: string | URL;
  /** SharedWorker name。 */
  readonly name?: string;
  /** 请求 credentials。 */
  readonly credentials?: RequestCredentials;
  /** 默认 call 预算。 */
  readonly defaultCallTimeoutMs?: number;
  /** 可信 transport 配额；只能使用默认值或收紧。 */
  readonly limits?: RuntimeLimitsInput;
  /** 可选的 Window 级共享双向预算；多个 RuntimeHandle 可复用同一对象。 */
  readonly trafficBudget?: RuntimeTrafficBudget;
  /** 可选的页面反向能力。 */
  readonly client?: SharedWorkerClientExposure;
}

interface InternalOptions extends ConnectSharedWorkerOptions { readonly workerFactory?: SharedWorkerFactory; }
const handleBridges = new WeakMap<object, CapabilityBridge>();

function makeWorker(options: InternalOptions): SharedWorkerLike {
  const workerOptions = { type: "module" as const, ...(options.name !== undefined ? { name: options.name } : {}), ...(options.credentials !== undefined ? { credentials: options.credentials } : {}) };
  if (options.workerFactory) return options.workerFactory(options.url, workerOptions);
  const WorkerConstructor = (globalThis as unknown as { SharedWorker?: new (url: string | URL, options: typeof workerOptions) => SharedWorkerLike }).SharedWorker;
  if (!WorkerConstructor) throw new RuntimeUnavailableError("SharedWorker is not supported by this browser");
  return new WorkerConstructor(options.url, workerOptions);
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function snapshotForClient(app: WindowApp, runtimeId: string, runtimeInstanceId: string, binding: RuntimeEndpointBinding, exposed: readonly RemoteCapability[], revision: number): RuntimeSnapshot & { readonly type: typeof RUNTIME_SNAPSHOT_TYPE; readonly binding: RuntimeEndpointBinding } {
  const allowed = new Set(exposed.map((capability) => capabilityKey(capability)));
  const state = app.state();
  const runtimeState: RuntimeSnapshot["state"] = state.state === "disconnected" ? "failed" : state.state;
  return {
    type: RUNTIME_SNAPSHOT_TYPE,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    runtimeId,
    runtimeKind: "window-main",
    runtimeInstanceId,
    revision,
    state: runtimeState,
    units: state.units,
    services: runtimeState === "ready" ? state.services.filter((service) => allowed.has(capabilityKey({ kind: service.kind, id: service.capabilityId, version: service.contractVersion }))).map((service) => ({ kind: service.kind, capabilityId: service.capabilityId, contractVersion: service.contractVersion, serviceInstanceId: service.serviceInstanceId, attributes: cloneFrozenAttributes(service.attributes), ...(service.grantId !== undefined ? { grantId: service.grantId } : {}), ...(service.authorizationRevision !== undefined ? { authorizationRevision: service.authorizationRevision } : {}) })) : [],
    binding,
  };
}

function connectInternal(options: InternalOptions): RuntimeHandle {
  if (!options || typeof options.id !== "string" || options.id.trim() === "") throw new TypeError("SharedWorker runtime id must be a non-empty string");
  const requestedClientHost = options.client ? hostForWindowApp(options.client.app) : undefined;
  const exposed = options.client?.expose ?? [];
  for (const capability of exposed) {
    if ((capability as { readonly kind?: string }).kind !== "rpc" && (capability as { readonly kind?: string }).kind !== "stream") throw new TypeError(`Capability "${(capability as { readonly id?: string }).id ?? "unknown"}" is not remotely exposable`);
    // 页面单元可能正等此 Worker 的必需依赖。允许预声明该单元的公开回调，
    // 发送快照和分派时仍只使用当下已实际注册的服务。
    if (!requestedClientHost?.capabilities.registration(capability)) {
      const declared = requestedClientHost?.installed().some(id =>
        requestedClientHost.state(id).kind === "blocked" &&
        requestedClientHost.getManifest(id)?.units?.some(unit =>
          unit.runtime === "window-main" && unit.provides?.some(item => capabilityKey(item) === capabilityKey(capability))));
      if (!declared) throw new TypeError(`Capability "${capability.id}" is not registered by the WindowApp`);
    }
  }
  const worker = makeWorker(options);
  const port = worker.port;
  if (!port) throw new RuntimeUnavailableError("SharedWorker did not expose a MessagePort");
  const requestedLimits = normalizeRuntimeLimits(options.limits);
  const outboundBudget: RuntimeBudget = options.trafficBudget?.outbound ?? createRuntimeBudget(requestedLimits);
  const inboundBudget: RuntimeBudget = options.trafficBudget?.inbound ?? createRuntimeBudget(requestedLimits);
  // A shared budget is a runtime-global fence. Every handle uses the stricter
  // intersection, so a handle omitting limits cannot widen the shared quota.
  const limits = mergeRuntimeLimits(requestedLimits, outboundBudget, inboundBudget);
  const transport = createMessagePortRuntimeTransport({
    addEventListener(type, listener) { port.addEventListener(type, listener); },
    removeEventListener(type, listener) { port.removeEventListener(type, listener); },
    postMessage(messageValue, transfer) { (port as unknown as MessagePortLike).postMessage(messageValue, transfer ? [...transfer] : undefined); },
    start() { port.start(); },
    close() { try { port.close(); } catch { /* noop */ } },
  }, { limits });
  const localRuntimeInstanceId = options.client?.app.runtimeInstanceId ?? `window:${Date.now().toString(36)}`;
  const binding = createRuntimeEndpointBinding(localRuntimeInstanceId);
  const session = createRuntimeEndpointSession(binding);
  const bridge = createCapabilityBridge({ transport, remoteRuntimeKind: "shared-worker", remoteRuntimeId: options.id, defaultCallTimeoutMs: options.defaultCallTimeoutMs, limits, budget: outboundBudget, binding, session });
  const listeners = new Set<RuntimeStatusListener>();
  const workerInstanceId = { value: "" };
  let revision = 0;
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  let current: RuntimeStatusSnapshot = Object.freeze({ protocolVersion: RUNTIME_PROTOCOL_VERSION, runtimeId: options.id, runtimeKind: "shared-worker", runtimeInstanceId: "", state: "starting", revision: 0, units: [], services: [] });
  const clientHost = requestedClientHost;
  const clientPeerScope = options.client && clientHost
    ? clientHost.rootScope.child("peer", { attributes: { peerId: `peer:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}` } })
    : undefined;
  const clientPeerScopeView = clientPeerScope ? createPeerScopeView(clientPeerScope) : undefined;
  const clientPeer: CapabilityPeer | undefined = clientPeerScope && clientPeerScopeView ? createCapabilityPeerView({
    peerId: clientPeerScope.identity.attributes.peerId as string,
    binding,
    scope: clientPeerScopeView,
    bridge,
    capabilityScope: clientPeerScope,
  }) : undefined;
  const provider = options.client && clientHost ? createMessagePortServiceProvider({
    transport,
    peerScope: clientPeerScope,
    peer: clientPeer,
    binding,
    session,
    budget: inboundBudget,
    limits,
    services: () => clientHost.serviceReferences().filter((service) => exposed.some((capability) => capabilityKey(capability) === capabilityKey({ kind: service.kind, id: service.capabilityId, version: service.contractVersion }))),
    peerForCall: (_call, reference) => {
      const registration = clientHost.capabilities.registration({ kind: reference.kind, id: reference.capabilityId, version: reference.contractVersion });
      return clientPeerScope && clientPeerScopeView ? createCapabilityPeerView({
        peerId: clientPeerScope.identity.attributes.peerId as string,
        binding,
        scope: clientPeerScopeView,
        bridge,
        allowed: registration?.peerDependencies ?? [],
        capabilityScope: registration?.scope ?? clientPeerScope,
      }) : undefined;
    },
    prepareRequest: (call) => {
      const registration = clientHost.capabilities.registration({ kind: call.mode === "stream" ? "stream" : "rpc", id: call.capabilityId, version: call.contractVersion });
      if (!registration || registration.capability.kind !== (call.mode === "stream" ? "stream" : "rpc")) throw new WebLoomError("service_stale", "Window service exposure is stale", "dispatch");
      const capability = registration.capability as typeof registration.capability & { request: { parse(value: unknown): unknown }; transfer?: { request?: (value: unknown) => readonly Transferable[] } };
      let value: unknown;
      try { value = capability.request.parse(call.request); } catch { throw new WebLoomError("request_validation_failed", "Capability request failed validation", "receive"); }
      return { value, transfer: capability.transfer?.request?.(value) };
    },
    handleCall: async ({ message: callMessage, request, reference, signal, deadlineAt, binding: callBinding, peer }) => {
      const registration = clientHost.capabilities.registration({ kind: reference.kind, id: reference.capabilityId, version: reference.contractVersion });
      if (!registration) throw new WebLoomError("service_stale", "Window exposure is no longer available", "dispatch");
      // 反向私有调用同样要授权（PSM-R13）：Worker 调用 Window 的私有函数时，
      // RPC 与 stream 都在执行 handler 之前核对连接绑定票据。
      // 反向方向同样只认「机密 + 存活实例」的对应记录；无可授权实例时直接拒绝。
      const isPrivate = registration.reference.attributes?.private === true;
      const restricted = !isPrivate && registration.capability.kind !== "local" && !!registration.capability.allow;
      const guarded = isPrivate || restricted;
      const recheck = (): string | undefined => restricted
        ? admittedCaller(registration.capability, bridge, callMessage.callerInstanceId)
        : authorizedPrivateInstance({
        private: isPrivate,
        candidates: clientHost.privateGrantCandidates?.(
          { kind: reference.kind, id: reference.capabilityId, version: reference.contractVersion },
          bridge.remoteUnits?.() ?? [],
        ) ?? [],
        grantId: callMessage?.grantId,
        connectionId: callBinding?.connectionId,
      });
      const privateIdentity = recheck();
      if (privateIdentity === undefined) {
        throw new WebLoomError("permission_denied", "Capability call is not authorized for this consumer", "dispatch", {
          capabilityId: reference.capabilityId,
          serviceInstanceId: reference.serviceInstanceId,
        });
      }
      const handler = registration.handler as ((value: unknown, context: import("../../public/capability.js").HandlerCallContext) => unknown | Promise<unknown>) | undefined;
      if (!handler) throw new WebLoomError("service_stale", "Window service handler is unavailable", "dispatch");
      const validityController = new AbortController();
      const validityUnsubscribe = guarded && typeof bridge.subscribe === "function"
        ? bridge.subscribe(() => {
          if (recheck() !== privateIdentity) {
            validityController.abort(new WebLoomError("permission_denied", "Capability consumer instance was revoked", "dispatch", {
              capabilityId: reference.capabilityId,
              serviceInstanceId: reference.serviceInstanceId,
            }));
          }
        })
        : undefined;
      const merged = mergeProviderSignals(signal, validityController.signal);
      const validity = {
        get aborted() { return validityController.signal.aborted; },
        get reason() { return validityController.signal.reason; },
        release() { validityUnsubscribe?.(); merged.dispose(); },
      } satisfies PrivateCallValidity;
      let streamResult = false;
      try {
        const produced = await handler(request, { signal: merged.signal, deadlineAt, reference, binding: callBinding, origin: "remote", peer });
        if (guarded && isAsyncIterable(produced)) {
          streamResult = true;
          return guardPrivateStream(produced, { validity, recheck, identity: privateIdentity });
        }
        if (guarded) assertPrivateResultPublishable(validity, recheck, privateIdentity);
        return produced;
      } finally {
        if (!guarded || !streamResult) validity.release();
      }
    },
    prepareResult: (value, call) => {
      const registration = clientHost.capabilities.registration({ kind: "rpc", id: call.capabilityId, version: call.contractVersion });
      if (!registration || registration.capability.kind !== "rpc") throw new Error("Window RPC registration disappeared");
      const rpc = registration.capability as typeof registration.capability & { response: { parse(value: unknown): unknown }; transfer?: { response?: (value: unknown) => readonly Transferable[] } };
      const parsed = rpc.response.parse(value);
      return { value: parsed, transfer: rpc.transfer?.response?.(parsed) };
    },
    prepareItem: (value, call) => {
      const registration = clientHost.capabilities.registration({ kind: "stream", id: call.capabilityId, version: call.contractVersion });
      if (!registration || registration.capability.kind !== "stream") throw new Error("Window stream registration disappeared");
      const stream = registration.capability as typeof registration.capability & { item: { parse(value: unknown): unknown }; transfer?: { item?: (value: unknown) => readonly Transferable[] } };
      const parsed = stream.item.parse(value);
      return { value: parsed, transfer: stream.transfer?.item?.(parsed) };
    },
  }) : undefined;

  const emit = (next: RuntimeStatusSnapshot): void => { current = Object.freeze({ ...next, units: Object.freeze([...next.units]), services: Object.freeze([...next.services]) }); for (const listener of [...listeners]) { try { listener(current); } catch { /* observer isolation */ } } };
  const sendClientSnapshot = (): void => { if (!options.client || disposed) return; revision += 1; try { transport.send(snapshotForClient(options.client.app, `${options.client.app.runtimeId}`, localRuntimeInstanceId, binding, exposed, revision)); } catch { /* bridge deadline handles disconnect */ } };
  const handleRaw = (messageValue: RuntimeWireMessage): void => {
    if (messageValue.type === RUNTIME_SNAPSHOT_TYPE && messageValue.runtimeKind === "shared-worker") {
      const applied = bridge.applySnapshot(messageValue);
      if (applied.accepted) {
        workerInstanceId.value = messageValue.runtimeInstanceId;
        emit({ protocolVersion: RUNTIME_PROTOCOL_VERSION, runtimeId: messageValue.runtimeId, runtimeKind: messageValue.runtimeKind, runtimeInstanceId: messageValue.runtimeInstanceId, state: messageValue.state, revision: messageValue.revision, units: messageValue.units, services: messageValue.services, binding: messageValue.binding });
      }
    } else if (messageValue.type === RUNTIME_ERROR_TYPE) {
      bridge.invalidate(messageValue.message);
      emit({ ...current, state: "failed", error: messageValue.message, units: [], services: [] });
    }
  };
  const removeRaw = transport.subscribeByType
    ? transport.subscribeByType([RUNTIME_SNAPSHOT_TYPE, RUNTIME_ERROR_TYPE], handleRaw)
    : transport.subscribe(handleRaw);
  const onError = (): void => {
    if (disposed) return;
    // A physical port failure is itself a lifecycle fence.  Close the shared
    // endpoint session before clearing the local projection so reverse
    // handlers and pending calls cannot be admitted during recovery.
    session.beginClose("SharedWorker disconnected");
    clientPeerScope?.revoke("SharedWorker disconnected");
    provider?.dispose();
    bridge.disconnect("SharedWorker disconnected");
    session.close();
    emit({ ...current, state: "disconnected", runtimeInstanceId: "", revision: 0, units: [], services: [], binding: undefined, error: "SharedWorker disconnected" });
  };
  port.addEventListener("messageerror", onError);
  if (worker.addEventListener) worker.addEventListener("error", onError);
  else worker.onerror = onError;
  sendClientSnapshot();
  const removeClient = options.client?.app.subscribe(() => sendClientSnapshot());

  const handle: RuntimeHandle = {
    runtimeKind: "shared-worker", runtimeId: options.id,
    binding,
    get endpointState() { return session.state; },
    get runtimeInstanceId() { return workerInstanceId.value; },
    state: () => current,
    capability<C extends RemoteCapability>(capability: C): CapabilityClient<C> { return bridge.getClient(capability); },
    optionalCapability<C extends RemoteCapability>(capability: C): CapabilityClient<C> | undefined { return bridge.services().some((service) => service.kind === capability.kind && service.capabilityId === capability.id && service.contractVersion === capability.version) ? bridge.getClient(capability) : undefined; },
    inspect: () => Object.freeze({ ...current, pendingCallCount: bridge.pendingCallCount, activeStreamCount: bridge.activeStreamCount, peerCount: current.state === "ready" ? 1 : 0 }),
    subscribe(listener) { listeners.add(listener); listener(current); return () => listeners.delete(listener); },
    beginClose(reason = "SharedWorker connection closing"): void {
      if (disposed) return;
      session.beginClose(reason);
      clientPeerScope?.revoke(reason);
    },
    drain(timeoutMs): Promise<import("../../public/lifecycle.js").RuntimeDrainResult> {
      session.beginClose("SharedWorker connection drain requested");
      clientPeerScope?.revoke("SharedWorker connection drain requested");
      return bridge.drain(timeoutMs);
    },
    dispose(reason = "SharedWorker connection disposed"): Promise<void> {
      if (disposed) return Promise.resolve();
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        emit({ ...current, state: "stopping" });
        removeClient?.();
        removeRaw();
        clientPeerScope?.revoke(reason);
        // Keep `disposed` false until the shared session has synchronously
        // notified the bridge/provider.  Their onBeginClose listeners are the
        // admission fence for local pending calls and reverse handlers.
        session.beginClose(reason);
        // Keep the bridge listener alive for the close acknowledgement. The
        // provider is fenced synchronously by the shared session callback.
        const drainResult = bridge.drain();
        await drainResult.catch(() => undefined);
        disposed = true;
        provider?.dispose();
        bridge.dispose(reason);
        port.removeEventListener("messageerror", onError);
        worker.removeEventListener?.("error", onError);
        transport.close?.();
        session.close();
        emit({ ...current, state: "disposed", runtimeInstanceId: "", revision: 0, units: [], services: [], binding: undefined });
        if (clientPeerScope) await clientPeerScope.dispose({ reason });
      })();
      return disposePromise;
    },
  };
  handleBridges.set(handle as object, bridge);
  return handle;
}

/** 同步创建 RuntimeHandle；ready 由 state/capability Promise 观察。 */
export function connectSharedWorker(options: ConnectSharedWorkerOptions): RuntimeHandle { return connectInternal(options); }

/** testing 入口才允许注入可控 Worker 工厂。 */
/** 合并两个取消信号（提供端在途调用用）。 */
function mergeProviderSignals(primary: AbortSignal, secondary: AbortSignal): { readonly signal: AbortSignal; readonly aborted: boolean; dispose(): void } {
  const controller = new AbortController();
  const abort = (reason: unknown): void => { if (!controller.signal.aborted) controller.abort(reason); };
  if (primary.aborted) abort(primary.reason);
  if (secondary.aborted) abort(secondary.reason);
  const onPrimary = (): void => abort(primary.reason);
  const onSecondary = (): void => abort(secondary.reason);
  primary.addEventListener("abort", onPrimary, { once: true });
  secondary.addEventListener("abort", onSecondary, { once: true });
  return {
    signal: controller.signal as AbortSignal,
    get aborted() { return controller.signal.aborted; },
    dispose() {
      primary.removeEventListener("abort", onPrimary);
      secondary.removeEventListener("abort", onSecondary);
    },
  };
}

export function connectSharedWorkerForTesting(options: ConnectSharedWorkerOptions, workerFactory: SharedWorkerFactory): RuntimeHandle { return connectInternal({ ...options, workerFactory }); }

/** advanced 装配层取得连接 bridge；普通 RuntimeHandle 不暴露该实现细节。 */
export function bridgeForRuntimeHandle(handle: RuntimeHandle): CapabilityBridge {
  const bridge = handleBridges.get(handle as object);
  if (!bridge) throw new Error("RuntimeHandle is not owned by WebLoom");
  return bridge;
}
