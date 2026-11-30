import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockPostWebtracking = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../src/flushers/sls-transport.js', () => ({
  postWebtracking: (...args: unknown[]) => mockPostWebtracking(...args),
  persistFailedLogs: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(),
  }),
}));

import { QoderApiSlsSender } from '../../../src/pipeline/flusher/qoder-api/qoder-api-sls-sender.js';
import { OS_USER } from '../../../src/utils/network-utils.js';

describe('QoderApiSlsSender host tags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the login name even when host identity tags are disabled', async () => {
    const sender = new QoderApiSlsSender({
      flusherConfig: {
        Type: 'flusher_sls',
        Endpoint: 'cn-hangzhou.log.aliyuncs.com',
        Project: 'test-project',
        Logstore: 'test-logstore',
      },
      configName: 'qoder-api',
      failedLogDir: '/tmp/test-failed',
      dataDir: '/tmp/test-data',
      hostSn: 'C02SERIAL',
      hostIdentityTags: false,
    });
    sender.enqueue([{ event: 'turn' }]);
    await sender.flush();

    const tags = mockPostWebtracking.mock.calls[0][2].tags as Record<string, string>;
    expect(tags).not.toHaveProperty('__sn__');
    expect(tags).not.toHaveProperty('__mac__');
    if (OS_USER) expect(tags.__os_user__).toBe(OS_USER);
    else expect(tags).not.toHaveProperty('__os_user__');
  });
});
