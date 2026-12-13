/** 只有框架装配的事件源才由消费 Scope 自动解除订阅。 */
export const boundEvents = new WeakSet<object>();
