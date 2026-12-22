# olo-mongo-client

Reads and writes documents in a MongoDB database and returns plain data. It is a thin layer around the official driver that takes care of sessions, retries, logging and closing.

## Installation

```sh
npm install olo-mongo-client
```

The package is ESM only and needs Node 22.24 or newer. It targets the newest version of MongoDB, currently 9.0. The Community Edition is enough.

## Use it in an app

```ts
import { createMongoClient } from 'olo-mongo-client';

const mongo = createMongoClient({
  url: 'mongodb://localhost:27017',
  database: 'content',
  user: 'app',
  password: process.env['MONGO_PASSWORD'] ?? '',
});
await mongo.verify();

await mongo.write([{ type: 'insert', collection: 'notes', document: { _id: 'a', about: 'sam', text: 'A gardener' } }]);
const notes = await mongo.find('notes', { about: 'sam' }, { fields: ['text'], sort: { _id: 1 }, limit: 10 });
// [{ _id: 'a', text: 'A gardener' }]
```

| Option | Meaning | Default |
| --- | --- | --- |
| `url` | The address: `mongodb://` or `mongodb+srv://`, without a login | required |
| `database` | The name of the database | required |
| `user`, `password` | The login. Leave out both for a server without logins. | none |
| `timeout` | Milliseconds until a step is stopped, and until trying again ends | `30_000` |
| `logger` | A logger of [`olo-logger`](https://github.com/seb-luk/olo-logger) | silent |
| `shutdown` | A controller of [`olo-shutdown`](https://github.com/seb-luk/olo-shutdown), which then closes the client | none |

The client connects with the first step. Call `verify` when your app starts, to find a wrong address or login early. Without `shutdown`, call `close` when your app stops.

`verify` also suits a health check, for example with [`olo-system-health`](https://github.com/seb-luk/olo-system-health): `health.check('mongodb', () => mongo.verify())`. It logs at `debug`, so frequent checks don't fill the log.

The log contains the names of collections and of the fields in a filter, but no values.

## Find documents

`find` takes a [filter of MongoDB](https://www.mongodb.com/docs/manual/reference/mql/query-predicates/) as plain data. All results are returned in one list, so use a `limit` if there can be many. `_id` is always part of a document.

**A filter is code.** Check values from outside before you use them. If somebody sends `{ "$ne": null }` where you expect a text, the filter matches everything.

## Write documents

`write` applies changes in the given order and returns a result for each:

```ts
const results = await mongo.write([
  { type: 'insert', collection: 'notes', document: { _id: 'b', text: 'A cook' } },
  { type: 'update', collection: 'notes', filter: { _id: 'a', revision: 3 }, set: { text: 'A mayor' }, unset: ['draft'] },
  { type: 'delete', collection: 'notes', filter: { _id: 'c' } },
]);
// ['done', 'missing', 'done']
```

| Result | Meaning |
| --- | --- |
| `done` | It was applied |
| `missing` | No document matches the filter |
| `taken` | It would break a unique index |

A change that is refused doesn't stop the others. Each change concerns one document, and every new document needs an `_id`.

Create a unique index with `createIndexes`. With `where`, it covers only a part of the documents:

```ts
await mongo.createIndexes('notes', [
  { name: 'draft', fields: { about: 1 }, unique: true, where: { stage: 'draft' } },
]);
```

## Transactions

```ts
await mongo.transaction(async ({ find, write }) => {
  const [note] = await find('notes', { _id: 'a' });
  await write([{ type: 'insert', collection: 'archive', document: { ...note, _id: 'a-1' } }]);
  await write([{ type: 'delete', collection: 'notes', filter: { _id: 'a' } }]);
});
```

If the function throws, nothing is kept, and you get the same error. After a temporary problem, such as a conflict, the function runs again. So it must not change anything outside the database.

A change that breaks a unique index throws here, because MongoDB ends the transaction. `missing` is still a normal result.

Transactions need a replica set, which can consist of one server. `supportsTransactions()` tells whether there is one.

## Values

Documents are JSON values. Names may contain `$` and `.`, except at the top of `set`, where a `.` leads into an object: `{ 'meta.label': 'Sam' }`.

- `undefined` is left out of documents. In a filter or a list, it throws a `TypeError`.
- Dates, `ObjectId` and other types throw a `TypeError`, in both directions. Store times as numbers or ISO texts.
- An integer that is too large for a JavaScript number throws a `RangeError`.

## Errors

A failure of the database or the connection throws a `MongoClientError`:

| `kind` | Meaning |
| --- | --- |
| `constraint` | The data breaks a unique index, in a transaction or in `createIndexes` |
| `tooLarge` | A document has more than 16 MB |
| `unavailable` | There is no connection, no answer in time, or a conflict didn't end in time |
| `denied` | The login is wrong, or rights are missing |
| `failed` | Everything else, such as a mistake in a filter |

`code` is the code of MongoDB, and `cause` the error of the driver. The message can contain values from the database, so don't send it to users.

If `write` throws because the connection broke, some of the changes may have been applied. Read again before you repeat them.
