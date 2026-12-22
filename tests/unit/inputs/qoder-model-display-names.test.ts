import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClientType } from '../../../src/types/index.js';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';
import { QoderModelCatalog, type Edition } from '../../../src/inputs/qoder-trace/model-catalog.js';
import { QoderModelDisplayNames } from '../../../src/inputs/qoder-trace/model-display-names.js';
import { buildTestEntry } from '../../helpers/fixture-builder.js';

const req = 'gen_ai.request.model';
const res = 'gen_ai.response.model';
function entry(request: string, response?: string, time = Date.now()) {
  return buildTestEntry({ [req]: request, [res]: response, time_unix_nano: String(time * 1e6) });
}

afterEach(() => vi.restoreAllMocks());

describe('Qoder display names', () => {
  it('uses the owning edition for every Qoder input, even with shared event types', async () => {
    const read = vi.fn(async (edition: Edition) => new Map([['cmodel', edition === 'global' ? 'Global' : 'CN']]));
    const resolver = new QoderModelDisplayNames({ read });
    const types = Object.values(ClientType).filter(type => type.startsWith('qoder'));
    await Promise.all(types.map(async type => {
      const e = entry('cmodel', 'cmodel');
      await resolver.apply(type, [e]);
      const label = type.includes('-cn') ? 'CN' : 'Global';
      expect([e[req], e[res]]).toEqual([label, label]);
    }));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('preserves misses, tiers, existing display names and missing responses independently', async () => {
    const read = vi.fn(async () => new Map([['cmodel', 'Cantus'], ['qmodel_38max', 'Qwen3.8-Max']]));
    const resolver = new QoderModelDisplayNames({ read });
    const other = entry('cmodel', 'cmodel');
    await resolver.apply(ClientType.Codex, [other]);
    await resolver.apply(ClientType.Qoder, [entry('auto', 'unknown_model')]);
    expect(read).not.toHaveBeenCalled();
    expect(other[req]).toBe('cmodel');
    const rows = [entry('cmodel'), entry('qmodel_38max', 'provider-id'), entry('auto', 'cmodel'),
      entry('unknown_model', 'zmodel'), entry('Cantus', 'Qwen3.8-Max')];
    const expected = structuredClone(rows);
    expected[0][req] = 'Cantus';
    expected[1][req] = 'Qwen3.8-Max';
    expected[2][res] = 'Cantus';
    await resolver.apply(ClientType.Qoder, rows);
    expect(rows).toEqual(expected);
  });

  it('refreshes a rolling alias, drops unavailable mappings and does not rename old backfills', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1800000000000);
    const read = vi.fn().mockResolvedValueOnce(new Map([['gmodel_latest', 'GLM-5.4']]))
      .mockResolvedValueOnce(new Map([['gmodel_latest', 'GLM-5.5']])).mockRejectedValue(new Error('unavailable'));
    const resolver = new QoderModelDisplayNames({ read });
    const sample = async () => {
      const row = entry('gmodel_latest', 'gmodel_latest');
      await resolver.apply(ClientType.QoderApp, [row]);
      return row;
    };
    const first = await sample();
    expect(first[req]).toBe('GLM-5.4');
    clock.mockReturnValue(Date.now() + 60_001);
    expect((await sample())[res]).toBe('GLM-5.5');
    expect(first[req]).toBe('GLM-5.4');
    const past = entry('gmodel_latest', undefined, Date.now() - 3600_000);
    await resolver.apply(ClientType.Qoder, [past]);
    expect(past[req]).toBe('gmodel_latest');
    clock.mockReturnValue(Date.now() + 60_001);
    expect((await sample())[req]).toBe('gmodel_latest');
    expect((await sample())[res]).toBe('gmodel_latest');
    expect(read).toHaveBeenCalledTimes(3);
  });
});

// Include the Electron pickle header, padding, and a nonzero relative offset.
function archive(edition: Edition) {
  const body = Buffer.from(JSON.stringify({ values: { modelPresentations: { models: {
    cmodel: { label: { en: 'Cantus' } }, gmodel_latest: { label: { en: 'GLM-5.4' } },
    auto: { label: { en: 'Something' } }, qmodel: { label: { en: 'unknown_model' } },
  } } } }));
  let file: object = { size: body.length, offset: '3' };
  for (const name of ['bundle.json', edition + '-prod', 'qoder-text', 'out']) file = { files: { [name]: file } };
  const index = Buffer.from(JSON.stringify(file));
  const header = Buffer.alloc(16 + Math.ceil(index.length / 4) * 4);
  [4, header.length - 8, header.length - 12, index.length].forEach((v, i) => header.writeUInt32LE(v, 4 * i));
  index.copy(header, 16);
  return Buffer.concat([header, Buffer.alloc(3), body]);
}

describe('Qoder local catalog', () => {
  it('reads only the matching App resource and current IDE system records, failing open on corrupt data', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qoder-catalog-'));
    const db = join(root, 'state.vscdb');
    const app = join(root, 'app.asar');
    const catalog = new QoderModelCatalog(() => ({ db, archives: [app] }));
    const Database = loadDatabaseSync()!;
    try {
      expect((await catalog.read('global')).size).toBe(0);
      writeFileSync(app, archive('global'));
      expect((await catalog.read('cn')).size).toBe(0);
      expect(Object.fromEntries(await catalog.read('global'))).toEqual({ cmodel: 'Cantus', gmodel_latest: 'GLM-5.4' });
      const writer = new Database(db);
      try {
        writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)');
        const update = writer.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)');
        const cache = 'aicoding.modelConfigs.cache.assistant';
        update.run(cache, JSON.stringify([
          { source: 'system', name: 'gmodel_latest', displayName: 'GLM-5.5' },
          { source: 'system', name: 'qmodel_38max', displayName: 'Qwen3.8-Max' },
          { source: 'custom', name: 'cmodel', displayName: 'private' },
        ]));
        expect(Object.fromEntries(await catalog.read('global'))).toEqual({
          cmodel: 'Cantus', gmodel_latest: 'GLM-5.5', qmodel_38max: 'Qwen3.8-Max',
        });
        update.run(cache, '{');
        expect((await catalog.read('global')).get('gmodel_latest')).toBe('GLM-5.4');
      } finally { writer.close(); }
      writeFileSync(app, archive('global').subarray(0, 20));
      expect((await catalog.read('global')).size).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
