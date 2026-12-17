/**
 * heap.ts — a binary heap (priority queue), hand-rolled.
 *
 * A heap gives you the "best" item in O(1) and lets you insert/remove in
 * O(log n). A sorted array would need O(n) per insert; with 100k queued URLs
 * that difference is huge.
 *
 * Layout: the tree lives in a flat array. For the item at index i:
 *   parent = (i - 1) >> 1     left child = 2i + 1     right child = 2i + 2
 * The one rule ("heap property"): every parent comes `before` its children.
 * So the root, items[0], is always the best item.
 *
 * `before(a, b)` decides the ordering, so the same class works as a
 * max-heap (a.priority > b.priority) or a min-heap (a.time < b.time).
 */
export class Heap<T> {
  private items: T[] = [];

  constructor(private readonly before: (a: T, b: T) => boolean) {}

  get size(): number {
    return this.items.length;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    // Add at the bottom, then bubble it up until its parent is "better".
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop()!;
    if (items.length > 0) {
      // Move the last leaf to the root, then sink it to where it belongs.
      items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(i: number): void {
    const items = this.items;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(items[i], items[parent])) break;
      [items[i], items[parent]] = [items[parent], items[i]];
      i = parent;
    }
  }

  private siftDown(i: number): void {
    const items = this.items;
    const n = items.length;
    while (true) {
      const left = 2 * i + 1;
      const right = left + 1;
      let best = i;
      if (left < n && this.before(items[left], items[best])) best = left;
      if (right < n && this.before(items[right], items[best])) best = right;
      if (best === i) break;
      [items[i], items[best]] = [items[best], items[i]];
      i = best;
    }
  }
}
