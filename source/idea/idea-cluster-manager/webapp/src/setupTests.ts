// jest-dom adds custom matchers for asserting on DOM nodes, registered here against vitest's expect.
// learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom/vitest';

// Node 22's experimental localStorage/sessionStorage globals evaluate to undefined without
// --localstorage-file, and their presence stops vitest's jsdom from installing the real ones.
class MemoryStorage {
    private store = new Map<string, string>();

    get length(): number {
        return this.store.size;
    }

    key(index: number): string | null {
        return Array.from(this.store.keys())[index] ?? null;
    }

    getItem(key: string): string | null {
        return this.store.has(key) ? this.store.get(key)! : null;
    }

    setItem(key: string, value: string) {
        this.store.set(String(key), String(value));
    }

    removeItem(key: string) {
        this.store.delete(key);
    }

    clear() {
        this.store.clear();
    }
}

if ((globalThis as any).localStorage == null) {
    Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), writable: true, configurable: true });
}
if ((globalThis as any).sessionStorage == null) {
    Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), writable: true, configurable: true });
}

// jsdom does not implement these browser APIs the kit uses.
class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}

if (window.ResizeObserver == null) {
    (window as any).ResizeObserver = ResizeObserverStub;
}

if (window.matchMedia == null) {
    (window as any).matchMedia = (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false
    });
}
