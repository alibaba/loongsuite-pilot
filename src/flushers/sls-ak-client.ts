import ALY from '@alicloud/log';
import type { SlsEndpoint } from '../types/index.js';

type SdkRequest = (
  verb: string,
  project: string | undefined,
  path: string,
  queries: Record<string, unknown>,
  body: Buffer | null,
  headers: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Promise<unknown>;

/** The SDK has no CNAME option; inject the routing header before its signer runs. */
export function createSlsAkClient(endpoint: SlsEndpoint, userAgent: string): ALY {
  const client = new ALY({
    accessKeyId: endpoint.accessKeyId ?? '',
    accessKeySecret: endpoint.accessKeySecret ?? '',
    endpoint: endpoint.endpoint.replace(/\/+$/, ''),
    userAgent,
  } as any);
  if (endpoint.isCname === true) {
    const sdk = client as ALY & { _request: SdkRequest };
    const request = sdk._request.bind(sdk);
    sdk._request = (verb, project, path, queries, body, headers, options) => request(
      verb, undefined, path, queries, body,
      { ...headers, 'x-log-project': project ?? endpoint.project }, options,
    );
  }
  return client;
}
