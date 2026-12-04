// Snapshot / freeze helpers. Domain values handed out by core functions are detached from caller-owned
// objects and deeply frozen, so an approved Policy, a locked WorkerProfile or a Mandate cannot change in place.

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

export function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (typeof value === 'object' && value !== null) {
    // Recurse even into already-frozen objects: a shallow `Object.freeze` leaves children writable.
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value as DeepReadonly<T>;
}

/** A value that is not finite, acyclic JSON (Map, Set, Date, function, class instance, NaN, cycle, ...). */
export class UnsupportedValueError extends Error {
  constructor(
    readonly path: string,
    detail: string,
  ) {
    super(`unsupported value at ${path}: ${detail}`);
    this.name = 'UnsupportedValueError';
  }
}

const MAX_DEPTH = 64;

function cloneJson(value: unknown, path: string, depth: number, stack: Set<object>): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new UnsupportedValueError(path, `non-finite number ${String(value)}`);
      return value;
    case 'object':
      break;
    default:
      throw new UnsupportedValueError(path, typeof value === 'undefined' ? 'undefined' : `a ${typeof value}`);
  }
  if (value === null) return null;
  if (depth >= MAX_DEPTH) throw new UnsupportedValueError(path, `nesting deeper than ${MAX_DEPTH}`);
  if (stack.has(value)) throw new UnsupportedValueError(path, 'cyclic reference');
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      // A hole would stay a hole in the copy but come back as an explicit null after a JSON round trip.
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) throw new UnsupportedValueError(`${path}[${i}]`, 'array hole (sparse array)');
      }
      if (Object.keys(value).length !== value.length) {
        throw new UnsupportedValueError(path, 'array with non-index properties');
      }
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) out.push(cloneJson(value[i], `${path}[${i}]`, depth + 1, stack));
      return out;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      const name = (value as { constructor?: { name?: string } }).constructor?.name ?? 'object';
      throw new UnsupportedValueError(path, `${name} is not plain JSON`);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      // defineProperty: assigning `__proto__` would change the prototype instead of creating a key
      Object.defineProperty(out, key, {
        value: cloneJson((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1, stack),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

/**
 * Validated, detached, deeply frozen copy of a finite, acyclic JSON value: exactly what survives a
 * persistence round trip. Anything else is rejected (with `makeError` if given, so each module can raise
 * its own domain error) instead of being half-copied or silently altered by serialization.
 */
export function snapshotJson<T>(value: T, makeError?: (message: string) => Error): DeepReadonly<T> {
  try {
    return deepFreeze(cloneJson(value, '$', 0, new Set()) as T);
  } catch (err) {
    if (makeError && err instanceof UnsupportedValueError) throw makeError(err.message);
    throw err;
  }
}

/** Own-property lookup: `rec['constructor']` or `rec['__proto__']` are not records. */
export function own<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}
