/** Reads one file out of a multipart/form-data request (busboy). */
import busboy from 'busboy';
import { Readable } from 'stream';

import { FILE_SIZE_LIMITS } from './uploads.config';

export type ParsedFile = { filename: string; mimeType: string; buffer: Buffer };

export function parseMultipartFile(
  req: Request,
  fieldName = 'file',
  sizeLimit = FILE_SIZE_LIMITS.AVATAR
): Promise<ParsedFile> {
  return new Promise((resolve, reject) => {
    const contentType = req.headers.get('content-type') || '';
    if (!contentType.includes('multipart/form-data')) {
      reject(new Error('Invalid multipart body'));
      return;
    }

    let resolved = false;
    const finish = (err?: Error, result?: ParsedFile) => {
      if (resolved) return;
      resolved = true;
      if (err) reject(err);
      else if (result) resolve(result);
      else reject(new Error('No file uploaded'));
    };

    const bb = busboy({
      headers: { 'content-type': contentType },
      limits: { fileSize: sizeLimit, files: 1 },
    });

    bb.on('file', (name, stream, info) => {
      if (name !== fieldName) {
        stream.resume();
        return;
      }
      const { filename, mimeType } = info;
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('limit', () => finish(new Error('File size limit exceeded')));
      stream.on('end', () => {
        if (stream.truncated) {
          finish(new Error('File size limit exceeded'));
          return;
        }
        finish(undefined, {
          filename: filename || 'unknown',
          mimeType: mimeType || 'application/octet-stream',
          buffer: Buffer.concat(chunks),
        });
      });
      stream.on('error', (err: unknown) =>
        finish(err instanceof Error ? err : new Error(String(err)))
      );
    });

    bb.on('error', (err: unknown) =>
      finish(err instanceof Error ? err : new Error(String(err)))
    );
    bb.on('close', () => {
      if (!resolved) finish(new Error('No file uploaded'));
    });

    if (!req.body) {
      finish(new Error('No request body'));
      return;
    }
    const nodeStream = Readable.fromWeb(req.body as import('stream/web').ReadableStream);
    nodeStream.pipe(bb);
  });
}
