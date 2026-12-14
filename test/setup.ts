import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Recent Node versions define their own localStorage, which hides jsdom's.
class MemoryStorage {
  private readonly items = new Map<string, string>();

  get length() {
    return this.items.size;
  }

  clear() {
    this.items.clear();
  }

  getItem(key: string) {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    // Object.keys(localStorage) lists the stored keys in a browser.
    Object.defineProperty(this, key, {
      value: String(value),
      configurable: true,
      enumerable: true,
    });
    this.items.set(key, String(value));
  }

  removeItem(key: string) {
    this.items.delete(key);
    Reflect.deleteProperty(this, key);
  }

  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
}

const storage = new MemoryStorage();
[globalThis, window].forEach((target) => {
  Object.defineProperty(target, 'localStorage', {
    value: storage,
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
});
