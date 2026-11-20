// @shared-leaf-reason: The standalone plugin API entry and the exported PluginErrorQueue both need the same synchronous FIFO buffer semantics and exact item/array references, independently of error normalization.
// @shared-leaf-alternatives: Duplicating the buffer implementation risks different drain/reference behavior, while composing from Public cannot provide state to a separately imported plugin entrypoint or the exported queue class.
/** In-memory FIFO storage. Callers own normalization and error contracts. */
export class QueueStorage<T> {
    #items: T[] = [];

    push(value: T): T {
        this.#items.push(value);
        return value;
    }

    drain(): T[] {
        const items = this.#items;
        this.#items = [];
        return items;
    }

    get size(): number {
        return this.#items.length;
    }
}
