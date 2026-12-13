/** 独立视图模型。快照同时提供只读数据与命令，未变化时必须返回相同引用。 */
export interface ViewModel<T> {
  /** 同步读取快照，不在渲染时启动外部工作。 */
  getSnapshot(): T;
  /** 开始观察，返回清理函数。最后一个订阅释放时结束外部工作。 */
  subscribe(changed: () => void): () => void;
}
