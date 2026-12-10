import { describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SlsFlusher } from '../../../src/flushers/sls-flusher.js';
import { buildSlsProjectUrl, postApiKeyLogStoreLogs, postWebtracking } from '../../../src/flushers/sls-transport.js';
import type { SlsEndpoint, SlsFlusherConfig, SlsMode } from '../../../src/types/index.js';
import { buildTestEntry } from '../../helpers/fixture-builder.js';

interface CapturedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function withGateway(fn: (endpoint: string, requests: CapturedRequest[]) => Promise<void>, statuses = [200]): Promise<void> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = statuses[Math.min(requests.length - 1, statuses.length - 1)];
      res.setHeader('content-type', 'application/json');
      res.end(res.statusCode >= 400 ? '{"errorCode":"ServerBusy","errorMessage":"retry"}' : '{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('gateway did not bind');
  try {
    await fn(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function expectSignedProject(request: CapturedRequest): void {
  const headers = request.headers;
  // The SDK appends '?' for its empty query object; its canonical resource omits it.
  const resource = request.url.replace(/\?$/, '');
  const canonicalHeaders = Object.keys(headers)
    .filter(key => key.startsWith('x-log-') || key.startsWith('x-acs-'))
    .sort()
    .map(key => `${key}:${String(headers[key]).trim()}\n`)
    .join('');
  const prefix = `POST\n${headers['content-md5']}\n${headers['content-type']}\n${headers.date}\n`;
  const expected = crypto.createHmac('sha1', 'test-secret')
    .update(`${prefix}${canonicalHeaders}${resource}`).digest('base64');
  expect(headers.authorization).toBe(`LOG test-ak:${expected}`);
  const withoutProject = crypto.createHmac('sha1', 'test-secret')
    .update(`${prefix}${canonicalHeaders.replace('x-log-project:business-project\n', '')}${resource}`).digest('base64');
  expect(headers.authorization).not.toBe(`LOG test-ak:${withoutProject}`);
  expect(headers['content-md5']).toBe(crypto.createHash('md5').update(request.body).digest('hex').toUpperCase());
}

describe('SLS custom domain routing', () => {
  it('preserves the configured host, port and path only when isCname is true', () => {
    expect(buildSlsProjectUrl('https://gateway.example:8443/pilot/', 'project', '/logstores/logs/track', true))
      .toBe('https://gateway.example:8443/pilot/logstores/logs/track');
    expect(buildSlsProjectUrl('https://cn-hangzhou.log.aliyuncs.com', 'project', '/logstores/logs/track'))
      .toBe('https://project.cn-hangzhou.log.aliyuncs.com/logstores/logs/track');
    expect(buildSlsProjectUrl('https://cn-hangzhou.log.aliyuncs.com', 'project', '/logstores/logs/track', false))
      .toBe('https://project.cn-hangzhou.log.aliyuncs.com/logstores/logs/track');
  });

  it.each(['ak', 'apiKey', 'webtracking'] as const)('routes normal and raw %s writes to the gateway with x-log-project', async mode => {
    await withGateway(async (url, requests) => {
      const endpoint: SlsEndpoint = {
        name: 'custom', endpoint: url, isCname: true, project: 'business-project', logstore: 'events',
        kind: 'trace', mode, accessKeyId: 'test-ak', accessKeySecret: 'test-secret', apiKey: 'test-api-key',
      };
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-cname-'));
      const config: SlsFlusherConfig = {
        enabled: true, endpoint: url, mode: mode as SlsMode, accessKeyId: '', accessKeySecret: '', apiKey: '',
        endpoints: [endpoint], batchMaxSize: 20, flushIntervalMs: 60_000, serviceNamePrefix: '',
        retry: { retryMaxAttempts: 1 },
      };
      const flusher = new SlsFlusher(config, dataDir, 'test');
      try {
        await flusher.send(buildTestEntry({ 'gen_ai.agent.type': 'cursor' }));
        await flusher.flush();
        await flusher.sendRaw('custom-route-test', { message: 'raw' });
        expect(requests).toHaveLength(2);
        for (const request of requests) {
          expect(request.headers.host).toBe(new URL(url).host);
          expect(request.headers['x-log-project']).toBe('business-project');
          expect(request.url.replace(/\?$/, '')).toBe(mode === 'webtracking' ? '/logstores/events/track' : '/logstores/events/shards/lb');
          if (mode === 'ak') expectSignedProject(request);
          if (mode === 'apiKey') expect(request.headers.authorization).toBe('Bearer test-api-key');
        }
      } finally {
        await flusher.shutdown();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });

  it.each(['apiKey', 'webtracking'] as const)('preserves project headers and gateway path across shared %s retries', async mode => {
    await withGateway(async (endpoint, requests) => {
      const config = {
        endpoint: `${endpoint}/proxy/`, isCname: true, project: 'business-project', logstore: 'events',
        maxRetries: 2, retryBaseDelayMs: 1, timeoutMs: 1000,
      };
      if (mode === 'apiKey') {
        await postApiKeyLogStoreLogs({ ...config, apiKey: 'test-api-key' }, {
          logs: [{ timestamp: 1_782_820_111, content: { message: 'cname' } }],
        });
      } else {
        await postWebtracking(config, [{ message: 'cname' }]);
      }
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request.headers.host).toBe(new URL(endpoint).host);
        expect(request.headers['x-log-project']).toBe('business-project');
        expect(request.url).toBe(mode === 'apiKey' ? '/proxy/logstores/events/shards/lb' : '/proxy/logstores/events/track');
      }
    }, [500, 200]);
  });
});
