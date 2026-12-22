// A Pine historical series only needs recent lookbacks during a forward
// strategy execution. Retain logical indices and fail explicitly when a
// script requests history beyond the configured window.
const RING = Symbol('rolling Pine history');
const indexKey = key => typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key);

export function rollingHistory(initial, limit) {
  if (!limit || initial[RING]) return initial;
  const storage = [];
  let length = 0, start = 0;
  function append(value) {
    storage[length % limit] = value;
    length++;
    if (length - start > limit) start = length - limit;
  }
  for (const item of initial) append(item);
  function check(index) {
    if (index < start) throw new Error(`长区间策略引用了超过 ${limit.toLocaleString()} 根的历史数据`);
  }
  const push = (...values) => { for (const value of values) append(value); return length; };
  const pop = () => {
    if (length <= start) return undefined;
    const index = --length, value = storage[index % limit];
    storage[index % limit] = undefined;
    return value;
  };
  return new Proxy([], {
    get(target, key, receiver) {
      if (key === RING) return true;
      if (key === 'length') return length;
      if (key === 'push') return push;
      if (key === 'pop') return pop;
      if (indexKey(key)) {
        const index = Number(key);
        check(index);
        return index < length ? storage[index % limit] : undefined;
      }
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (indexKey(key)) {
        const index = Number(key);
        check(index);
        return index < length;
      }
      return Reflect.has(target, key);
    },
    set(target, key, value) {
      if (key === 'length') {
        const next = Number(value);
        if (!Number.isSafeInteger(next) || next < start) throw new RangeError('历史数组无法回退到已释放的数据');
        while (length > next) pop();
        while (length < next) append(undefined);
        return true;
      }
      if (indexKey(key)) {
        const index = Number(key);
        check(index);
        while (length <= index) append(undefined);
        storage[index % limit] = value;
        return true;
      }
      return Reflect.set(target, key, value);
    }
  });
}

/** A secondary security context must retain its requested expression for
 * time alignment, even while its own working history is bounded. Numeric
 * values use fixed-size typed pages; nonnumeric Pine values retain identity. */
export function captureHistory() {
  const size = 65_536, pages = [], tags = [], extras = new Map();
  let length = 0;
  function push(value) {
    const offset = length % size, page = Math.floor(length / size);
    if (offset === 0) { pages.push(new Float64Array(size)); tags.push(new Uint8Array(size)); }
    if (typeof value === 'number') pages[page][offset] = value;
    else if (value === false) tags[page][offset] = 1;
    else if (value === true) tags[page][offset] = 2;
    else if (value === undefined) tags[page][offset] = 3;
    else if (value === null) tags[page][offset] = 4;
    else { tags[page][offset] = 5; extras.set(length, value); }
    length++;
  }
  function get(index) {
    if (index < 0 || index >= length) return undefined;
    const page = Math.floor(index / size), offset = index % size;
    switch (tags[page][offset]) {
      case 1: return false;
      case 2: return true;
      case 3: return undefined;
      case 4: return null;
      case 5: return extras.get(index);
      default: return pages[page][offset];
    }
  }
  const values = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') return length;
      return indexKey(key) ? get(Number(key)) : Reflect.get(target, key, receiver);
    },
    has(target, key) { return indexKey(key) ? Number(key) < length : Reflect.has(target, key); }
  });
  return { push, values };
}
