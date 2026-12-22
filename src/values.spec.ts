import { Binary, Decimal128, Long, ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { fromFields, maxDocumentSize, type NewDocument, toDocument, toFields } from './values.js';

describe('to the database', () => {
  it('keeps JSON values', () => {
    const document = { _id: 'a', text: 'Süß', whole: 3, float: 2.5, no: false, nothing: null, list: [1, ['a', {}]] };
    expect(toDocument(document)).toEqual(document);
  });

  it('leaves out undefined in an object', () => {
    expect(Object.keys(toDocument({ _id: 1, a: undefined, b: { c: undefined } }))).toEqual(['_id', 'b']);
    expect(toDocument({ _id: 1, b: { c: undefined } })['b']).toEqual({});
  });

  it("doesn't let a condition of a filter disappear", () => {
    expect(() => toFields({ id: undefined }, 'filter', true)).toThrow('"filter.id" isn\'t a JSON value, but undefined');
    expect(() => toFields({ $or: [{ a: { $gt: undefined } }] }, 'filter', true)).toThrow('"filter.$or[0].a.$gt"');
  });

  it('keeps names that mean something elsewhere', () => {
    const value = JSON.parse('{"$set": 1, "a.b": 2, "": 3, "__proto__": {"a": 1}}');
    const result = toDocument({ _id: 1, value })['value'];
    expect(JSON.stringify(result)).toBe(JSON.stringify(value));
  });

  it.each([
    ['a date', { a: [new Date()] }, '"a[0]" isn\'t a JSON value, but Date'],
    ['not a number', { a: { b: Number.NaN } }, '"a.b" isn\'t a JSON value, but NaN'],
    ['undefined in a list', { a: [1, undefined] }, '"a[1]" isn\'t a JSON value, but undefined'],
    // biome-ignore lint/suspicious/noSparseArray: It is what the spec is about.
    ['a gap in a list', { a: [1, , 2] }, '"a[1]" isn\'t a JSON value, but undefined'],
    ['a function', { a: () => 1 }, 'function'],
    ['a type of the driver', { a: new ObjectId() }, 'ObjectId'],
  ])('rejects %s', (_, fields, message) => {
    expect(() => toDocument({ _id: 1, ...fields })).toThrow(message);
  });

  it('needs an id', () => {
    for (const id of [undefined, null, { a: 1 }, new ObjectId()]) {
      expect(() => toDocument({ _id: id } as unknown as NewDocument)).toThrow('as "_id"');
    }
  });

  it('rejects a document that is too large', () => {
    const large = { _id: 1, text: 'x'.repeat(maxDocumentSize) };
    expect(() => toDocument(large)).toThrow(expect.objectContaining({ kind: 'tooLarge' }));
  });
});

describe('from the database', () => {
  it('keeps JSON values', () => {
    const document = { _id: 'a', nothing: null, list: [1, { b: 'c' }] };
    expect(fromFields(document)).toEqual(document);
  });

  it.each([
    ['ObjectId', new ObjectId()],
    ['Date', new Date()],
    ['Binary', new Binary()],
    ['Decimal128', new Decimal128('1')],
  ])('rejects %s, and names the field', (name, value) => {
    expect(() => fromFields({ a: [{ b: value }] })).toThrow(`"a[0].b" isn't a JSON value, but ${name}`);
  });

  it('rejects an integer that a number would round', () => {
    expect(() => fromFields({ a: Long.fromBigInt(2n ** 60n) })).toThrow(RangeError);
  });
});
