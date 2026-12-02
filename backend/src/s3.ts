import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3Client = new S3Client({
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY || 'rustfsadmin',
    secretAccessKey: process.env.S3_SECRET_KEY || 'rustfs_password'
  },
  endpoint: process.env.S3_ENDPOINT || 'http://localhost:9000',
  forcePathStyle: true, // Needed for RustFS and other local S3-compatible services
});

const bucketName = process.env.S3_BUCKET || 'scrumby';

export async function getPresignedPutUrl(key: string, contentType: string, expiresIn = 3600, immutable = false): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: bucketName,
    Key: key,
    ContentType: contentType,
    ...(immutable ? { IfNoneMatch: '*' } : {}),
  });
  return getSignedUrl(s3Client, command, { expiresIn });
}

export async function getPresignedGetUrl(key: string, expiresIn = 3600): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: bucketName,
    Key: key,
  });
  return getSignedUrl(s3Client, command, { expiresIn });
}

import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';

export async function initS3() {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: bucketName }));
    console.log(`[S3] Bucket ${bucketName} exists.`);
  } catch (err: any) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
      console.log(`[S3] Creating bucket ${bucketName}...`);
      try {
        await s3Client.send(new CreateBucketCommand({ Bucket: bucketName }));
        console.log(`[S3] Bucket ${bucketName} created.`);
      } catch (createErr) {
        console.error(`[S3] Failed to create bucket:`, createErr);
      }
    } else {
      console.error(`[S3] Error checking bucket:`, err);
    }
  }
}

export { s3Client };

export async function objectSize(key: string): Promise<number | undefined> {
  try {
    const result = await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return result.ContentLength;
  } catch (error: any) {
    if (error.$metadata?.httpStatusCode === 404 || error.name === 'NotFound' || error.name === 'NoSuchKey') return undefined;
    throw error;
  }
}
