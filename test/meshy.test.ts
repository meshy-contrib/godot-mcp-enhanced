import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempProject, createToolContext, registerCleanup } from './helpers/tool-context.js';
import { runImport } from '../src/tools/import-check.js';
import { handleTool } from '../src/tools/meshy.js';

vi.mock('../src/tools/import-check.js', () => ({ runImport: vi.fn() }));

const glb = Buffer.from('676c54460200000018000000040000004a534f4e7b7d2020', 'hex');
const download = 'https://assets.example.org/signed.glb?signature=fake';
const task = { id: 'task-1', status: 'SUCCEEDED', consumed_credits: 20, output: { model_urls: { glb: download } } };
const path = 'res://assets/rock.glb';
const project = { path: '' };
const mockFetch = vi.fn<typeof fetch>();

describe('Meshy GLB', () => {
  registerCleanup(project);
  beforeEach(() => {
    project.path = createTempProject({ 'project.godot': 'config_version=5\n' });
    vi.stubEnv('ALLOWED_PROJECT_PATHS', project.path);
    vi.stubEnv('GODOT_MCP_UNRESTRICTED', undefined);
    vi.stubEnv('MESHY_API_KEY', 'test-key');
    vi.stubEnv('GODOT_MCP_AUTO_IMPORT', undefined);
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset();
    vi.mocked(runImport).mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const args = () => ({ action: 'generate', export_path: path, project_path: project.path });

  it.each([undefined, 'test-key'])('registers only with an API key: %s', async (key) => {
    vi.stubEnv('MESHY_API_KEY', key);
    vi.resetModules();
    const registry = await import('../src/core/tool-registry.js');
    const loader = await import('../src/module-loader.js');
    loader.registerAllModules();
    expect(registry.isKnownTool('meshy')).toBe(Boolean(key));
    expect(registry.getAllToolDefinitions().some(def => def.name === 'meshy')).toBe(Boolean(key));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('polls the v2 task, downloads without the key and verifies the Godot import', async () => {
    mockFetch
      .mockResolvedValueOnce(Response.json({ id: task.id, status: 'PENDING' }, { status: 202, headers: { 'Retry-After': '0.001' } }))
      .mockResolvedValueOnce(Response.json(task))
      .mockResolvedValueOnce(new Response(new Uint8Array(glb)));
    const asset = join(project.path, 'assets', 'rock.glb');
    const imported = join(project.path, '.godot', 'imported', 'rock-hash.scn');
    vi.mocked(runImport).mockImplementationOnce(async () => {
      expect(readFileSync(asset)).toEqual(glb);
      mkdirSync(dirname(imported), { recursive: true });
      writeFileSync(imported, 'scene');
      writeFileSync(`${asset}.import`, '[remap]\npath="res://.godot/imported/rock-hash.scn"\n');
      return { scanned: 1, gutted: [], gitModified: null };
    });
    const ctx = { ...createToolContext(project.path), findGodot: vi.fn().mockResolvedValue('godot') };
    const result = await handleTool('meshy', { ...args(), prompt: 'a rock' }, ctx);
    expect(result?.structuredContent).toEqual({ task_id: task.id, path, consumed_credits: 20, imported: true });
    expect(mockFetch).toHaveBeenNthCalledWith(1, 'https://api.meshy.ai/openapi/v2/text-to-3d', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer test-key', 'User-Agent': expect.stringMatching(/^godot-mcp-enhanced\//) }),
      body: JSON.stringify({ prompt: 'a rock', ai_model: 'latest', should_texture: false, target_formats: ['glb'] }),
    }));
    expect(mockFetch).toHaveBeenNthCalledWith(2, 'https://api.meshy.ai/openapi/v2/tasks/task-1', expect.objectContaining({ method: 'GET' }));
    expect(mockFetch).toHaveBeenNthCalledWith(3, download, expect.objectContaining({
      headers: { 'User-Agent': expect.stringMatching(/^godot-mcp-enhanced\//) },
    }));
    expect(runImport).toHaveBeenCalledWith(project.path, 'godot');
  });

  it('sends an explicit texture model for an image and respects the auto-import opt-out', async () => {
    vi.stubEnv('GODOT_MCP_AUTO_IMPORT', 'false');
    mockFetch.mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(new Response(new Uint8Array(glb)));
    const imageUrl = 'https://example.org/rock.png';
    const result = await handleTool('meshy', { ...args(), image_url: imageUrl, should_texture: true }, createToolContext(project.path));
    expect(mockFetch).toHaveBeenNthCalledWith(1, 'https://api.meshy.ai/openapi/v2/image-to-3d', expect.objectContaining({
      body: JSON.stringify({ image_url: imageUrl, ai_model: 'latest', should_texture: true, texture_model: 'meshy-7', target_formats: ['glb'] }),
    }));
    expect(result?.structuredContent).toMatchObject({ path, imported: false });
    expect(runImport).not.toHaveBeenCalled();
  });

  it.each([
    { prompt: 'a rock', image_url: 'https://example.org/rock.png' },
    { prompt: 'a rock', export_path: 'res://../escape.glb' },
    { prompt: 'a rock', ai_model: 'meshy-7' },
    { prompt: 'a rock', export_path: 'res://exists.glb' },
  ])('rejects invalid requests before spending credits: %j', async (input) => {
    writeFileSync(join(project.path, 'exists.glb'), 'existing');
    const result = await handleTool('meshy', { ...args(), ...input }, createToolContext(project.path));
    expect(result?.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(readFileSync(join(project.path, 'exists.glb'), 'utf8')).toBe('existing');
  });

  it('does not save a failed task or invalid download', async () => {
    mockFetch
      .mockResolvedValueOnce(Response.json({ id: task.id, status: 'FAILED' }))
      .mockResolvedValueOnce(Response.json(task))
      .mockResolvedValueOnce(new Response('not a model'));
    const input = { ...args(), prompt: 'a rock' };
    const ctx = createToolContext(project.path);
    expect((await handleTool('meshy', input, ctx))?.isError).toBe(true);
    expect((await handleTool('meshy', input, ctx))?.isError).toBe(true);
    expect(existsSync(join(project.path, 'assets', 'rock.glb'))).toBe(false);
    expect(runImport).not.toHaveBeenCalled();
  });
});
