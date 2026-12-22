/**
 * Reads and writes documents in MongoDB and returns plain data.
 *
 * The design is in `architecture.md`.
 */

export {
  type Change,
  type ChangeResult,
  createMongoClient,
  type Find,
  type FindOptions,
  type Index,
  type MongoClient,
  type MongoClientOptions,
  type Transaction,
  type Write,
} from './client.js';
export { MongoClientError, type MongoErrorKind } from './errors.js';
export type { Fields, NewDocument, StoredDocument } from './values.js';
