import { describe, expect, it } from 'vitest';
import { deepFreeze, own, snapshotJson, UnsupportedValueError } from '../../src/core/immutable';

describe('snapshotJson', () => {
  it('clones plain JSON, detached from the source and deeply frozen', () => {
    const src = { a: [1, { b: 2 }], s: 'x', t: true, n: null };
    const out = snapshotJson(src);
    expect(out).toEqual(src);
    expect(out).not.toBe(src);
    expect(out.a).not.toBe(src.a);
    src.a.push(3);
    expect(out.a).toHaveLength(2);
    expect(Object.isFrozen(out)).toBe(true);
    expect(Object.isFrozen(out.a[1])).toBe(true);
  });

  it('accepts null-prototype objects (as plain data)', () => {
    const o = Object.create(null) as Record<string, unknown>;
    o.k = 1;
    expect(snapshotJson(o)).toEqual({ k: 1 });
  });

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a bigint', 1n],
    ['NaN', Number.NaN],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a Map', new Map()],
    ['a Set', new Set()],
    ['a Date', new Date(0)],
    ['a RegExp', /x/],
    ['a class instance', new (class Foo {})()],
    ['an Error', new Error('e')],
    ['a typed array', new Float64Array(1)],
    ['a nested Map', { a: [{ m: new Map() }] }],
  ])('rejects %s', (_n, value) => {
    expect(() => snapshotJson(value)).toThrow(UnsupportedValueError);
  });

  it('reports the path of the offending value', () => {
    try {
      snapshotJson({ a: [{ m: new Map() }] });
      expect.unreachable();
    } catch (e) {
      expect((e as UnsupportedValueError).path).toBe('$.a[0].m');
      expect((e as Error).message).toMatch(/Map is not plain JSON/);
    }
  });

  it('rejects cycles (also through arrays) but allows a shared, non-cyclic reference', () => {
    const a: Record<string, unknown> = {};
    a.self = [a];
    expect(() => snapshotJson(a)).toThrow(/cyclic/);
    const shared = { k: 1 };
    expect(snapshotJson({ x: shared, y: shared })).toEqual({ x: { k: 1 }, y: { k: 1 } });
  });

  it('rejects sparse arrays (holes would round-trip as explicit nulls) with a path-specific error', () => {
    const holey = [1, , 3]; // eslint-disable-line no-sparse-arrays
    expect(1 in holey).toBe(false);
    try {
      snapshotJson({ list: holey });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(UnsupportedValueError);
      expect((e as UnsupportedValueError).path).toBe('$.list[1]');
      expect((e as Error).message).toMatch(/hole/);
    }
    // what a naive copy would have stored: JSON turns the hole into null, so the copy would not be faithful
    expect(JSON.parse(JSON.stringify(holey))).toEqual([1, null, 3]);
    expect(() => snapshotJson(new Array(3))).toThrow(/hole/);
    const trailing: number[] = [1];
    trailing[3] = 4;
    expect(() => snapshotJson(trailing)).toThrow(/hole/);
    expect(() => snapshotJson([1, , 3].map((x) => x))).toThrow(/hole/); // map preserves holes
    // dense arrays, including ones holding undefined-free falsy values, are fine
    expect(snapshotJson([0, '', false, null])).toEqual([0, '', false, null]);
  });

  it('rejects arrays that carry extra non-index properties (JSON would drop them)', () => {
    const tagged = Object.assign([1, 2], { label: 'x' });
    expect(() => snapshotJson(tagged)).toThrow(/non-index/);
    // a hole hidden by an extra property still counts as a hole
    const sneaky = Object.assign([1, , 3], { extra: true }); // eslint-disable-line no-sparse-arrays
    expect(() => snapshotJson(sneaky)).toThrow(/hole/);
  });

  it('rejects absurd nesting instead of overflowing the stack', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200; i++) deep = [deep];
    expect(() => snapshotJson(deep)).toThrow(/nesting deeper/);
  });

  it('raises the caller\'s domain error when given a factory', () => {
    class MyError extends Error {}
    expect(() => snapshotJson(new Map(), (m) => new MyError(`ctx: ${m}`))).toThrow(MyError);
  });

  it('keeps "__proto__" as an own key without touching the prototype', () => {
    const out = snapshotJson(JSON.parse('{"__proto__": {"x": 1}}')) as Record<string, unknown>;
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});

describe('deepFreeze / own', () => {
  it('freezes children of an already (shallowly) frozen object', () => {
    const inner = { v: 1 };
    const outer = Object.freeze({ inner });
    deepFreeze(outer);
    expect(Object.isFrozen(inner)).toBe(true);
  });

  it('own() ignores inherited names', () => {
    const rec: Record<string, number> = { a: 1 };
    expect(own(rec, 'a')).toBe(1);
    for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(own(rec, k)).toBeUndefined();
  });
});
