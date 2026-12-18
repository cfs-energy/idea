// Dotted-path get/set/delete on plain objects: the three dot-object calls the portal used
// (pick, str, del), with the same call shapes so a caller only changes its import.
// 'a.b[0].c' and 'a.b.0.c' both reach into arrays.
const keysOf = (path: string): string[] => path.replace(/\[(\w+)\]/g, '.$1').split('.').filter(key => key !== '');
const isBox = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object';
// A settings key from a server response must never reach Object.prototype.
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const unsafe = (keys: string[]) => keys.some(key => UNSAFE.has(key));

/** The value at path, or undefined when any step is missing. */
export function pick(path: string, obj: any): any {
    const keys = keysOf(path);
    if (unsafe(keys)) return undefined;
    let current = obj;
    for (const key of keys) {
        if (!isBox(current) || !(key in current)) return undefined;
        current = current[key];
    }
    return current;
}

/** Sets the value at path, creating the objects (or arrays, before a numeric key) on the way. Returns obj. */
export function set<T extends Record<string, any>>(path: string, value: unknown, obj: T): T {
    const keys = keysOf(path);
    if (keys.length === 0 || unsafe(keys)) return obj;
    let current: Record<string, any> = obj;
    keys.slice(0, -1).forEach((key, index) => {
        if (!isBox(current[key])) current[key] = /^\d+$/.test(keys[index + 1]) ? [] : {};
        current = current[key];
    });
    current[keys[keys.length - 1]] = value;
    return obj;
}

/** Deletes the value at path and returns it. */
export function del(path: string, obj: any): any {
    const keys = keysOf(path);
    if (unsafe(keys)) return undefined;
    const parent = keys.length > 1 ? pick(keys.slice(0, -1).join('.'), obj) : obj;
    const last = keys[keys.length - 1];
    if (!isBox(parent) || last == null || !(last in parent)) return undefined;
    const value = parent[last];
    if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else delete parent[last];
    return value;
}

const dot = {pick, str: set, set, del};
export default dot;
