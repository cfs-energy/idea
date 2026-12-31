import dot, {del, pick, set} from './dot';

describe('dotted paths', () => {
    it('picks nested values, array items, and undefined for a missing step', () => {
        const settings = {cluster: {locale: 'en_US', hosts: [{name: 'a'}, {name: 'b'}], empty: null, zero: 0, off: false}};
        expect(pick('cluster.locale', settings)).toBe('en_US');
        expect(pick('cluster.hosts[1].name', settings)).toBe('b');
        expect(pick('cluster.hosts.0.name', settings)).toBe('a');
        expect(pick('cluster.zero', settings)).toBe(0);
        expect(pick('cluster.off', settings)).toBe(false);
        expect(pick('cluster.empty', settings)).toBeNull();
        expect(pick('cluster.empty.deeper', settings)).toBeUndefined();
        expect(pick('cluster.missing.deeper', settings)).toBeUndefined();
        expect(pick('anything', undefined)).toBeUndefined();
    });

    it('sets a value, creating objects and arrays on the way, and overwrites a leaf', () => {
        const values: Record<string, any> = {a: {keep: 1}};
        expect(set('a.b.c', 'x', values)).toBe(values);
        dot.str('list[0].name', 'first', values);
        set('a.b.c', 'y', values);
        expect(values).toEqual({a: {keep: 1, b: {c: 'y'}}, list: [{name: 'first'}]});
    });

    it('never writes through the prototype', () => {
        set('__proto__.polluted', true, {});
        set('a.constructor.prototype.polluted', true, {});
        expect(({} as any).polluted).toBeUndefined();
    });

    it('never reads or deletes through the prototype', () => {
        const values: any = {a: {}};
        expect(pick('constructor', values)).toBeUndefined();
        expect(pick('a.__proto__', values)).toBeUndefined();
        expect(pick('a.constructor.prototype', values)).toBeUndefined();
        expect(del('__proto__.hasOwnProperty', values)).toBeUndefined();
        expect(del('a.constructor.prototype.toString', values)).toBeUndefined();
        expect(typeof ({} as any).hasOwnProperty).toBe('function');
        expect(typeof Object.prototype.toString).toBe('function');
    });

    it('deletes a key or an array item and returns what was there', () => {
        const values = {a: {b: 1, c: 2}, list: ['x', 'y', 'z']};
        expect(del('a.b', values)).toBe(1);
        expect(del('list[1]', values)).toBe('y');
        expect(del('a.missing', values)).toBeUndefined();
        expect(values).toEqual({a: {c: 2}, list: ['x', 'z']});
    });
});
