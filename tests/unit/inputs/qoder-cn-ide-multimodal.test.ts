// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { promptHash, promptRequestId, PROMPT_CORRELATION_FIELD } from '../../../src/interceptor/prompt-verdict.js';
import { MultimodalProcessor } from '../../../src/multimodal/processor.js';
import { mergeAllowedRootPaths } from '../../../src/multimodal/resolve.js';
import { execSql, hasNodeSqlite } from '../../helpers/sqlite-fixture.mjs';
import { FakeUploader } from '../multimodal/fake-uploader.js';
import { captureCnIdeImageInputs, enrichCnIdeImages } from '../../../src/inputs/qoder-cn-trace/qoder-cn-ide-multimodal.js';

let home: string;
let db: string;
let root: string;
let uploader: FakeUploader;
let processor: MultimodalProcessor;
const at = 1_780_000_000_000;

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

function image(name: string, data = name): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(data)]));
  return file;
}

function record(id: string, paths: string[], time = at): void {
  execSql(db, 'INSERT INTO chat_record VALUES (?, ?, ?)', ['session', id, JSON.stringify({ attachedImagePaths: paths })]);
  execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', id, 'user', time]);
}

// Only the response carries the native ID in this fixture.
function turn(id: string, time = at): AgentActivityEntry[] {
  const common = {
    'gen_ai.session.id': 'session', 'gen_ai.agent.type': 'qoder-cn',
    'gen_ai.turn.id': 'turn-' + id, 'gen_ai.step.id': id + ':s1',
    'user.id': 'fixture', time_unix_nano: String(BigInt(time + 1) * 1_000_000n),
  };
  const input = () => [{ role: 'user', parts: [{ type: 'text', content: 'describe' }] }];
  return [
    { ...common, 'event.id': id + '-user', 'event.name': 'other', 'gen_ai.input.messages_delta': input() },
    { ...common, 'event.id': id + '-req', 'event.name': 'llm.request', 'gen_ai.input.messages_delta': input() },
    { ...common, 'event.id': id + '-resp', 'event.name': 'llm.response', 'agent.qoder.ide_turn': true, 'gen_ai.request.id': id },
  ];
}

function options() {
  return {
    enabled: true, uploadMode: 'input' as const, processor,
    allowedRootPaths: mergeAllowedRootPaths([], [root]), isAllowed: () => true,
  };
}

function enrich(entries: AgentActivityEntry[], config: Parameters<typeof enrichCnIdeImages>[1] = options()) {
  return enrichCnIdeImages(captureCnIdeImageInputs('session', entries), config);
}

describe.skipIf(!hasNodeSqlite())('Qoder CN IDE user images', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-ide-'));
    vi.stubEnv('APPDATA', home);
    db = path.join(home, '.qoder-cn', 'shared_client', 'cache', 'db', 'local.db');
    root = path.join(home, '图片 cache');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.mkdirSync(root);
    execSql(db, `
      CREATE TABLE chat_record(session_id TEXT, request_id TEXT, extra TEXT);
      CREATE TABLE chat_message(session_id TEXT, request_id TEXT, role TEXT, gmt_create INTEGER);
    `);
    uploader = new FakeUploader();
    processor = new MultimodalProcessor('oss://fixture/images', uploader);
  });

  afterEach(async () => {
    await processor.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('converts an ordered pair once for both inputs, skips a follow-up and accepts a deliberate resend', async () => {
    const a = image('first-local.png'), b = image('second-local.png');
    record('pair', [a, a, b]);
    record('text', [], at + 3000);
    record('again', [a], at + 6000);
    const pair = turn('pair'), text = turn('text', at + 3000), again = turn('again', at + 6000);
    again[1]['gen_ai.request.id'] = 'again';
    const entries = [...pair, ...text, ...again];
    const convert = vi.spyOn(processor, 'pathToUri');
    await enrich(entries);
    expect(convert.mock.calls.map(([file]) => file)).toEqual([a, b, a]);
    expect(uploader.items.map(item => item.data)).toEqual([fs.readFileSync(a), fs.readFileSync(b)]);
    const uris = uploader.items.map(item => 'oss://fixture/images/' + item.targetPath);
    for (const entry of pair.slice(0, 2)) {
      expect(entry['gen_ai.input.messages_delta']).toEqual([{ role: 'user', parts: [
        { type: 'text', content: 'describe' }, ...uris.map(uri => ({ type: 'uri', uri, mime_type: 'image/png', modality: 'image' })),
      ] }]);
      expect(entry['gen_ai.input.multimodal_metadata']).toEqual(uris.map(uri => ({ uri, mime_type: 'image/png', modality: 'image' })));
      expect(entry['gen_ai.input.multimodal_metadata_delta']).toEqual(entry['gen_ai.input.multimodal_metadata']);
    }
    expect(text).toEqual(turn('text', at + 3000));
    expect(again[1]['gen_ai.input.multimodal_metadata']).toEqual([expect.objectContaining({ uri: uris[0] })]);
    expect(pair[2]).toEqual(turn('pair')[2]);
    expect(JSON.stringify(entries)).not.toMatch(/first-local|second-local|cn-ide-/);
    const once = structuredClone(entries);
    await enrich(entries);
    expect(entries).toEqual(once);
    expect(convert).toHaveBeenCalledTimes(3);
  });

  it('only attaches to the first user request when a tool step shares its request ID', async () => {
    record('r', [image('paste.png')]);
    const entries = turn('r');
    const later = turn('r').slice(1);
    for (const event of later) event['gen_ai.step.id'] = 'r:s2';
    later[0]['gen_ai.request.id'] = 'r';
    later[0]['gen_ai.input.messages_delta'] = [{ role: 'tool', parts: [{ type: 'text', content: 'ok' }] }];
    const before = structuredClone(later);
    await enrich([...entries, ...later], { ...options(), uploadMode: 'all' });
    expect(entries[1]['gen_ai.input.multimodal_metadata']).toHaveLength(1);
    expect(later).toEqual(before);
  });

  it('corroborates a delayed prompt timestamp with the first native assistant for that request', async () => {
    record('r', [image('a.png')]);
    execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', 'r', 'assistant', at + 2000]);
    const entries = turn('r', at + 9);
    entries[2]['agent.qoder.match_ts'] = at + 2001;
    await enrich(entries);
    expect(uploader.items).toHaveLength(1);

    const stale = turn('r', at + 9);
    stale[2]['agent.qoder.match_ts'] = at + 4000;
    await enrich(stale);
    expect(stale[1]['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
  });

  it('never selects an image by the assistant clock alone', async () => {
    record('previous', [image('previous.png')], at - 3000);
    execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', 'previous', 'assistant', at + 100]);
    const entries = turn('text');
    delete entries[2]['gen_ai.request.id'];
    entries[2]['agent.qoder.match_ts'] = at + 100;
    const convert = vi.spyOn(processor, 'pathToUri');
    await enrich(entries);
    expect(convert).not.toHaveBeenCalled();
    expect(entries[1]['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
  });

  it('rejects a nearby image when its SQLite ID disagrees with the native prompt identity', async () => {
    record('picture', [image('private.png')]);
    const entries = turn('text');
    entries[1][PROMPT_CORRELATION_FIELD] = { hash: promptHash('describe'), at, requestId: promptRequestId('text') };
    // Matching request and response IDs cannot override the prompt digest.
    for (const entry of entries.slice(1)) entry['gen_ai.request.id'] = 'picture';
    const before = structuredClone(entries);
    await enrich(entries);
    expect(entries).toEqual(before);
    expect(uploader.items).toHaveLength(0);
  });

  it('matches a native prompt without assistant usage and leaves public IDs and clocks untouched', async () => {
    record('picture', [image('a.png')]);
    const entries = turn('picture');
    delete entries[2]['gen_ai.request.id'];
    entries[1][PROMPT_CORRELATION_FIELD] = { hash: promptHash('describe'), at, requestId: promptRequestId('picture') };
    const before = structuredClone(entries[2]);
    await enrich(entries);
    expect(entries[1]['gen_ai.input.multimodal_metadata_delta']).toHaveLength(1);
    expect(entries[1]['gen_ai.request.id']).toBeUndefined();
    expect(entries[2]).toEqual(before);
  });

  it('preserves a native ID conflict even if enrichment overwrites it with the image ID', async () => {
    record('picture', [image('private.png')]);
    const entries = turn('text');
    const batch = captureCnIdeImageInputs('session', entries);
    entries[2]['gen_ai.request.id'] = 'picture';
    await enrichCnIdeImages(batch, options());
    expect(uploader.items).toHaveLength(0);
    expect(entries[1]['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
  });

  it.each([
    { evidence: 'response ID', offset: 0 },
    { evidence: 'user clock', offset: -3000 },
  ])('rejects a neighbouring image contradicted by the $evidence', async ({ offset }) => {
    record('text', []);
    record('picture', [image('private.png')], at + offset);
    execSql(db, 'ALTER TABLE chat_message ADD COLUMN id TEXT');
    execSql(db, "INSERT INTO chat_message VALUES ('session','text','assistant',?,'answer')", [at + 94]);
    execSql(db, "INSERT INTO chat_message VALUES ('session','picture','assistant',?,'other')", [at + 101]);
    const entries = turn('text');
    delete entries[2]['gen_ai.request.id'];
    if (!offset) entries[2]['gen_ai.response.id'] = 'answer';
    entries[2]['agent.qoder.match_ts'] = at + 100;
    const batch = captureCnIdeImageInputs('session', entries);
    entries[2]['gen_ai.response.id'] = 'other';
    await enrichCnIdeImages(batch, options());
    expect(uploader.items).toHaveLength(0);
  });

  it('does not break a native clock tie with a request ID', async () => {
    record('text', []);
    record('picture', [image('private.png')]);
    for (const id of ['text', 'picture']) {
      execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', id, 'assistant', at + 600]);
    }
    const entries = turn('picture');
    entries[2]['agent.qoder.match_ts'] = at + 600;
    await enrich(entries);
    expect(uploader.items).toHaveLength(0);
    expect(entries[1]['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
  });

  it('keeps an image on its own turn when a text neighbour inherits its usage ID', async () => {
    record('text', []);
    record('picture', [image('second.png')], at + 4);
    execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', 'text', 'assistant', at + 600]);
    execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', 'picture', 'assistant', at + 2600]);
    const text = turn('text'), picture = turn('picture', at + 4);
    text[2]['agent.qoder.match_ts'] = at + 600;
    delete picture[2]['gen_ai.request.id'];
    picture[2]['agent.qoder.match_ts'] = at + 2600;
    const batch = captureCnIdeImageInputs('session', [...text, ...picture]);
    text[2]['gen_ai.request.id'] = 'picture';
    picture[1].time_unix_nano = text[1].time_unix_nano;
    picture[2]['agent.qoder.match_ts'] = at + 600;
    const before = structuredClone(text);
    await enrichCnIdeImages(batch, options());
    expect(text).toEqual(before);
    expect(picture[1]['gen_ai.input.multimodal_metadata_delta']).toHaveLength(1);
    expect(uploader.items).toHaveLength(1);
  });

  it('rechecks a late user row without converting an unverified image', async () => {
    const extra = JSON.stringify({ attachedImagePaths: [image('late.png')] });
    execSql(db, 'INSERT INTO chat_record VALUES (?, ?, ?)', ['session', 'r', extra]);
    const entries = turn('r');
    const pending = enrich(entries);
    // The first synchronous SQLite snapshot has the record but no user clock.
    expect(uploader.items).toHaveLength(0);
    execSql(db, 'INSERT INTO chat_message VALUES (?, ?, ?, ?)', ['session', 'r', 'user', at]);
    await pending;
    expect(entries[1]['gen_ai.input.multimodal_metadata']).toHaveLength(1);
    expect(uploader.items).toHaveLength(1);
  });

  it('requires explicit input capture, an allowed workspace and explicit IDE roots', async () => {
    record('r', [image('a.png')]);
    const convert = vi.spyOn(processor, 'pathToUri');
    const entries = turn('r');
    for (const override of [
      { enabled: false }, { uploadMode: 'none' }, { uploadMode: 'output' },
      { isAllowed: () => false }, { allowedRootPaths: [] }, { allowedRootPaths: [path.dirname(db)] },
    ] satisfies Partial<Parameters<typeof enrichCnIdeImages>[1]>[]) {
      await enrich(entries, { ...options(), ...override });
    }
    expect(convert).not.toHaveBeenCalled();
    expect(entries).toEqual(turn('r'));
    expect(uploader.items).toHaveLength(0);
  });

  it('rejects a redirected directory and missing files while retaining valid images and text', async () => {
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'private.png'), 'private');
    const link = path.join(root, 'alias');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const good = image('last.png');
    record('r', [path.join(link, 'private.png'), path.join(root, 'missing.png'), good]);
    const entries = turn('r');
    const convert = vi.spyOn(processor, 'pathToUri');
    await enrich(entries);
    expect(convert.mock.calls.map(([file]) => file)).toEqual([good]);
    expect(uploader.items.map(item => item.data)).toEqual([fs.readFileSync(good)]);
    expect(entries[1]['gen_ai.input.multimodal_metadata']).toHaveLength(1);
  });

  it('leaves other clients, ambiguous IDs, wrong steps and stale SQLite matches untouched', async () => {
    record('r', [image('a.png')]);
    const convert = vi.spyOn(processor, 'pathToUri');
    for (const change of [
      { 'gen_ai.agent.type': 'qoder' }, { 'agent.client_request_id': 'cli' },
      { 'agent.qoder.ide_turn': undefined }, { 'agent.qoder.subagent_id': 'child' },
      { 'gen_ai.session.id': 'other' }, { 'gen_ai.step.id': 'r:s2' },
      { 'gen_ai.request.id': undefined }, { 'agent.request_id': 'conflict' },
    ]) {
      const entries = turn('r');
      Object.assign(entries[2], change);
      const before = structuredClone(entries);
      await enrich(entries);
      expect(entries).toEqual(before);
    }
    const conflicting = turn('r');
    conflicting[1]['gen_ai.request.id'] = 'different';
    await enrich(conflicting);
    const duplicate = turn('r');
    for (const entry of duplicate) entry['gen_ai.turn.id'] = 'other-turn';
    await enrich([...turn('r'), ...duplicate]);
    await enrich(turn('r', at + 2000));
    execSql(db, "UPDATE chat_message SET gmt_create = 'unknown'");
    await enrich(turn('r'));
    expect(convert).not.toHaveBeenCalled();
  });
});
