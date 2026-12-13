/**
 * 框架内部使用的防伪造登记簿。
 *
 * 只有 Host 调用签发函数时才会把 consumer 写进这个 WeakSet；公开对象上不挂
 * 任何可枚举品牌字段，因此复制字段、JSON 序列化或结构断言都拿不到“合法
 * consumer”身份。这是防误用约束，不是同一 realm 内的安全沙箱。
 */
const issuedConsumers = new WeakSet<object>();

/** 登记一个由框架签发的 consumer 对象。 */
export function markPluginConsumerIssued<T extends object>(consumer: T): T {
  issuedConsumers.add(consumer);
  return consumer;
}

/** 判断对象是否由本框架的 Host 签发；用于拒绝结构相同的伪造视图。 */
export function isIssuedPluginConsumer(value: unknown): boolean {
  return typeof value === "object" && value !== null && issuedConsumers.has(value);
}
