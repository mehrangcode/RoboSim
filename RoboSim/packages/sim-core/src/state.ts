export interface Restorable {
  snapshotState(): unknown;
  restoreState(state: unknown): void;
}

export function isRestorable(value: unknown): value is Restorable {
  const candidate = value as Partial<Restorable> | null;
  return typeof candidate?.snapshotState === 'function' && typeof candidate.restoreState === 'function';
}

type Atom = null | undefined | boolean | number | string | bigint;
type Fields = Record<string, unknown>;
type TypedArray = ArrayBufferView & {
  readonly length: number;
  slice(): TypedArray;
  set(source: TypedArray): void;
};

const CUSTOM = '$checkpointAdapter';

function atom(value: unknown): value is Atom {
  return value == null || ['boolean', 'number', 'string', 'bigint'].includes(typeof value);
}

function typed(value: unknown): value is TypedArray {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

function plain(value: unknown): value is Fields {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unsupported(path: string): never {
  throw new TypeError(`Unsupported checkpoint state at ${path}`);
}

/** Copies own enumerable state, omitting only explicitly named fresh-instance bindings. */
export function captureFields(target: object, omit: readonly string[] = []): Fields {
  const seen = new Map<object, unknown>();
  const active = new Set<object>();

  function record(value: object, path: string, skipped: readonly string[] = []): Fields {
    const copy: Fields = Object.create(null);
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
      if (skipped.includes(key)) continue;
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (key === CUSTOM || !entry || !('value' in entry)) unsupported(`${path}.${key}`);
      copy[key] = clone(entry.value, `${path}.${key}`);
    }
    return copy;
  }

  function clone(value: unknown, path: string): unknown {
    if (atom(value)) return value;
    if (typeof value !== 'object' || value === null || active.has(value)) unsupported(path);
    if (seen.has(value)) return seen.get(value);
    active.add(value);
    let result: unknown;
    if (typed(value)) result = value.slice();
    else if (Array.isArray(value)) result = value.map((entry, i) => clone(entry, `${path}[${i}]`));
    else if (value instanceof Map) {
      const map = new Map<Atom, unknown>();
      for (const [key, entry] of value) {
        if (!atom(key)) unsupported(path);
        map.set(key, clone(entry, `${path}[${String(key)}]`));
      }
      result = map;
    } else if (value instanceof Set) {
      const set = new Set<Atom>();
      for (const entry of value) {
        if (!atom(entry)) unsupported(path);
        set.add(entry);
      }
      result = set;
    } else if (isRestorable(value)) {
      result = { [CUSTOM]: clone(value.snapshotState(), `${path}.snapshotState`) };
    } else if (plain(value)) result = record(value, path);
    else unsupported(path);
    seen.set(value, result);
    active.delete(value);
    return result;
  }

  active.add(target);
  return record(target, target.constructor?.name ?? 'state', omit);
}

/** Restores the captured fields without replacing the compatible objects they share. */
export function restoreFields(target: object, state: Fields): void {
  const seen = new Map<object, unknown>([[state, target]]);

  function restore(current: unknown, value: unknown): unknown {
    if (atom(value)) return value;
    if (!value || typeof value !== 'object') return unsupported('restore');
    if (seen.has(value)) return seen.get(value);
    if (typed(value)) {
      const array =
        typed(current) && current.constructor === value.constructor && current.length === value.length
          ? current
          : value.slice();
      if (array === current) array.set(value);
      seen.set(value, array);
      return array;
    }
    if (Array.isArray(value)) {
      const array: unknown[] = Array.isArray(current) ? current : [];
      seen.set(value, array);
      for (let i = 0; i < value.length; i++) {
        if (i in value) array[i] = restore(array[i], value[i]);
        else Reflect.deleteProperty(array, i);
      }
      array.length = value.length;
      return array;
    }
    if (value instanceof Map) {
      const map = current instanceof Map ? current : new Map<unknown, unknown>();
      seen.set(value, map);
      const entries = [...value].map(([key, entry]) => [key, restore(map.get(key), entry)] as const);
      map.clear();
      for (const [key, entry] of entries) map.set(key, entry);
      return map;
    }
    if (value instanceof Set) {
      const set = current instanceof Set ? current : new Set<unknown>();
      seen.set(value, set);
      set.clear();
      for (const entry of value) set.add(entry);
      return set;
    }
    if (!plain(value)) return unsupported('restore');
    if (Object.hasOwn(value, CUSTOM)) {
      if (!isRestorable(current)) return unsupported('restore adapter');
      seen.set(value, current);
      current.restoreState(restore(undefined, value[CUSTOM]));
      return current;
    }
    const fields: Fields = plain(current) ? current : {};
    seen.set(value, fields);
    for (const key of Object.keys(fields)) {
      if (!Object.hasOwn(value, key) && !Reflect.deleteProperty(fields, key)) unsupported(`restore.${key}`);
    }
    apply(fields, value);
    return fields;
  }

  function apply(fields: Fields, captured: Fields): void {
    for (const key of Object.keys(captured)) {
      const restored = restore(Object.hasOwn(fields, key) ? fields[key] : undefined, captured[key]);
      if (Object.hasOwn(fields, key)) {
        if (!Object.is(fields[key], restored)) fields[key] = restored;
      } else {
        Object.defineProperty(fields, key, {
          value: restored,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
  }

  apply(target as Fields, state);
}

/** Stable diagnostics for in-worker state, including cycles and non-JSON numbers. */
export function stateHash(value: unknown): string {
  let hash = 0x811c9dc5;
  const seen = new Map<object, number>();
  function write(token: string): void {
    hash = Math.imul(hash ^ token.length, 0x01000193);
    for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 0x01000193);
  }
  function visit(entry: unknown): void {
    if (atom(entry)) {
      write(typeof entry);
      write(Object.is(entry, -0) ? '-0' : String(entry));
      return;
    }
    if (!entry || typeof entry !== 'object') unsupported('hash');
    const ref = seen.get(entry);
    if (ref !== undefined) {
      write('ref');
      write(String(ref));
      return;
    }
    seen.set(entry, seen.size);
    const proto: object | null = Object.getPrototypeOf(entry);
    write(proto === null || proto === Object.prototype ? 'record' : (entry.constructor?.name ?? 'object'));
    if (ArrayBuffer.isView(entry) || entry instanceof ArrayBuffer) {
      const bytes = ArrayBuffer.isView(entry)
        ? new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength)
        : new Uint8Array(entry);
      write(String(bytes.length));
      for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
    } else if (entry instanceof Map) {
      write(String(entry.size));
      for (const [key, item] of entry) {
        visit(key);
        visit(item);
      }
    } else if (entry instanceof Set) {
      write(String(entry.size));
      for (const item of entry) visit(item);
    } else {
      const keys = Object.keys(entry);
      if (Array.isArray(entry)) write(String(entry.length));
      write(String(keys.length));
      for (const key of keys) {
        write(key);
        visit((entry as Fields)[key]);
      }
    }
  }
  visit(value);
  return (hash >>> 0).toString(16).padStart(8, '0');
}
