import { S3Client, PutObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

/**
 * Cloudflare R2 storage for PDF files.
 * Images (banners, covers, receipts, thumbnails) stay on Cloudinary.
 *
 * Required env vars:
 *   R2_ACCOUNT_ID         Cloudflare account id
 *   R2_ACCESS_KEY_ID      R2 API token access key
 *   R2_SECRET_ACCESS_KEY  R2 API token secret
 *   R2_BUCKET             bucket name
 *   R2_PUBLIC_URL         public base URL of the bucket (r2.dev URL or custom domain), no trailing slash
 */

const {
  R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET,
  R2_PUBLIC_URL,
} = process.env;

const publicBase = (R2_PUBLIC_URL ?? '').replace(/\/+$/, '');

export const isR2Configured = (): boolean =>
  !!(R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET && publicBase);

let client: S3Client | null = null;
function getClient(): S3Client {
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID as string,
        secretAccessKey: R2_SECRET_ACCESS_KEY as string,
      },
    });
  }
  return client;
}

/** True when the URL points at a file in our R2 bucket. */
export const isR2Url = (url: string | null | undefined): url is string =>
  !!url && !!publicBase && url.startsWith(`${publicBase}/`);

/** Upload a PDF buffer to R2 under `pdfs/<key>` and return its public URL. */
export async function uploadPdfToR2(buffer: Buffer, key: string): Promise<string> {
  const objectKey = `pdfs/${key}`;
  await getClient().send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: objectKey,
      Body: buffer,
      ContentType: 'application/pdf',
      CacheControl: 'public, max-age=31536000, immutable',
    })
  );
  return `${publicBase}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
}

/** Delete R2 objects by their public URLs (best effort; errors are logged, not thrown). */
export async function deleteR2Objects(urls: (string | null | undefined)[]): Promise<void> {
  const keys = urls
    .filter(isR2Url)
    .map((u) => decodeURIComponent(u.slice(publicBase.length + 1)));
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    try {
      await getClient().send(
        new DeleteObjectsCommand({
          Bucket: R2_BUCKET,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        })
      );
    } catch (err) {
      console.error('[r2.delete]', err);
    }
  }
}

/** Total size and object count of the R2 bucket (lists every object; fine for small buckets). */
export async function getR2BucketUsage(): Promise<{ bucket: string; publicUrl: string; objects: number; bytes: number }> {
  let token: string | undefined;
  let objects = 0;
  let bytes = 0;
  do {
    const page = await getClient().send(
      new ListObjectsV2Command({ Bucket: R2_BUCKET, ContinuationToken: token, MaxKeys: 1000 })
    );
    for (const o of page.Contents ?? []) {
      objects++;
      bytes += o.Size ?? 0;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return { bucket: R2_BUCKET as string, publicUrl: publicBase, objects, bytes };
}
