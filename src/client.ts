import {
  type AnyClientBulkWriteModel,
  type ClientBulkWriteResult,
  type ClientSession,
  type Document,
  MongoClient as Driver,
  MongoClientBulkWriteError,
} from 'mongodb';
import { type Logger, silentLogger } from 'olo-logger';
import type { ShutdownRegistry } from 'olo-shutdown';
import { duplicateKey, MongoClientError, toClientError } from './errors.js';
import {
  checkSize,
  type Fields,
  fromFields,
  type NewDocument,
  type StoredDocument,
  toDocument,
  toFields,
} from './values.js';

/** What `createMongoClient` needs. */
export interface MongoClientOptions {
  /** The address, such as `mongodb://localhost:27017`, without a login. */
  readonly url: string;
  /** The name of the database. */
  readonly database: string;
  /** Leave out both for a server without logins. */
  readonly user?: string;
  readonly password?: string;
  /** Milliseconds until a step is stopped, and until trying again ends. Default: 30 seconds. */
  readonly timeout?: number;
  readonly logger?: Logger;
  /** Closes the client when the app stops. */
  readonly shutdown?: ShutdownRegistry;
}

/** What to return of the documents. */
export interface FindOptions {
  /** The fields to return, besides `_id`. All fields if it is left out. */
  readonly fields?: readonly string[];
  /** Fields to sort by, the most important first: `1` is ascending, `-1` descending. */
  readonly sort?: Readonly<Record<string, 1 | -1>>;
  readonly limit?: number;
}

/** A change to one document. */
export type Change =
  | { readonly type: 'insert'; readonly collection: string; readonly document: NewDocument }
  | {
      readonly type: 'update';
      readonly collection: string;
      /** Finds the document. If several match, only one of them changes. */
      readonly filter: Fields;
      /** The fields to set. `undefined` leaves a field as it is. */
      readonly set?: Fields;
      /** The names of the fields to remove. */
      readonly unset?: readonly string[];
    }
  | { readonly type: 'delete'; readonly collection: string; readonly filter: Fields };

/**
 * What became of a change:
 *
 * - `done`: it was applied
 * - `missing`: no document matches the filter
 * - `taken`: it would break a unique index
 */
export type ChangeResult = 'done' | 'missing' | 'taken';

/**
 * Returns the documents that match a filter.
 *
 * A filter is code. Check values from outside before they go in, because an object such as `{ $ne: null }` in the
 * place of a text matches everything.
 *
 * @example
 * await find('elements', { cluster: 'sam', stage: { $in: ['draft', 'public'] } }, { fields: ['value'] });
 */
export type Find = (collection: string, filter: Fields, options?: FindOptions) => Promise<StoredDocument[]>;

/**
 * Applies changes in the given order, and returns a result for each. A change that is refused doesn't stop the others.
 *
 * In a transaction, a broken unique index throws a `MongoClientError` instead, because the transaction is lost then.
 */
export type Write = (changes: readonly Change[]) => Promise<ChangeResult[]>;

/** What can be done in a transaction. */
export interface Transaction {
  readonly find: Find;
  readonly write: Write;
}

/** An index of a collection. */
export interface Index {
  readonly name: string;
  /** The fields in their order: `1` is ascending, `-1` descending. */
  readonly fields: Readonly<Record<string, 1 | -1>>;
  /** Whether two documents can't have the same values. */
  readonly unique?: boolean;
  /** Limits the index to the documents that match this filter. */
  readonly where?: Fields;
}

/** A connection to a MongoDB database. */
export interface MongoClient {
  readonly find: Find;
  readonly write: Write;

  /**
   * Runs several steps together. If `work` throws, nothing of it is kept, and the error is thrown again.
   *
   * After a temporary problem, such as a conflict, `work` runs again. So it must not change anything outside the
   * database. Throws if the server has no transactions.
   */
  transaction<T>(work: (transaction: Transaction) => Promise<T>): Promise<T>;

  /** Whether the server has transactions, which needs a replica set. */
  supportsTransactions(): Promise<boolean>;

  /** Creates the indexes that don't exist yet, and the collection. */
  createIndexes(collection: string, indexes: readonly Index[]): Promise<void>;

  /** Checks the address, the login and the version. If the server isn't ready yet, it tries again until the timeout. */
  verify(): Promise<void>;

  /** Closes all connections. */
  close(): Promise<void>;
}

const minimumVersion = 9;

/** Checks everything about a change before the first one is sent. */
const toModel = (database: string, change: Change): AnyClientBulkWriteModel<Document> => {
  const namespace = `${database}.${change.collection}`;
  if (change.type === 'insert') {
    return { namespace, name: 'insertOne', document: toDocument(change.document) };
  }
  const filter = toFields(change.filter, 'filter', true);
  if (change.type === 'delete') {
    return { namespace, name: 'deleteOne', filter };
  }
  const { set = {}, unset = [] } = change;
  const update = {
    $set: checkSize(toFields(set)),
    ...(unset.length > 0 && { $unset: Object.fromEntries(unset.map((name) => [name, ''])) }),
  };
  return { namespace, name: 'updateOne', filter, update };
};

/** The results of the first `count` changes, which all reached the database. */
const toResults = (result: ClientBulkWriteResult | undefined, count: number): ChangeResult[] =>
  Array.from({ length: count }, (_, index) => {
    const isDone =
      result?.insertResults?.has(index) ||
      (result?.updateResults?.get(index)?.matchedCount ?? 0) > 0 ||
      (result?.deleteResults?.get(index)?.deletedCount ?? 0) > 0;
    return isDone ? 'done' : 'missing';
  });

const countResults = (results: readonly ChangeResult[]): Record<string, number> =>
  Object.fromEntries(
    (['done', 'missing', 'taken'] as const)
      .map((name) => [name, results.filter((result) => result === name).length] as const)
      .filter(([, count]) => count > 0),
  );

/**
 * Creates a client for a MongoDB database. It connects with the first step, so call `verify` when the app starts.
 *
 * @example
 * const mongo = createMongoClient({ url: 'mongodb://localhost:27017', database: 'content', logger, shutdown });
 * await mongo.verify();
 */
export function createMongoClient(options: MongoClientOptions): MongoClient {
  const { url, database, user, password, timeout = 30_000, logger = silentLogger, shutdown } = options;

  if (/^[^/]*\/\/[^/?]*@/.test(url)) {
    throw new TypeError('olo-mongo-client: the login belongs into "user" and "password", not into the address.');
  }
  if ((user === undefined) !== (password === undefined)) {
    throw new TypeError('olo-mongo-client: a login needs both "user" and "password".');
  }

  // The driver has no limit for a whole operation, so each step has its own.
  const driver = new Driver(url, {
    ...(user !== undefined && password !== undefined && { auth: { username: user, password } }),
    serverSelectionTimeoutMS: timeout,
    connectTimeoutMS: timeout,
    // The server stops first and says why. This is for a server that doesn't answer any more.
    socketTimeoutMS: timeout + 5_000,
    // A read sees every write before it, and what was confirmed isn't lost if a server fails.
    readPreference: 'primary',
    readConcern: { level: 'majority' },
    writeConcern: { w: 'majority', wtimeoutMS: timeout },
  });

  let closing: Promise<void> | undefined;

  /** Sends something to the server. It connects first, because the driver doesn't try again by itself after a failure. */
  const send = async <T>(work: () => Promise<T>): Promise<T> => {
    // The driver would connect again after it was closed.
    if (closing) {
      throw new MongoClientError('unavailable', 'The client is closed.');
    }
    try {
      await driver.connect();
      return await work();
    } catch (error) {
      throw toClientError(error);
    }
  };

  /** `find` and `write`, in a transaction if there is a session. */
  const createSteps = (log: Logger, session?: ClientSession): Transaction => {
    const inSession = session ? { session } : {};

    const find: Find = (collection, filter, { fields, sort, limit } = {}) =>
      log.run('mongo.find', { attributes: { collection, filter: Object.keys(filter) } }, async (op) => {
        const query = toFields(filter, 'filter', true);
        const documents = await send(() =>
          driver
            .db(database)
            .collection(collection)
            .find(query, {
              ...inSession,
              maxTimeMS: timeout,
              ...(fields && { projection: Object.fromEntries(['_id', ...fields].map((name) => [name, 1])) }),
              ...(sort && { sort: Object.entries(sort) }),
              ...(limit !== undefined && { limit }),
            })
            .toArray(),
        );
        op.succeed({ documents: documents.length });
        return documents.map((document) => fromFields(document) as StoredDocument);
      });

    const write: Write = (changes) => {
      const collections = [...new Set(changes.map(({ collection }) => collection))];
      return log.run('mongo.write', { attributes: { collections } }, async (op) => {
        const models = changes.map((change) => toModel(database, change));
        const results: ChangeResult[] = [];
        // The driver stops at the first change that is refused. The next round continues behind it.
        while (results.length < models.length) {
          const rest = models.slice(results.length);
          await send(async () => {
            try {
              const result = await driver.bulkWrite(rest, {
                ...inSession,
                maxTimeMS: timeout,
                ordered: true,
                verboseResults: true,
              });
              results.push(...toResults(result, rest.length));
            } catch (error) {
              const [failure] = error instanceof MongoClientBulkWriteError ? error.writeErrors : [];
              if (session || failure?.[1].code !== duplicateKey) {
                throw error;
              }
              const { partialResult } = error as MongoClientBulkWriteError;
              results.push(...toResults(partialResult, failure[0]), 'taken');
            }
          });
        }
        op.succeed(countResults(results));
        return results;
      });
    };

    return { find, write };
  };

  let hasTransactions: boolean | undefined;
  const supportsTransactions = async (): Promise<boolean> => {
    if (hasTransactions === undefined) {
      const hello = await send(() => driver.db(database).command({ hello: 1 }));
      hasTransactions = typeof hello['setName'] === 'string' || hello['msg'] === 'isdbgrid';
    }
    return hasTransactions;
  };

  const transaction = <T>(work: (transaction: Transaction) => Promise<T>): Promise<T> =>
    logger.run('mongo.transaction', async (op) => {
      if (!(await supportsTransactions())) {
        throw new MongoClientError(
          'failed',
          'The server has no transactions, because it is not part of a replica set.',
        );
      }
      const end = Date.now() + timeout;
      const session = driver.startSession();
      let lastFailure: { readonly error: unknown } | undefined;

      /** Runs `work` once. After a failure, the transaction is lost, even if `work` catches the error. */
      const attempt = async (): Promise<T> => {
        if (lastFailure && Date.now() > end) {
          // As a `MongoClientError`, which the driver doesn't recognise, so it stops trying again.
          throw lastFailure.error;
        }
        lastFailure = undefined;
        const steps = createSteps(op, session);
        let last: Promise<unknown> = Promise.resolve();
        /** The driver can't run steps of a transaction at the same time, so they wait for each other. */
        const enqueue = <R>(step: () => Promise<R>): Promise<R> => {
          const next = last.then(async () => {
            if (lastFailure) {
              throw lastFailure.error;
            }
            try {
              return await step();
            } catch (error) {
              lastFailure = { error };
              throw error;
            }
          });
          last = next.catch(() => undefined);
          return next;
        };

        const getFailure = (): { readonly error: unknown } | undefined => lastFailure;
        try {
          const result = await work({
            find: (...input) => enqueue(() => steps.find(...input)),
            write: (...input) => enqueue(() => steps.write(...input)),
          });
          await last;
          const failure = getFailure();
          if (failure) {
            throw failure.error;
          }
          return result;
        } catch (error) {
          await last;
          // The driver recognises temporary problems only by its own errors.
          throw error instanceof MongoClientError && error.cause !== undefined ? error.cause : error;
        }
      };

      try {
        return await session.withTransaction(attempt, {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority', wtimeoutMS: timeout },
          maxCommitTimeMS: timeout,
        });
      } catch (error) {
        throw toClientError(error);
      } finally {
        await session.endSession();
      }
    });

  const close = (): Promise<void> => {
    closing ??= driver.close();
    return closing;
  };
  const removeTask = shutdown?.add('mongo.close', close, { phase: 'disconnect' });

  return Object.freeze({
    ...createSteps(logger),
    transaction,
    supportsTransactions,

    createIndexes: (collection: string, indexes: readonly Index[]) =>
      logger.run('mongo.createIndexes', { attributes: { collection, indexes: indexes.map(({ name }) => name) } }, () =>
        send(async () => {
          if (indexes.length > 0) {
            await driver
              .db(database)
              .collection(collection)
              .createIndexes(
                indexes.map(({ name, fields, unique, where }) => ({
                  name,
                  key: new Map(Object.entries(fields)),
                  ...(unique && { unique }),
                  ...(where && { partialFilterExpression: toFields(where, 'where', true) }),
                })),
              );
          }
        }),
      ),

    verify: () =>
      // A health check calls it every few seconds, which would fill the log.
      logger.run('mongo.verify', { level: 'debug' }, async () => {
        const { version } = await send(async () => {
          // Needs a login if the server has logins, unlike the version.
          await driver.db(database).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
          return driver.db(database).command({ buildInfo: 1 });
        });
        if (Number.parseInt(version, 10) < minimumVersion) {
          throw new MongoClientError('failed', `MongoDB ${minimumVersion}.0 is needed, but the server has ${version}.`);
        }
      }),

    close: () => {
      removeTask?.();
      return close();
    },
  });
}
