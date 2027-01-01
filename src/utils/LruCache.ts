export class LruCacheSet<TKey> {
  #inner: LruCache<TKey, true>;

  constructor(options: { size: number }) {
    this.#inner = new LruCache({ size: options.size });
  }

  has(key: TKey) {
    return this.#inner.get(key) != null;
  }

  insert(key: TKey) {
    this.#inner.set(key, true);
  }
}

interface LruCacheNode<TKey, TValue> {
  key: TKey;
  value: TValue;
  bytes: number;
  prev?: LruCacheNode<TKey, TValue>;
  next?: LruCacheNode<TKey, TValue>;
}

export interface LruCacheOptions<TValue> {
  size: number;
  maxBytes?: number;
  sizeOf?: (value: TValue) => number;
}

export class LruCache<TKey, TValue> {
  readonly #size: number;
  readonly #maxBytes: number;
  readonly #sizeOf: ((value: TValue) => number) | undefined;
  #map = new Map<TKey, LruCacheNode<TKey, TValue>>();
  #head: LruCacheNode<TKey, TValue> | undefined;
  #tail: LruCacheNode<TKey, TValue> | undefined;
  #totalBytes = 0;

  constructor(options: LruCacheOptions<TValue>) {
    this.#size = options.size;
    this.#maxBytes = options.maxBytes ?? Infinity;
    this.#sizeOf = options.sizeOf;
  }

  get totalBytes() {
    return this.#totalBytes;
  }

  get(key: TKey) {
    const node = this.#map.get(key);
    if (node) {
      this.#moveToFront(node);
      return node.value;
    }
    return undefined;
  }

  set(key: TKey, value: TValue) {
    const bytes = this.#sizeOf ? this.#sizeOf(value) : 0;
    if (bytes > this.#maxBytes) {
      this.remove(key);
      return;
    }

    let node = this.#map.get(key);

    if (node) {
      this.#totalBytes += bytes - node.bytes;
      node.value = value;
      node.bytes = bytes;
      this.#moveToFront(node);
      while (this.#totalBytes > this.#maxBytes && this.#tail && this.#tail !== node) {
        this.#removeLeastRecentlyUsed();
      }
    } else {
      node = { key, value, bytes };
      while (
        this.#tail != null
        && (this.#map.size >= this.#size || this.#totalBytes + bytes > this.#maxBytes)
      ) {
        this.#removeLeastRecentlyUsed();
      }
      this.#map.set(key, node);
      this.#totalBytes += bytes;
      this.#addToFront(node);
    }
  }

  remove(key: TKey) {
    const node = this.#map.get(key);
    if (node) {
      this.#totalBytes -= node.bytes;
      this.#removeNode(node);
      this.#map.delete(key);
    }
  }

  clear() {
    this.#map.clear();
    this.#head = undefined;
    this.#tail = undefined;
    this.#totalBytes = 0;
  }

  #removeNode(node: LruCacheNode<TKey, TValue>) {
    if (node.prev) {
      node.prev.next = node.next;
    } else {
      this.#head = node.next;
    }

    if (node.next) {
      node.next.prev = node.prev;
    } else {
      this.#tail = node.prev;
    }

    node.prev = undefined;
    node.next = undefined;
  }

  #removeLeastRecentlyUsed(): void {
    if (!this.#tail) return;

    this.#totalBytes -= this.#tail.bytes;
    this.#map.delete(this.#tail.key);
    this.#removeNode(this.#tail);
  }

  #addToFront(node: LruCacheNode<TKey, TValue>): void {
    if (!this.#head) {
      this.#head = node;
      this.#tail = node;
      return;
    }
    node.next = this.#head;
    this.#head.prev = node;
    this.#head = node;
  }

  #moveToFront(node: LruCacheNode<TKey, TValue>): void {
    if (node === this.#head) return;

    this.#removeNode(node);
    this.#addToFront(node);
  }
}

interface ExpirableItem<TValue> {
  value: TValue;
  /** Time this item expires at. */
  expiry: number;
}

export class LruCacheWithExpiry<TKey, TValue> {
  readonly #inner: LruCache<TKey, ExpirableItem<TValue>>;
  readonly #inFlight = new Map<TKey, Promise<TValue>>();
  readonly #expiryMs: number;
  readonly #errorBackoffMs: number;
  readonly #getTime: () => number;

  constructor(options: { size: number; expiryMs: number; errorBackoffMs?: number; getTime?: () => number }) {
    this.#inner = new LruCache({ size: options.size });
    this.#expiryMs = options.expiryMs;
    this.#errorBackoffMs = options.errorBackoffMs ?? 0;
    this.#getTime = options.getTime ?? (() => Date.now());
  }

  async getOrSet(key: TKey, trySet: () => Promise<TValue>) {
    // this needs to be resilient to failure (ex. GitHub going down),
    // so if something fails just use the previously cached value
    const expirableValue = this.#inner.get(key);
    if (expirableValue != null && this.#getTime() <= expirableValue.expiry) {
      return expirableValue.value;
    }

    let pending = this.#inFlight.get(key);
    if (pending == null) {
      pending = this.#fetchAndStore(key, expirableValue, trySet).finally(() => {
        this.#inFlight.delete(key);
      });
      this.#inFlight.set(key, pending);
    }
    return await pending;
  }

  clear() {
    this.#inner.clear();
    this.#inFlight.clear();
  }

  async #fetchAndStore(
    key: TKey,
    stale: ExpirableItem<TValue> | undefined,
    trySet: () => Promise<TValue>,
  ) {
    if (stale != null) {
      try {
        const newValue = await trySet();
        this.#set(key, newValue, this.#expiryMs);
        return newValue;
      } catch (err) {
        console.warn("Updating cache failed. Using old value.", err);
        if (this.#errorBackoffMs > 0) {
          this.#set(key, stale.value, this.#errorBackoffMs);
        }
        return stale.value;
      }
    }
    const newValue = await trySet();
    this.#set(key, newValue, this.#expiryMs);
    return newValue;
  }

  #set(key: TKey, value: TValue, ttlMs: number) {
    this.#inner.set(key, {
      expiry: this.#getTime() + ttlMs,
      value,
    });
  }
}
