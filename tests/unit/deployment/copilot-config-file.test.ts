import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { readCopilotFile, writeCopilotFile } from '../../../src/deployment/copilot-config-file.js';
describe('Copilot user file atomic updates', () => {
  it('rejects concurrent edits and retains the concurrent contents', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-atomic-'));
    try {
      const file = path.join(dir, 'config.json'); await fs.writeFile(file, '{"original":true}');
      const snapshot = await readCopilotFile(file);
      await fs.writeFile(file, '{"userEdit":true}');
      await expect(writeCopilotFile(snapshot, '{"pilot":true}')).rejects.toThrow('file changed');
      expect(await fs.readFile(file, 'utf8')).toBe('{"userEdit":true}');
      expect(await fs.readdir(dir)).toEqual(['config.json']);
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });

  it('preserves a UTF-16LE file and its BOM across read-modify-write', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-utf16-'));
    try {
      const file = path.join(dir, 'Microsoft.PowerShell_profile.ps1');
      const original = '# 用户自定义\nSet-Alias ll Get-ChildItem\n';
      await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(original, 'utf16le')]));

      const snapshot = await readCopilotFile(file);
      expect(snapshot.encoding).toBe('utf16le');
      expect(snapshot.content).toBe(original);
      await writeCopilotFile(snapshot, `${snapshot.content}# managed\n`);

      const raw = await fs.readFile(file);
      expect(raw.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
      expect(raw.toString('utf16le', 2)).toBe(`${original}# managed\n`);
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });

  it('preserves a UTF-8 BOM file without duplicating or dropping the marker', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-bom-'));
    try {
      const file = path.join(dir, 'settings.json');
      await fs.writeFile(file, Buffer.from('\uFEFF{"keep":true}\n', 'utf8'));

      const snapshot = await readCopilotFile(file);
      expect(snapshot.encoding).toBe('utf8-bom');
      expect(snapshot.content).toBe('\uFEFF{"keep":true}\n');
      await writeCopilotFile(snapshot, '\uFEFF{"keep":true,"pilot":1}\n');

      const raw = await fs.readFile(file);
      expect(raw.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
      expect(raw.toString('utf8')).toBe('\uFEFF{"keep":true,"pilot":1}\n');
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });

  it('preserves a UTF-16BE file and its BOM across read-modify-write', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-utf16be-'));
    try {
      const file = path.join(dir, 'profile-be.ps1');
      const original = '# 大端\nWrite-Output 1\n';
      const body = Buffer.from(original, 'utf16le');
      body.swap16();
      await fs.writeFile(file, Buffer.concat([Buffer.from([0xfe, 0xff]), body]));

      const snapshot = await readCopilotFile(file);
      expect(snapshot.encoding).toBe('utf16be');
      expect(snapshot.content).toBe(original);
      await writeCopilotFile(snapshot, `${snapshot.content}Write-Output 2\n`);

      const raw = await fs.readFile(file);
      expect(raw.subarray(0, 2)).toEqual(Buffer.from([0xfe, 0xff]));
      const written = Buffer.from(raw.subarray(2));
      written.swap16();
      expect(written.toString('utf16le')).toBe(`${original}Write-Output 2\n`);
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });

  it('flags a BOM-less Windows-1252 file as unsupported and refuses to rewrite it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-ansi-'));
    try {
      const file = path.join(dir, 'Microsoft.PowerShell_profile.ps1');
      const windows1252 = Buffer.concat([
        Buffer.from('# caf', 'ascii'), Buffer.from([0xe9]), Buffer.from('\r\n', 'ascii'),
      ]);
      await fs.writeFile(file, windows1252);

      const snapshot = await readCopilotFile(file);
      expect(snapshot.encoding).toBe('utf8');
      expect(snapshot.unsupportedEncoding).toBe(true);

      await expect(writeCopilotFile(snapshot, `${snapshot.content}# managed\n`))
        .rejects.toThrow(/Unsupported legacy ANSI encoding/);
      expect(await fs.readFile(file)).toEqual(windows1252);
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });

  it('treats a BOM-less ASCII or valid UTF-8 file as writable UTF-8 (no unsupported flag)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-utf8-'));
    try {
      const ascii = path.join(dir, 'ascii.ps1');
      const utf8 = path.join(dir, 'utf8.ps1');
      await fs.writeFile(ascii, Buffer.from('# plain\r\n', 'ascii'));
      await fs.writeFile(utf8, Buffer.from('# 用户自定义\n', 'utf8'));

      const asciiSnapshot = await readCopilotFile(ascii);
      expect(asciiSnapshot.encoding).toBe('utf8');
      expect(asciiSnapshot.unsupportedEncoding).toBeUndefined();
      const utf8Snapshot = await readCopilotFile(utf8);
      expect(utf8Snapshot.encoding).toBe('utf8');
      expect(utf8Snapshot.unsupportedEncoding).toBeUndefined();
      expect(utf8Snapshot.content).toBe('# 用户自定义\n');
    } finally { await fs.rm(dir, {recursive:true,force:true}); }
  });
});
