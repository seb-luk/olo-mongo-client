import { connect, createServer } from 'node:net';
import { MongoClient as Driver } from 'mongodb';
import { createLogger, memoryOutput } from 'olo-logger';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Change, createMongoClient, type MongoClient } from './index.js';

// See compose.yaml in the root of the monorepo for the databases.
const {
  MONGO_TEST_URL: setUrl,
  MONGO_SINGLE_TEST_URL: singleUrl,
  MONGO_TEST_PASSWORD: password = 'olo-test-only',
  CI,
} = process.env;
if (!setUrl || !singleUrl) {
  if (CI) {
    throw new Error('MONGO_TEST_URL or MONGO_SINGLE_TEST_URL is missing. These specs must not be skipped in CI.');
  }
  console.warn('Specs with a database are skipped. Set MONGO_TEST_URL and MONGO_SINGLE_TEST_URL to run them.');
}

const collection = 'things';
const insert = (_id: string | number, fields: object = {}): Change => ({
  type: 'insert',
  collection,
  document: { _id, ...fields },
});
const update = (filter: object, set: object, unset: string[] = []): Change => ({
  type: 'update',
  collection,
  filter: { ...filter },
  set: { ...set },
  unset,
});
const remove = (filter: object): Change => ({ type: 'delete', collection, filter: { ...filter } });

const set = { url: setUrl as string, database: 'olo-mongo-client-set' };
const single = { url: singleUrl as string, database: 'olo-mongo-client-single', user: 'olo', password };

/** Deletes the database of these specs, also what an earlier run has left. The client itself can't do that. */
const drop = async ({ url, database, user }: typeof set & { user?: string }) => {
  const driver = new Driver(url, user === undefined ? {} : { auth: { username: user, password } });
  await driver.db(database).dropDatabase();
  await driver.close();
};

const describeClient = (name: string, options: typeof set) => {
  describe.skipIf(!options.url)(name, () => {
    let client: MongoClient;
    const all = () => client.find(collection, {}, { sort: { _id: 1 } });

    beforeAll(async () => {
      await drop(options);
      client = createMongoClient(options);
      await client.verify();
      await client.createIndexes(collection, [
        { name: 'slot', fields: { slot: 1, stage: 1 }, unique: true, where: { stage: { $in: ['draft', 'public'] } } },
      ]);
    }, 60_000);
    const clear = async () => client.write((await all()).map(({ _id }) => remove({ _id })));
    beforeEach(clear);
    afterAll(async () => {
      await client.close();
      await drop(options);
    });

    it('stores and returns JSON values, also with names that mean something to the database', async () => {
      const value = { $set: 1, 'a.b': { $gt: 2 }, '': null, big: Number.MAX_SAFE_INTEGER, float: 2.5, list: [[], {}] };
      expect(await client.write([insert('a', { value }), insert(2, { value: 1 })])).toEqual(['done', 'done']);
      expect(await client.find(collection, { _id: 'a' })).toEqual([{ _id: 'a', value }]);
      // The same in an update.
      expect(await client.write([update({ _id: 2 }, { value })])).toEqual(['done']);
      expect(await client.find(collection, { _id: 2 })).toEqual([{ _id: 2, value }]);
    });

    it('finds by a filter, with chosen fields, an order and a limit', async () => {
      await client.write([1, 2, 3, 4].map((_id) => insert(_id, { even: _id % 2 === 0, n: { a: -_id, b: 0 } })));
      expect(await client.find(collection, { even: true }, { fields: ['n.a'], sort: { 'n.a': 1 } })).toEqual([
        { _id: 4, n: { a: -4 } },
        { _id: 2, n: { a: -2 } },
      ]);
      expect(await client.find(collection, { _id: { $gt: 1 } }, { fields: [], sort: { _id: 1 }, limit: 2 })).toEqual([
        { _id: 2 },
        { _id: 3 },
      ]);
      expect(await client.find(collection, { _id: 9 })).toEqual([]);
      expect(await client.find('nothing', {})).toEqual([]);
    });

    it('changes only what is given', async () => {
      await client.write([insert(1, { a: 1, b: { c: 1, d: 1 }, e: 1 })]);
      await client.write([update({ _id: 1 }, { 'b.c': 2, a: undefined }, ['e'])]);
      expect(await all()).toEqual([{ _id: 1, a: 1, b: { c: 2, d: 1 } }]);
      // Nothing to change is no failure.
      expect(await client.write([update({ _id: 1 }, { a: 1 }), update({ _id: 1 }, {})])).toEqual(['done', 'done']);
    });

    it('returns a result for each change, and continues after one that is refused', async () => {
      await client.write([insert(1, { slot: 'a', stage: 'draft', revision: 1 })]);
      expect(
        await client.write([
          insert(2, { slot: 'a', stage: 'draft' }),
          insert(3, { slot: 'b', stage: 'draft' }),
          update({ _id: 1, revision: 7 }, { revision: 8 }),
          insert(3),
          update({ _id: 3 }, { slot: 'a' }),
          update({ _id: 1, revision: 1 }, { revision: 2 }),
          remove({ _id: 9 }),
          remove({ _id: 3 }),
        ]),
      ).toEqual(['taken', 'done', 'missing', 'taken', 'taken', 'done', 'missing', 'done']);
      expect(await all()).toEqual([{ _id: 1, slot: 'a', stage: 'draft', revision: 2 }]);
    });

    it('keeps the order, so that a value can make room for the next', async () => {
      await client.write([
        insert('old', { slot: 'a', stage: 'public' }),
        insert('new', { slot: 'a', stage: 'draft' }),
        // The index doesn't cover these.
        insert('older', { slot: 'a', stage: 'removed' }),
      ]);
      const makeRoom = update({ _id: 'old' }, { stage: 'removed' });
      const publish = update({ _id: 'new' }, { stage: 'public' });
      expect(await client.write([publish, makeRoom])).toEqual(['taken', 'done']);
      await client.write([update({ _id: 'old' }, { stage: 'public' })]);
      expect(await client.write([makeRoom, publish])).toEqual(['done', 'done']);
    });

    it('handles many changes', async () => {
      const many = Array.from({ length: 3000 }, (_, index) => insert(index % 2990, { text: 'x'.repeat(20_000) }));
      const results = await client.write(many);
      expect(results.filter((result) => result === 'done')).toHaveLength(2990);
      expect(results.slice(2990)).toEqual(Array(10).fill('taken'));
      expect(await client.find(collection, {}, { fields: [] })).toHaveLength(2990);
    }, 60_000);

    it('lets only one of several take a place', async () => {
      const changes = Array.from({ length: 10 }, (_, index) => insert(index, { slot: 'a', stage: 'draft' }));
      const results = await Promise.all(changes.map((change) => client.write([change])));
      expect(results.flat().filter((result) => result === 'done')).toHaveLength(1);
    });

    it('writes nothing if a document is too large', async () => {
      const large = insert(2, { text: 'x'.repeat(17_000_000) });
      await expect(client.write([insert(1), large])).rejects.toMatchObject({ kind: 'tooLarge' });
      expect(await all()).toEqual([]);
      // Only the server can know how large the document gets.
      await client.write([insert(1, { a: 'x'.repeat(9_000_000) })]);
      await expect(client.write([update({ _id: 1 }, { b: 'x'.repeat(9_000_000) })])).rejects.toMatchObject({
        kind: 'tooLarge',
      });
    });

    it('creates indexes only once, and refuses one that the data breaks', async () => {
      const index = { name: 'n', fields: { n: 1 }, unique: true } as const;
      const other = `${collection}-indexes`;
      const change = (_id: number): Change => ({ type: 'insert', collection: other, document: { _id, n: 1 } });
      await client.write([change(1), change(2)]);
      await expect(client.createIndexes(other, [index])).rejects.toMatchObject({ kind: 'constraint', code: 11000 });
      await client.write([{ type: 'delete', collection: other, filter: { _id: 2 } }]);
      await client.createIndexes(other, [index]);
      await client.createIndexes(other, [index]);
      await client.createIndexes(other, []);
      expect(await client.write([change(2)])).toEqual(['taken']);
    });

    it('reports a mistake in a filter, and one step that takes too long', async () => {
      await expect(client.find(collection, { $wrong: 1 })).rejects.toMatchObject({ kind: 'failed', code: 2 });
      await client.write([insert(1)]);
      const impatient = createMongoClient({ ...options, timeout: 500 });
      const slow = { $where: 'sleep(5000) || true' };
      const error = { name: 'MongoClientError', kind: 'unavailable', code: 50 };
      await expect(impatient.find(collection, slow)).rejects.toMatchObject(error);
      await expect(impatient.write([update(slow, { a: 1 })])).rejects.toMatchObject(error);
      await impatient.close();
    }, 20_000);

    it('logs names, but no values', async () => {
      const output = memoryOutput();
      const logged = createMongoClient({ ...options, logger: createLogger({ app: 'test', outputs: [output] }) });
      await logged.write([insert('secret'), insert('secret'), remove({ _id: 'secret-2' })]);
      await logged.find(collection, { _id: 'secret' });
      await logged.close();
      expect(output.records).toMatchObject([
        {
          operation: 'mongo.write',
          outcome: 'success',
          attributes: { collections: [collection] },
          result: { done: 1, taken: 1, missing: 1 },
        },
        { operation: 'mongo.find', attributes: { collection, filter: ['_id'] }, result: { documents: 1 } },
      ]);
      expect(JSON.stringify(output.records)).not.toContain('secret');
    });
  });
};

describeClient('with a replica set', set);
describeClient('with a single server', single);

describe.skipIf(!setUrl)('transactions', () => {
  let client: MongoClient;
  const all = () => client.find(collection, {}, { sort: { _id: 1 } });
  const options = { ...set, database: 'olo-mongo-client-transactions' };

  beforeAll(async () => {
    await drop(options);
    client = createMongoClient(options);
    await client.createIndexes(collection, [{ name: 'slot', fields: { slot: 1 }, unique: true }]);
  });
  const clear = async () => client.write((await all()).map(({ _id }) => remove({ _id })));
  beforeEach(clear);
  afterAll(async () => {
    await client.close();
    await drop(options);
  });

  it('keeps everything or nothing', async () => {
    expect(await client.supportsTransactions()).toBe(true);
    const own = new Error('own');
    const failing = client.transaction(async ({ find, write }) => {
      expect(await write([insert(1, { slot: 1 }), remove({ _id: 9 })])).toEqual(['done', 'missing']);
      expect(await find(collection, {})).toHaveLength(1);
      // Nobody else sees it yet.
      expect(await all()).toEqual([]);
      throw own;
    });
    await expect(failing).rejects.toBe(own);
    expect(await all()).toEqual([]);

    const result = await client.transaction(async ({ write }) =>
      write([insert(1, { slot: 1 }), insert(2, { slot: 2 })]),
    );
    expect(result).toEqual(['done', 'done']);
    expect(await all()).toHaveLength(2);
  });

  it('is lost after a broken index, even if the work goes on', async () => {
    const constraint = { name: 'MongoClientError', kind: 'constraint', code: 11000 };
    let attempts = 0;
    const promise = client.transaction(async ({ find, write }) => {
      attempts += 1;
      await expect(write([insert(1, { slot: 1 }), insert(2, { slot: 1 })])).rejects.toMatchObject(constraint);
      await expect(find(collection, {})).rejects.toMatchObject(constraint);
      return 'ignored';
    });
    await expect(promise).rejects.toMatchObject(constraint);
    expect(attempts).toBe(1);
    expect(await all()).toEqual([]);
  });

  it('runs steps one after the other, also those that nobody waits for', async () => {
    await client.transaction(async ({ write }) => {
      await Promise.all([1, 2, 3].map((id) => write([insert(id, { slot: id })])));
      void write([insert(4, { slot: 4 })]);
    });
    expect(await all()).toHaveLength(4);
  });

  it('runs the work again after a conflict', async () => {
    await client.write([insert(1, { slot: 1, n: 0 })]);
    let attempts = 0;
    const raise = () =>
      client.transaction(async ({ find, write }) => {
        attempts += 1;
        const [document] = await find(collection, { _id: 1 });
        await write([update({ _id: 1 }, { n: Number(document?.['n']) + 1 })]);
      });
    await Promise.all(Array.from({ length: 5 }, raise));
    expect(await all()).toEqual([{ _id: 1, slot: 1, n: 5 }]);
    expect(attempts).toBeGreaterThan(5);
  }, 30_000);

  it('gives up when a conflict does not end in time', async () => {
    await client.write([insert(1, { slot: 1 })]);
    const impatient = createMongoClient({ ...options, timeout: 700 });
    let attempts = 0;
    const promise = impatient.transaction(async ({ find, write }) => {
      attempts += 1;
      await find(collection, { _id: 1 });
      // Somebody else is always faster.
      await client.write([update({ _id: 1 }, { by: attempts })]);
      await write([update({ _id: 1 }, { by: 'me' })]);
    });
    await expect(promise).rejects.toMatchObject({ name: 'MongoClientError', kind: 'unavailable', code: 112 });
    expect(attempts).toBeGreaterThan(1);
    await impatient.close();
  }, 30_000);

  it('logs its steps as a part of it', async () => {
    const output = memoryOutput();
    const logged = createMongoClient({ ...options, logger: createLogger({ app: 'test', outputs: [output] }) });
    await logged.transaction(({ write }) => write([insert(1)]));
    await logged.close();
    const [step, transaction] = output.records;
    expect(step).toMatchObject({ operation: 'mongo.write', parentId: transaction?.spanId });
    expect(transaction).toMatchObject({ operation: 'mongo.transaction', outcome: 'success' });
  });
});

describe.skipIf(!singleUrl)('a single server', () => {
  it('logs verify at debug, because health checks call it often', async () => {
    const levels = async (level: 'info' | 'debug') => {
      const output = memoryOutput({ level });
      const logged = createMongoClient({ ...single, logger: createLogger({ app: 'test', outputs: [output] }) });
      await logged.verify();
      await logged.close();
      return output.records.map((record) => [record.operation, record.level]);
    };
    expect(await levels('info')).toEqual([]);
    expect(await levels('debug')).toEqual([['mongo.verify', 'debug']]);
  });

  it('has no transactions, and says so before the work starts', async () => {
    const client = createMongoClient(single);
    expect(await client.supportsTransactions()).toBe(false);
    let hasRun = false;
    const promise = client.transaction(async () => {
      hasRun = true;
    });
    await expect(promise).rejects.toThrow('has no transactions');
    expect(hasRun).toBe(false);
    await client.close();
  });

  it.each([
    ['a wrong login', { ...single, password: 'wrong' }],
    ['a missing login', { url: single.url, database: single.database }],
  ])('reports %s', async (_, options) => {
    const stranger = createMongoClient(options);
    await expect(stranger.verify()).rejects.toMatchObject({ kind: 'denied' });
    await expect(stranger.write([insert(1)])).rejects.toMatchObject({ kind: 'denied' });
    await stranger.close();
  });
});

describe.skipIf(!setUrl)('a server that comes and goes', () => {
  it('is used again as soon as it is there', async () => {
    const { hostname, port } = new URL(set.url);
    const sockets = new Set<{ destroy(): void }>();
    const proxy = createServer((socket) => {
      const target = connect(Number(port), hostname);
      for (const one of [socket, target]) {
        sockets.add(one);
        one.on('error', () => undefined);
      }
      socket.pipe(target).pipe(socket);
    });
    const listen = (at: number) => new Promise<void>((resolve) => proxy.listen(at, '127.0.0.1', resolve));
    const stop = () =>
      new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
      });

    await listen(0);
    const address = proxy.address();
    const own = typeof address === 'object' && address ? address.port : 0;
    await stop();
    const client = createMongoClient({
      url: `mongodb://127.0.0.1:${own}/?directConnection=true`,
      database: set.database,
      timeout: 1500,
    });
    const read = () => client.find(collection, { _id: 'nobody' });
    // It isn't there from the start, and once more later.
    await expect(read()).rejects.toMatchObject({ kind: 'unavailable' });
    await listen(own);
    expect(await read()).toEqual([]);
    await stop();
    await expect(read()).rejects.toMatchObject({ kind: 'unavailable' });
    await listen(own);
    expect(await read()).toEqual([]);
    await client.close();
    await stop();
  }, 30_000);
});
