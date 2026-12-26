import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { uploadResumable, uploadSimple } from '../src/http.js';
import { scanRemote } from '../src/sync.js';

describe('cli audit fixes', () => {
  it('encodes non-ASCII x-file-name in uploadSimple', async () => {
    let seenHeaders = null;
    const fakeClient = {
      uploadTimeoutMs: 5000,
      async putBytes(_path, _data, opts) {
        seenHeaders = opts.headers;
        return { status: 201, payload: { node: { id: 'n1', name: '测试报告.txt' } } };
      },
    };
    await uploadSimple(fakeClient, {
      parentId: null,
      name: '测试报告.txt',
      bytes: Buffer.from('abc'),
      contentType: 'text/plain',
    });
    assert.equal(seenHeaders['x-file-name'], encodeURIComponent('测试报告.txt'));
  });

  it('throws ABORTED in uploadResumable when signal is aborted instead of calling /complete', async () => {
    let completedCalled = false;
    const controller = new AbortController();
    controller.abort();
    const fakeClient = {
      uploadTimeoutMs: 5000,
      async post(path) {
        if (path.endsWith('/complete')) completedCalled = true;
        return { upload: { id: 's1', size: 131072, chunkSize: 65536, receivedChunks: [] } };
      },
    };
    await assert.rejects(
      () => uploadResumable(fakeClient, {
        filePath: 'unused',
        name: 'file.bin',
        parentId: null,
        size: 131072,
        chunkSize: 65536,
        signal: controller.signal,
      }),
      (err) => err.code === 'ABORTED',
    );
    assert.equal(completedCalled, false);
  });

  it('rejects unsafe remote node names containing path traversal in scanRemote', async () => {
    const fakeClient = {
      async get() {
        return {
          nodes: [{ id: 'n1', name: '../evil.txt', kind: 'file', size: 5, blobHash: 'a'.repeat(64), version: 1 }],
        };
      },
    };
    await assert.rejects(
      () => scanRemote(fakeClient, '/'),
      (err) => err.code === 'UNSAFE_NAME',
    );
  });
});
