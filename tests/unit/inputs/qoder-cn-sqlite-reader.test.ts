import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSql as runSql, hasNodeSqlite } from '../../helpers/sqlite-fixture.mjs';
import { SQLITE_SYNC_PAGE } from '../../../src/utils/node-sqlite.ts';

let tmpHome: string = os.tmpdir();

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => tmpHome,
    default: { ...actual, homedir: () => tmpHome },
  };
});

const { readCnAttachedImagePathsForRequestIds, readCnIdeRequestClocks, readSqliteTokensForSession } =
  await import('../../../src/inputs/qoder-cn-trace/sqlite-token-reader.js');

/** Standalone-app layout: <app-support>/<dirName>/SharedClientCache/cache/db/local.db */
function appSupportDbPath(dirName = 'QoderCN'): string {
  const root = process.platform === 'darwin'
    ? path.join(tmpHome, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? path.join(tmpHome, 'AppData', 'Roaming')
      : path.join(tmpHome, '.config');
  return path.join(root, dirName, 'SharedClientCache', 'cache', 'db', 'local.db');
}

/** IDE plugin layout: ~/.qoder-cn/shared_client/cache/db/local.db (probed first) */
function sharedClientDbPath(): string {
  return path.join(tmpHome, '.qoder-cn', 'shared_client', 'cache', 'db', 'local.db');
}

async function createDb(p: string): Promise<string> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await createSchema(p);
  return p;
}

// On Windows the reader resolves app-support from %APPDATA%; redirect it into the temp home.
const originalAppData = process.env.APPDATA;

let dbPath: string;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qodercn-sqlite-test-'));
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');
  }
  // Default fixture uses the standalone-app layout (the layout originally supported).
  dbPath = await createDb(appSupportDbPath());
});

afterEach(async () => {
  if (process.platform === 'win32') {
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
  }
  try { await fs.rm(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe.skipIf(!hasNodeSqlite())('readSqliteTokensForSession (qoder-cn)', () => {
  it('returns an empty result when no candidate DB is accessible', async () => {
    await fs.rm(dbPath, { force: true });
    const result = await readSqliteTokensForSession('sess-x');
    expect(result.rows).toEqual([]);
    expect(result.matchedDbPath).toBeNull();
  });

  it('maps token_info, message_id, session_id, model_info to SqliteTokenData', async () => {
    await insertRow(dbPath, {
      id: 'msg-1', session_id: 'sess-1', request_id: 'req-1', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 100, completion_tokens: 20, cached_tokens: 80 }),
      model_info: JSON.stringify({ model_key: 'qwen-plus' }),
      gmt_create: 1_780_000_000_000,
    });

    const { rows } = await readSqliteTokensForSession('sess-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'sess-1',
      messageId: 'msg-1',
      requestId: 'req-1',
      gmtCreate: 1_780_000_000_000,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 80,
      model: 'qwen-plus',
    });
  });

  it('reads the configured model only as request evidence when the assistant model is absent', async () => {
    await insertRecord(dbPath, {
      request_id: 'req-2',
      session_id: 'sess-2',
      extra: JSON.stringify({ modelConfig: { key: 'auto' } }),
    });
    await insertRow(dbPath, {
      id: 'msg-2', session_id: 'sess-2', request_id: 'req-2', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 1, completion_tokens: 2, cached_tokens: 0 }),
      model_info: '{"foo":"bar"}',
      gmt_create: 1_780_000_001_000,
    });

    const { rows, requestModels } = await readSqliteTokensForSession('sess-2');
    expect(rows[0].model).toBeUndefined();
    expect(rows[0].inputTokens).toBe(1);
    expect(requestModels).toEqual([
      { messageId: 'msg-2', requestId: 'req-2', gmtCreate: 1_780_000_001_000, model: 'auto' },
    ]);
  });

  it('reads the request model even without token usage', async () => {
    await insertRecord(dbPath, {
      request_id: 'req-model-only', session_id: 'sess-model-only',
      extra: JSON.stringify({ modelConfig: { key: 'qfmodel' } }),
    });
    await insertRow(dbPath, {
      id: 'msg-model-only', session_id: 'sess-model-only', request_id: 'req-model-only', role: 'assistant',
      token_info: '', gmt_create: 1_780_000_001_001,
    });

    const result = await readSqliteTokensForSession('sess-model-only');
    expect(result.rows).toEqual([]);
    expect(result.requestModels).toEqual([
      { messageId: 'msg-model-only', requestId: 'req-model-only', gmtCreate: 1_780_000_001_001, model: 'qfmodel' },
    ]);
    expect(result.matchedDbPath).toBe(dbPath);
  });

  it('filters out rows with both token counts zero', async () => {
    await insertRow(dbPath, {
      id: 'msg-3', session_id: 'sess-3', request_id: 'req-3', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }),
      gmt_create: 1_780_000_002_000,
    });
    const result = await readSqliteTokensForSession('sess-3');
    expect(result.rows).toEqual([]);
    expect(result.matchedDbPath).toBeNull();
  });

  it('ignores non-assistant rows', async () => {
    await insertRow(dbPath, {
      id: 'msg-4', session_id: 'sess-4', request_id: 'req-4', role: 'user',
      token_info: JSON.stringify({ prompt_tokens: 5, completion_tokens: 5, cached_tokens: 0 }),
      gmt_create: 1_780_000_003_000,
    });
    expect((await readSqliteTokensForSession('sess-4')).rows).toEqual([]);
  });

  it('orders results by gmt_create ascending', async () => {
    await insertRow(dbPath, {
      id: 'msg-5a', session_id: 'sess-5', request_id: 'req-5a', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 10, completion_tokens: 1, cached_tokens: 0 }),
      gmt_create: 1_780_000_005_000,
    });
    await insertRow(dbPath, {
      id: 'msg-5b', session_id: 'sess-5', request_id: 'req-5b', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 20, completion_tokens: 2, cached_tokens: 0 }),
      gmt_create: 1_780_000_004_000,
    });

    const { rows } = await readSqliteTokensForSession('sess-5');
    expect(rows.map(r => r.messageId)).toEqual(['msg-5b', 'msg-5a']);
  });
});

describe.skipIf(!hasNodeSqlite())('readSqliteTokensForSession candidate probing (qoder-cn)', () => {
  it('reads tokens from the IDE plugin layout when it is the only layout present', async () => {
    await fs.rm(path.dirname(dbPath), { recursive: true, force: true });
    const pluginDb = await createDb(sharedClientDbPath());
    await insertRow(pluginDb, {
      id: 'msg-p', session_id: 'sess-plugin', request_id: 'req-p', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 11, completion_tokens: 3, cached_tokens: 0 }),
      gmt_create: 1_780_000_010_000,
    });

    const result = await readSqliteTokensForSession('sess-plugin');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].inputTokens).toBe(11);
    expect(result.matchedDbPath).toBe(pluginDb);
  });

  it('reads tokens from the standalone-app layout when it is the only layout present', async () => {
    await insertRow(dbPath, {
      id: 'msg-s', session_id: 'sess-standalone', request_id: 'req-s', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 22, completion_tokens: 4, cached_tokens: 0 }),
      gmt_create: 1_780_000_011_000,
    });

    const result = await readSqliteTokensForSession('sess-standalone');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].inputTokens).toBe(22);
    expect(result.matchedDbPath).toBe(dbPath);
  });

  it('reads tokens from the spaced app-support directory variant', async () => {
    await fs.rm(path.dirname(dbPath), { recursive: true, force: true });
    const spacedDb = await createDb(appSupportDbPath('Qoder CN'));
    await insertRow(spacedDb, {
      id: 'msg-sp', session_id: 'sess-spaced', request_id: 'req-sp', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 66, completion_tokens: 8, cached_tokens: 0 }),
      gmt_create: 1_780_000_016_000,
    });

    const result = await readSqliteTokensForSession('sess-spaced');
    expect(result.rows).toHaveLength(1);
    expect(result.matchedDbPath).toBe(spacedDb);
  });

  it('picks the candidate that actually holds the session when both layouts exist', async () => {
    const pluginDb = await createDb(sharedClientDbPath());
    // Target session lives only in the standalone-app DB.
    await insertRow(dbPath, {
      id: 'msg-only', session_id: 'sess-only-standalone', request_id: 'req-only', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 33, completion_tokens: 5, cached_tokens: 0 }),
      gmt_create: 1_780_000_012_000,
    });
    // Unrelated session in the plugin DB, which is probed first.
    await insertRow(pluginDb, {
      id: 'msg-other', session_id: 'sess-unrelated', request_id: 'req-other', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 99, completion_tokens: 9, cached_tokens: 0 }),
      gmt_create: 1_780_000_013_000,
    });

    const result = await readSqliteTokensForSession('sess-only-standalone');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].inputTokens).toBe(33);
    expect(result.matchedDbPath).toBe(dbPath);
  });

  it('continues past a readable candidate that returns zero rows for the session', async () => {
    // Plugin DB is probed first: valid schema, but no rows at all.
    await createDb(sharedClientDbPath());
    await insertRow(dbPath, {
      id: 'msg-z', session_id: 'sess-zero', request_id: 'req-z', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 44, completion_tokens: 6, cached_tokens: 0 }),
      gmt_create: 1_780_000_014_000,
    });

    const result = await readSqliteTokensForSession('sess-zero');
    expect(result.rows).toHaveLength(1);
    expect(result.matchedDbPath).toBe(dbPath);
  });

  it('continues past a candidate whose query throws', async () => {
    // Plugin DB exists but is not a valid SQLite file, so querying it rejects.
    const brokenDb = sharedClientDbPath();
    await fs.mkdir(path.dirname(brokenDb), { recursive: true });
    await fs.writeFile(brokenDb, 'not a sqlite database');
    await insertRow(dbPath, {
      id: 'msg-b', session_id: 'sess-broken', request_id: 'req-b', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 55, completion_tokens: 7, cached_tokens: 0 }),
      gmt_create: 1_780_000_015_000,
    });

    const result = await readSqliteTokensForSession('sess-broken');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].inputTokens).toBe(55);
    expect(result.matchedDbPath).toBe(dbPath);
  });

  it('pages a session larger than one synchronous read', async () => {
    const total = SQLITE_SYNC_PAGE + 1;
    const values: string[] = [];
    for (let i = 0; i < total; i++) {
      const id = `m-${String(i).padStart(4, '0')}`;
      values.push(`('${id}','sess-page','req-${i}','assistant','{"prompt_tokens":1,"completion_tokens":1}',NULL,100)`);
    }
    await execSql(
      dbPath,
      `INSERT INTO chat_message (id, session_id, request_id, role, token_info, model_info, gmt_create) VALUES ${values.join(',')}`,
    );

    const { rows } = await readSqliteTokensForSession('sess-page');

    expect(rows).toHaveLength(total);
    expect(rows[0]?.messageId).toBe('m-0000');
    expect(rows[total - 1]?.messageId).toBe(`m-${String(total - 1).padStart(4, '0')}`);
  });

  it('does not throw when every candidate is inaccessible', async () => {
    await fs.rm(path.dirname(dbPath), { recursive: true, force: true });
    await expect(readSqliteTokensForSession('sess-none')).resolves.toEqual({
      rows: [],
      matchedDbPath: null,
    });
  });
});

describe.skipIf(!hasNodeSqlite())('Qoder CN IDE attachment lookup', () => {
  it('pages equal user clocks without requiring usage or an attachment record', async () => {
    await execSql(dbPath, `
      WITH RECURSIVE prompts(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM prompts WHERE n < ${SQLITE_SYNC_PAGE})
      INSERT INTO chat_message(id, session_id, request_id, role, gmt_create)
        SELECT 'u-' || n, 's', 'r-' || n, 'user', 100 FROM prompts`);
    await execSql(dbPath, `INSERT INTO chat_message(id, session_id, request_id, role, gmt_create) VALUES
      ('a', 's', 'r-0', 'assistant', 200), ('later', 's', 'r-0', 'assistant', 300),
      ('other', 'other', 'r-0', 'assistant', 150), ('old', 's', 'old', 'user', 50)`);
    const clocks = await readCnIdeRequestClocks('s', 99, 101);
    expect(new Set(clocks.map(clock => clock.id)).size).toBe(SQLITE_SYNC_PAGE + 1);
    expect(await readCnIdeRequestClocks('s', 199, 201)).toEqual([{ id: 'r-0', startMs: 100, firstAssistantMs: 200 }]);
  });

  it('uses the CN session and request together, with the user clock from the same session', async () => {
    const image = path.join(tmpHome, '图 1.png');
    const extra = JSON.stringify({ attachedImagePaths: [image] });
    await insertRecord(await createDb(appSupportDbPath('Qoder')), { session_id: 's', request_id: 'intl', extra });
    await insertRecord(await createDb(sharedClientDbPath()), { session_id: 'other', request_id: 'r', extra: '{}' });
    await insertRecord(dbPath, { session_id: 's', request_id: 'r', extra });
    await insertRecord(dbPath, { session_id: 's', request_id: 'unrequested', extra });
    for (const [session, clock] of [['other', 100], ['s', 200]] as const) {
      await insertRow(dbPath, { id: session, session_id: session, request_id: 'r', role: 'user', token_info: '', gmt_create: clock });
    }
    const rows = await readCnAttachedImagePathsForRequestIds('s', ['r', 'r', 'intl', 'missing']);
    expect([...rows]).toEqual([['r', { paths: [image], startMs: 200 }]]);
    expect(await readCnAttachedImagePathsForRequestIds('unrelated', ['r'])).toEqual(new Map());
  });

  it('keeps ordered local image attachments only, even for mixed files, pasted images and malformed extras', async () => {
    const a = path.join(tmpHome, 'a.png');
    const b = path.join(tmpHome, 'b.JPEG');
    const context = [{ name: 'image', imgUrl: 'https://example.invalid/remote.png' },
      { name: 'file', selectedItem: { identifier: path.join(tmpHome, 'context.png') } }];
    const extra = JSON.stringify({ context, attachedImagePaths: [
      a, null, 'note.png', path.join(tmpHome, 'file.md'), 'https://example.invalid/image.png',
      '//server/share/remote.png', path.join(tmpHome, 'video.mp4'), a, b,
    ] });
    await insertRecord(dbPath, { session_id: 's', request_id: 'images', extra });
    await insertRecord(dbPath, { session_id: 's', request_id: 'text', extra: JSON.stringify({ context }) });
    await insertRecord(dbPath, { session_id: 's', request_id: 'malformed', extra: '{' });
    const rows = await readCnAttachedImagePathsForRequestIds('s', ['images', 'text', 'malformed']);
    expect(rows.get('images')?.paths).toEqual([a, b]);
    expect(rows.get('text')?.paths).toEqual([]);
    expect(rows.get('malformed')?.paths).toEqual([]);
  });

  it('does not choose between conflicting CN databases or fail a batch on an unreadable database', async () => {
    const other = await createDb(sharedClientDbPath());
    for (const file of [dbPath, other]) {
      const extra = JSON.stringify({ attachedImagePaths: [path.join(path.dirname(file), 'a.png')] });
      await insertRecord(file, { session_id: 's', request_id: 'r', extra });
    }
    expect((await readCnAttachedImagePathsForRequestIds('s', ['r'])).get('r')?.paths).toEqual([]);
    await execSql(other, 'DROP TABLE chat_record');
    const ids = Array.from({ length: SQLITE_SYNC_PAGE + 1 }, (_, i) => 'missing-' + i);
    const rows = await readCnAttachedImagePathsForRequestIds('s', [...ids, 'r']);
    expect(rows.get('r')?.paths).toEqual([path.join(path.dirname(dbPath), 'a.png')]);
  });
});

// --- Test helpers ---

async function createSchema(p: string): Promise<void> {
  await execSql(p, `
    CREATE TABLE chat_message (
      id varchar(64) PRIMARY KEY,
      session_id VARCHAR(64),
      request_id VARCHAR(64),
      role VARCHAR(64),
      content TEXT,
      summary TEXT,
      summary_modified INTEGER,
      summary_trigger INTEGER DEFAULT 0,
      tool_result TEXT,
      token_info TEXT,
      model_info TEXT,
      extra TEXT DEFAULT '',
      gmt_create INTEGER
    )
  `);
  await execSql(p, `
    CREATE TABLE chat_record (
      request_id varchar(64) PRIMARY KEY,
      session_id varchar(64),
      extra TEXT DEFAULT ''
    )
  `);
}

async function insertRow(p: string, row: {
  id: string;
  session_id: string;
  request_id: string;
  role: string;
  token_info: string;
  model_info?: string;
  gmt_create: number;
}): Promise<void> {
  await execSql(
    p,
    `INSERT INTO chat_message (id, session_id, request_id, role, token_info, model_info, gmt_create)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.session_id, row.request_id, row.role, row.token_info, row.model_info ?? null, row.gmt_create],
  );
}

async function insertRecord(p: string, row: {
  request_id: string;
  session_id: string;
  extra: string;
}): Promise<void> {
  await execSql(
    p,
    `INSERT INTO chat_record (request_id, session_id, extra) VALUES (?, ?, ?)`,
    [row.request_id, row.session_id, row.extra],
  );
}

function execSql(dbPath: string, sql: string, params: unknown[] = []): Promise<void> {
  runSql(dbPath, sql, params);
  return Promise.resolve();
}
