import {
  type Document,
  MongoClientBulkWriteError,
  MongoError,
  MongoNetworkError,
  MongoNotConnectedError,
  MongoServerSelectionError,
  MongoTopologyClosedError,
} from 'mongodb';

/**
 * What went wrong:
 *
 * - `constraint`: the data breaks a unique index
 * - `tooLarge`: a document is larger than MongoDB allows
 * - `unavailable`: there is no connection, no answer in time, or a temporary problem didn't end in time
 * - `denied`: the login is wrong, or rights are missing
 * - `failed`: everything else, such as a mistake in a filter
 */
export type MongoErrorKind = 'constraint' | 'tooLarge' | 'unavailable' | 'denied' | 'failed';

/** The code for a value that a unique index has already. */
export const duplicateKey = 11000;

const kinds: ReadonlyMap<unknown, MongoErrorKind> = new Map<unknown, MongoErrorKind>([
  [duplicateKey, 'constraint'],
  [10334, 'tooLarge'], // BSONObjectTooLarge
  [13, 'denied'], // Unauthorized
  [18, 'denied'], // AuthenticationFailed
  [50, 'unavailable'], // MaxTimeMSExpired
  [64, 'unavailable'], // WriteConcernTimeout
]);

const isConnectionError = (error: MongoError): boolean =>
  error instanceof MongoNetworkError ||
  error instanceof MongoServerSelectionError ||
  error instanceof MongoTopologyClosedError ||
  error instanceof MongoNotConnectedError;

const getKind = (error: MongoError, code: unknown): MongoErrorKind => {
  const known = kinds.get(code);
  if (known) {
    return known;
  }
  // The driver checks the size of some documents itself, and reports it without a code.
  if (error.message.includes('exceeds the max bson object size')) {
    return 'tooLarge';
  }
  const isTemporary = error.hasErrorLabel('TransientTransactionError') || error.hasErrorLabel('RetryableWriteError');
  return isTemporary || isConnectionError(error) ? 'unavailable' : 'failed';
};

/**
 * A failure that the database or the connection reported. The error of the driver is the `cause`.
 *
 * The message can contain values from the database. It belongs in the log, not in an answer to a user.
 */
export class MongoClientError extends Error {
  override readonly name = 'MongoClientError';
  readonly kind: MongoErrorKind;
  /** The code of MongoDB, such as `11000`, if there is one. */
  readonly code: number | undefined;

  constructor(
    kind: MongoErrorKind,
    message: string,
    options: { readonly code?: number; readonly cause?: unknown } = {},
  ) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    this.kind = kind;
    this.code = options.code;
  }
}

/**
 * Wraps an error of the driver. Any other error stays as it is.
 *
 * For several writes, the driver puts the real error into another one, which has neither its code nor its labels.
 */
export const toClientError = (error: unknown): unknown => {
  if (!(error instanceof MongoError)) {
    return error;
  }
  if (error instanceof MongoClientBulkWriteError) {
    const [failure]: Document[] = [...error.writeErrors.values(), ...error.writeConcernErrors];
    if (failure) {
      const code = failure['code'] as number;
      return new MongoClientError(getKind(error, code), String(failure['message'] ?? failure['errmsg']), {
        code,
        cause: error,
      });
    }
    if (error.cause instanceof MongoError) {
      return toClientError(error.cause);
    }
  }
  const code = typeof error.code === 'number' ? error.code : undefined;
  return new MongoClientError(getKind(error, code), error.message, {
    ...(code !== undefined && { code }),
    cause: error,
  });
};
