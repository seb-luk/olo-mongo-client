import { BSON } from 'mongodb';
import { isPlainObject, type JsonValue } from 'olo-platform';
import { MongoClientError } from './errors.js';

/** Fields with JSON values, for a filter or an update. A name with a `.` leads into an object. */
export type Fields = Readonly<Record<string, unknown>>;

/** A document to store. `undefined` is left out. */
export type NewDocument = Fields & { readonly _id: string | number };

/** A document as it is returned. Only `_id` is there for sure if `fields` were chosen. */
export type StoredDocument = Readonly<Record<string, JsonValue>> & { readonly _id: string | number };

/** The largest document that MongoDB stores, in bytes. */
export const maxDocumentSize = 16 * 1024 * 1024;

const describe = (value: unknown): string => {
  if (typeof value === 'number') {
    return String(value);
  }
  return typeof value === 'object' && value !== null ? (value.constructor?.name ?? 'object') : typeof value;
};

const join = (path: string, name: string): string => (path === '' ? name : `${path}.${name}`);

/**
 * Checks that a value is JSON, and returns a copy for the driver, which would store more than that.
 *
 * `undefined` is left out of an object, except in a filter: a condition that disappears would match everything.
 */
export function toValue(value: unknown, path: string, isFilter = false): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    // `Array.from` also visits the gaps of a list.
    return Array.from(value, (item, index) => toValue(item, `${path}[${index}]`, isFilter));
  }
  if (isPlainObject(value)) {
    return toFields(value, path, isFilter);
  }
  throw new TypeError(`olo-mongo-client: "${path}" isn't a JSON value, but ${describe(value)}.`);
}

/** Checks the fields of a document, a filter or an update. */
export const toFields = (fields: Fields, path = '', isFilter = false): { [key: string]: JsonValue } =>
  Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => isFilter || value !== undefined)
      .map(([name, value]) => [name, toValue(value, join(path, name), isFilter)]),
  );

/** Checks a whole document before anything is sent. */
export function toDocument(document: NewDocument): { [key: string]: JsonValue } {
  const { _id: id } = document;
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw new TypeError('olo-mongo-client: a document needs a text or a number as "_id".');
  }
  return checkSize(toFields(document));
}

/** The driver finds a document that is too large only after it may have written others. */
export function checkSize<T extends object>(value: T): T {
  const size = BSON.calculateObjectSize(value);
  if (size > maxDocumentSize) {
    throw new MongoClientError('tooLarge', `A document has ${size} bytes, but only ${maxDocumentSize} are possible.`);
  }
  return value;
}

/** Turns a returned value into a JSON value. */
export function fromValue(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => fromValue(item, `${path}[${index}]`));
  }
  if (isPlainObject(value)) {
    return fromFields(value, path);
  }
  // The driver returns a `Long` only if a number can't hold it.
  if (value instanceof BSON.Long) {
    throw new RangeError(`olo-mongo-client: the integer in "${path}" is too large for a number.`);
  }
  throw new TypeError(`olo-mongo-client: "${path}" isn't a JSON value, but ${describe(value)}.`);
}

export const fromFields = (fields: object, path = ''): { [key: string]: JsonValue } =>
  Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, fromValue(value, join(path, name))]));
