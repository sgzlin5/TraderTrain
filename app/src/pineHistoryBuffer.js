import { t as tr } from './i18n.js';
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
    if (index < start) throw new Error(tr('pineHistory.err.limit', { limit: limit.toLocaleString() }));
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
        if (!Number.isSafeInteger(next) || next < start) throw new RangeError(tr('pineHistory.err.rollback'));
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

const CAPTURE_PAGE = 65_536;
const CAPTURE_TUPLE_ELEMENT_PAGE = 65_536;
const MAX_CAPTURE_EXTRAS = 200_000;

/** A secondary security context must retain its requested expression for
 * time alignment, even while its own working history is bounded. Numeric
 * values and numeric/boolean/NA tuples use fixed-size typed pages; only
 * genuinely complex Pine values retain identity in the bounded extras map. */
export function captureHistory() {
  const pages = [], tags = [], tupleOffsets = [], tupleLengths = [], extras = new Map();
  const tupleValues = [], tupleTags = [];
  let length = 0, tupleLength = 0;

  function ensureTuplePage(index) {
    const page = Math.floor(index / CAPTURE_TUPLE_ELEMENT_PAGE);
    while (tupleValues.length <= page) {
      tupleValues.push(new Float64Array(CAPTURE_TUPLE_ELEMENT_PAGE));
      tupleTags.push(new Uint8Array(CAPTURE_TUPLE_ELEMENT_PAGE));
    }
  }
  function appendTupleElement(value) {
    const index = tupleLength++;
    ensureTuplePage(index);
    const page = Math.floor(index / CAPTURE_TUPLE_ELEMENT_PAGE);
    const offset = index % CAPTURE_TUPLE_ELEMENT_PAGE;
    const tag = typeof value === 'number' ? 0 : value === false ? 1 : value === true ? 2 :
      value === undefined ? 3 : value === null ? 4 : -1;
    if (tag === 0) tupleValues[page][offset] = value;
    tupleTags[page][offset] = tag;
  }
  function compactTuple(value) {
    if (!Array.isArray(value) || value.length > 255) return false;
    for (const item of value) {
      if (typeof item === 'number' || item === false || item === true || item === undefined || item === null) continue;
      return false;
    }
    return true;
  }
  function push(value) {
    const offset = length % CAPTURE_PAGE, page = Math.floor(length / CAPTURE_PAGE);
    if (offset === 0) {
      pages.push(null);
      tags.push(new Uint8Array(CAPTURE_PAGE));
      tupleOffsets.push(new Uint32Array(CAPTURE_PAGE));
      tupleLengths.push(new Uint8Array(CAPTURE_PAGE));
    }
    if (typeof value === 'number') {
      if (!pages[page]) pages[page] = new Float64Array(CAPTURE_PAGE);
      pages[page][offset] = value;
    } else if (value === false) tags[page][offset] = 1;
    else if (value === true) tags[page][offset] = 2;
    else if (value === undefined) tags[page][offset] = 3;
    else if (value === null) tags[page][offset] = 4;
    else if (compactTuple(value)) {
      const start = tupleLength;
      for (const item of value) appendTupleElement(item);
      tags[page][offset] = 6;
      tupleOffsets[page][offset] = start;
      tupleLengths[page][offset] = value.length;
    } else {
      if (extras.size >= MAX_CAPTURE_EXTRAS) {
        throw new Error(tr('pineHistory.err.tooManyExtras', { max: MAX_CAPTURE_EXTRAS.toLocaleString() }));
      }
      tags[page][offset] = 5;
      extras.set(length, value);
    }
    length++;
  }
  function getTuple(start, count) {
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      const index = start + i;
      const page = Math.floor(index / CAPTURE_TUPLE_ELEMENT_PAGE);
      const offset = index % CAPTURE_TUPLE_ELEMENT_PAGE;
      switch (tupleTags[page][offset]) {
        case 1: out[i] = false; break;
        case 2: out[i] = true; break;
        case 3: out[i] = undefined; break;
        case 4: out[i] = null; break;
        default: out[i] = tupleValues[page][offset];
      }
    }
    return out;
  }
  function get(index) {
    if (index < 0 || index >= length) return undefined;
    const page = Math.floor(index / CAPTURE_PAGE), offset = index % CAPTURE_PAGE;
    switch (tags[page][offset]) {
      case 1: return false;
      case 2: return true;
      case 3: return undefined;
      case 4: return null;
      case 5: return extras.get(index);
      case 6: return getTuple(tupleOffsets[page][offset], tupleLengths[page][offset]);
      default: return pages[page] ? pages[page][offset] : undefined;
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
