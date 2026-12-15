import { randomUUID } from "node:crypto";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

/**
 * GH-27: where uploaded files live (S3-compatible: SeaweedFS in infra/compose). Keys are random, never built from a file name. Reused
 * later by the claim attachments, the proofs and the slips. Nothing here serves a file: no reader exists until the virus scan (#215).
 */
export interface FileStore {
  /** A new random key under `prefix` (`contact/<uuid>`). */
  newKey(prefix: string): string;
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Removes the object; a missing object is not an error. */
  delete(key: string): Promise<void>;
}

/** GH-230: reads an object back (the staff read of a failure photo). Separate from `FileStore`, which only writes. */
export interface FileReader {
  /** The object's bytes. Throws `FileStoreUnavailable` when the store cannot be reached, a plain Error when the object is missing. */
  get(key: string): Promise<Buffer>;
}

/** Thrown when the store cannot be reached or refuses a write: the route answers 503 PROVIDER_UNAVAILABLE. */
export class FileStoreUnavailable extends Error {
  constructor(cause?: unknown) {
    super("file store unavailable", { cause });
  }
}

const isNoSuchBucket = (error: unknown): boolean =>
  (error as { name?: string; Code?: string }).name === "NoSuchBucket" ||
  (error as { Code?: string }).Code === "NoSuchBucket";

export const newFileKey = (prefix: string): string => `${prefix}/${randomUUID()}`;

export type S3Config = {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
};

/** The real store: one bucket, path-style addressing (SeaweedFS), short timeouts so a dead store answers 503 quickly. */
export class S3FileStore implements FileStore, FileReader {
  private readonly client: S3Client;
  constructor(
    private readonly config: S3Config,
    timeouts: { connectMs: number; requestMs: number } = { connectMs: 2_000, requestMs: 15_000 },
  ) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
      maxAttempts: 2,
      requestHandler: {
        connectionTimeout: timeouts.connectMs,
        requestTimeout: timeouts.requestMs,
      },
    });
  }

  newKey(prefix: string): string {
    return newFileKey(prefix);
  }

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    const send = () =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          ContentLength: bytes.length,
        }),
      );
    try {
      await send();
    } catch (error) {
      // Review S2: the bucket may be missing (the store was not ready at boot, or its volume was made again while the api ran):
      // make it once and send the object once more. Any other failure, and a second failure, is the store being unavailable.
      if (!isNoSuchBucket(error)) throw new FileStoreUnavailable(error);
      try {
        await this.ensureBucket();
        await send();
      } catch (retry) {
        throw new FileStoreUnavailable(retry);
      }
    }
  }

  async get(key: string): Promise<Buffer> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );
      return Buffer.from(
        await (out.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray(),
      );
    } catch (error) {
      // A row that points at a missing object is a bug or a lost file, not an outage: it is a 500, never a 503.
      if ((error as { name?: string }).name === "NoSuchKey")
        throw new Error(`object missing: ${key}`, { cause: error });
      throw new FileStoreUnavailable(error);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
    } catch (error) {
      throw new FileStoreUnavailable(error);
    }
  }

  /**
   * Review B1: the bucket exists before the first upload. Called at boot and again by `put` when the store answers NoSuchBucket: a missing bucket is
   * created (idempotent; staging and the laptop start with none); a store that cannot be reached is logged by the caller, and uploads
   * answer 503 until it is back.
   */
  async ensureBucket(): Promise<"exists" | "created"> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.config.bucket }));
      return "exists";
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status !== 404) throw new FileStoreUnavailable(error);
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.config.bucket }));
      return "created";
    } catch (error) {
      throw new FileStoreUnavailable(error);
    }
  }

  /** For the tests: whether an object exists. */
  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
      return true;
    } catch (error) {
      if ((error as { name?: string }).name === "NotFound") return false;
      throw error;
    }
  }

  destroy(): void {
    this.client.destroy();
  }
}

/** For the unit tests: a map, and a switch that makes it fail like a store that is down. */
export class MemoryFileStore implements FileStore, FileReader {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();
  down = false;
  failDelete = false;
  newKey(prefix: string): string {
    return newFileKey(prefix);
  }
  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    if (this.down) throw new FileStoreUnavailable();
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType });
  }
  async get(key: string): Promise<Buffer> {
    if (this.down) throw new FileStoreUnavailable();
    const object = this.objects.get(key);
    if (!object) throw new Error(`object missing: ${key}`);
    return Buffer.from(object.bytes);
  }
  async delete(key: string): Promise<void> {
    if (this.down || this.failDelete) throw new FileStoreUnavailable();
    this.objects.delete(key);
  }
}
