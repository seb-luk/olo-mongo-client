import { createLogger, memoryOutput } from 'olo-logger';
import { createShutdown } from 'olo-shutdown';
import { describe, expect, it } from 'vitest';
import { createMongoClient } from './index.js';

/** Nothing listens on this port. */
const options = { url: 'mongodb://127.0.0.1:1', database: 'test', timeout: 300 };

describe('options', () => {
  it.each(['mongodb://sam:secret@localhost', 'mongodb+srv://sam@example.org/db', 'mongodb://a,sam:x@b:1/?tls=true'])(
    'refuses a login in the address %s, and does not repeat it',
    (url) => {
      const create = () => createMongoClient({ ...options, url });
      expect(create).toThrow('the login belongs into "user" and "password"');
      expect(create).not.toThrow(/secret/);
    },
  );

  it('needs a whole login', () => {
    expect(() => createMongoClient({ ...options, user: 'sam' })).toThrow('both "user" and "password"');
  });
});

describe('without a server', () => {
  it('is created anyway, and reports that the server is unavailable', async () => {
    const client = createMongoClient(options);
    const error = { name: 'MongoClientError', kind: 'unavailable', cause: expect.any(Error) };
    const change = { type: 'insert', collection: 'a', document: { _id: 1 } } as const;
    // Each of them, also after another one has failed.
    await expect(client.find('a', {})).rejects.toMatchObject(error);
    await expect(client.write([change])).rejects.toMatchObject(error);
    await expect(client.verify()).rejects.toMatchObject(error);
    await expect(client.transaction(({ find }) => find('a', {}))).rejects.toMatchObject(error);
    await expect(client.createIndexes('a', [{ name: 'a', fields: { a: 1 } }])).rejects.toMatchObject(error);
    await client.close();
  });

  it('checks everything before it connects', async () => {
    const client = createMongoClient(options);
    await expect(client.find('a', { at: new Date() })).rejects.toThrow(TypeError);
    const insert = { type: 'insert', collection: 'a', document: { _id: 1 } } as const;
    const wrong = { type: 'delete', collection: 'a', filter: { _id: undefined } } as const;
    await expect(client.write([insert, wrong])).rejects.toThrow('"filter._id"');
    await client.close();
  });

  it('has nothing to do for no changes', async () => {
    const client = createMongoClient(options);
    expect(await client.write([])).toEqual([]);
    await client.close();
  });

  it('logs a failure', async () => {
    const output = memoryOutput();
    const client = createMongoClient({ ...options, logger: createLogger({ app: 'test', outputs: [output] }) });
    await client.find('a', { name: 'secret' }).catch(() => undefined);
    expect(output.records).toMatchObject([
      { operation: 'mongo.find', outcome: 'failed', attributes: { collection: 'a', filter: ['name'] } },
    ]);
    expect(JSON.stringify(output.records)).not.toContain('secret');
    await client.close();
  });
});

describe('close', () => {
  it('runs with the shutdown of the app, and stays closed', async () => {
    const shutdown = createShutdown();
    const client = createMongoClient({ ...options, shutdown });
    expect(await shutdown.run('test')).toMatchObject({ ok: true });
    await expect(client.find('a', {})).rejects.toThrow('The client is closed.');
  });

  it('removes the shutdown task, and can be repeated', async () => {
    const output = memoryOutput();
    const shutdown = createShutdown({ logger: createLogger({ app: 'test', outputs: [output] }) });
    const client = createMongoClient({ ...options, shutdown });
    await client.close();
    await client.close();
    await shutdown.run('test');
    expect(output.records.map(({ operation }) => operation)).not.toContain('mongo.close');
  });
});
