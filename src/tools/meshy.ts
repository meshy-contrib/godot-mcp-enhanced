import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { setTimeout as delay } from 'timers/promises';
import type { Tool } from '@modelcontextprotocol/server';
import { requireProjectPath } from '../core/args-validation.js';
import { ensureDir } from '../core/fs-atomic.js';
import { normalizeUserProjectPath, resolveWithinRoot } from '../core/path-utils.js';
import { PKG_VERSION } from '../core/update-checker.js';
import { structuredResult, type ToolContext, type ToolResult } from '../types.js';
import { runImport } from './import-check.js';
import { opsErrorResult, validateTimeout } from './shared.js';

const API_BASE = 'https://api.meshy.ai/openapi/v2';
const USER_AGENT = `godot-mcp-enhanced/${PKG_VERSION}`;
const GEOMETRY_MODELS = ['latest', 'meshy-7.5', 'meshy-7.1', 'meshy-6-lite'];
const TEXTURE_MODELS = ['meshy-7', 'meshy-n1', 'meshy-6-lite'];

interface MeshyTask {
  id: string;
  status: string;
  progress?: number;
  consumed_credits?: number;
  output?: { model_urls?: { glb?: string } };
}

export function isEnabled(): boolean {
  return Boolean(process.env.MESHY_API_KEY?.trim());
}

export const TOOL_META = {
  meshy: {
    readonly: false,
    long_running: true,
    actionRisks: { generate: 'write' as const },
  },
};

export function getToolDefinitions(): Tool[] {
  return [{
    name: 'meshy',
    description: '通过 Meshy API 将文字或图片生成 GLB 并导入 Godot。输入会发送给 Meshy 并消耗 API 积分。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['generate'], description: '生成并导入 GLB' },
        project_path: { type: 'string', description: 'Godot 项目目录（默认 GODOT_PROJECT_PATH 或当前目录）' },
        export_path: { type: 'string', description: '项目内的新 .glb 路径（例如 res://assets/rock.glb）；不覆盖已有文件' },
        prompt: { type: 'string', maxLength: 800, description: '文字提示词（与 image_url 二选一）' },
        image_url: { type: 'string', description: '公开 HTTPS 图片 URL（与 prompt 二选一）' },
        ai_model: { type: 'string', enum: GEOMETRY_MODELS, default: 'latest', description: '几何模型' },
        should_texture: { type: 'boolean', default: false, description: '是否生成纹理（额外消耗积分）' },
        texture_model: { type: 'string', enum: TEXTURE_MODELS, description: '纹理模型（生成纹理时默认 meshy-7）' },
        timeout: { type: 'number', default: 240, description: '生成与下载超时秒数（15–600）' },
      },
      required: ['action', 'export_path'],
    },
  }];
}

async function requestTask(route: string, apiKey: string, signal: AbortSignal, body?: object) {
  const response = await fetch(`${API_BASE}/${route}`, {
    signal,
    redirect: 'error',
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': USER_AGENT,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Meshy API 返回 HTTP ${response.status}。`);
  }
  const retryAfter = Number(response.headers.get('Retry-After'));
  return {
    task: await response.json() as MeshyTask,
    pollMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000,
  };
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function hasImportedScene(projectPath: string, glbPath: string): boolean {
  const importFile = resolveWithinRoot(projectPath, `${glbPath}.import`);
  if (!existsSync(importFile)) return false;
  const scene = /^path="(res:\/\/\.godot\/imported\/[^"\r\n]+\.scn)"\r?$/m.exec(readFileSync(importFile, 'utf8'))?.[1];
  return scene !== undefined && existsSync(resolveWithinRoot(projectPath, normalizeUserProjectPath(scene)));
}

export async function handleTool(
  name: string, args: Record<string, unknown>, ctx: ToolContext,
): Promise<ToolResult | null> {
  if (name !== 'meshy') return null;
  const apiKey = process.env.MESHY_API_KEY?.trim();
  if (!apiKey) return opsErrorResult('INVALID_PARAMS', '请在 MCP 服务环境中设置 MESHY_API_KEY。');
  if (args.action !== 'generate') return opsErrorResult('INVALID_PARAMS', 'action 必须是 generate。');

  const { prompt, image_url: imageUrl, ai_model: aiModel = 'latest', should_texture: shouldTexture = false,
    texture_model: textureModel = 'meshy-7', export_path: exportPath } = args;
  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim() || [...prompt].length > 800)) {
    return opsErrorResult('INVALID_PARAMS', 'prompt 必须是 1–800 个字符。');
  }
  if (imageUrl !== undefined && (typeof imageUrl !== 'string' || !isHttpsUrl(imageUrl))) {
    return opsErrorResult('INVALID_PARAMS', 'image_url 必须是公开的 HTTPS URL。');
  }
  if ((prompt === undefined) === (imageUrl === undefined)) {
    return opsErrorResult('INVALID_PARAMS', '请仅提供 prompt 或 image_url 之一。');
  }
  if (typeof aiModel !== 'string' || !GEOMETRY_MODELS.includes(aiModel)
    || typeof shouldTexture !== 'boolean' || typeof textureModel !== 'string' || !TEXTURE_MODELS.includes(textureModel)
    || (imageUrl === undefined && shouldTexture && aiModel === 'meshy-6-lite' && textureModel === 'meshy-n1')) {
    return opsErrorResult('INVALID_PARAMS', '该几何模型与纹理设置不受支持。');
  }
  if (typeof exportPath !== 'string') return opsErrorResult('INVALID_PARAMS', '请指定 .glb 导出路径。');

  const projectPath = resolveWithinRoot(requireProjectPath(args), '.');
  if (!existsSync(join(projectPath, 'project.godot'))) {
    return opsErrorResult('INVALID_PARAMS', 'project_path 必须指向 Godot 项目。');
  }
  const glbPath = normalizeUserProjectPath(exportPath);
  let fsExport: string;
  try {
    fsExport = resolveWithinRoot(projectPath, glbPath);
  } catch {
    return opsErrorResult('INVALID_PATH', 'export_path 必须位于项目目录内。');
  }
  if (!glbPath.endsWith('.glb') || !fsExport.endsWith('.glb') || existsSync(fsExport)) {
    return opsErrorResult('INVALID_PARAMS', 'export_path 必须是尚不存在的 .glb 路径。');
  }
  const resourcePath = `res://${relative(projectPath, fsExport).split(sep).join('/')}`;

  const signal = AbortSignal.timeout(validateTimeout(args.timeout, 15, 600, 240) * 1000);
  let taskId: string | undefined;
  let credits: number | undefined;
  try {
    let current = await requestTask(imageUrl === undefined ? 'text-to-3d' : 'image-to-3d', apiKey, signal, {
      ...(imageUrl === undefined ? { prompt } : { image_url: imageUrl }),
      ai_model: aiModel,
      should_texture: shouldTexture,
      ...(shouldTexture ? { texture_model: textureModel } : {}),
      target_formats: ['glb'],
    });
    if (typeof current.task.id !== 'string' || !/^[\w-]+$/.test(current.task.id)) {
      return opsErrorResult('INTERNAL', 'Meshy 未返回有效任务 ID。');
    }
    taskId = current.task.id;
    while (current.task.status === 'PENDING' || current.task.status === 'IN_PROGRESS') {
      ctx.progress?.(current.task.progress ?? 0, 100, 'Meshy 正在生成模型');
      await delay(current.pollMs, undefined, { signal });
      current = await requestTask(`tasks/${taskId}`, apiKey, signal);
    }
    if (current.task.status !== 'SUCCEEDED') {
      return opsErrorResult('INTERNAL', `Meshy 任务未成功（任务 ID: ${taskId}）。`);
    }
    credits = current.task.consumed_credits;
    const url = current.task.output?.model_urls?.glb;
    if (typeof url !== 'string' || !isHttpsUrl(url)) {
      return opsErrorResult('INTERNAL', `任务未返回 HTTPS GLB 下载地址（任务 ID: ${taskId}）。`);
    }
    const response = await fetch(url, { signal, redirect: 'error', headers: { 'User-Agent': USER_AGENT } });
    if (!response.ok) {
      await response.body?.cancel();
      return opsErrorResult('INTERNAL', `GLB 下载返回 HTTP ${response.status}（任务 ID: ${taskId}）。`);
    }
    const glb = Buffer.from(await response.arrayBuffer());
    if (glb.length < 20 || glb.toString('ascii', 0, 4) !== 'glTF'
      || glb.readUInt32LE(4) !== 2 || glb.readUInt32LE(8) !== glb.length) {
      return opsErrorResult('INTERNAL', `下载内容不是有效的 GLB 2.0（任务 ID: ${taskId}）。`);
    }
    ensureDir(fsExport);
    writeFileSync(fsExport, glb, { flag: 'wx' });
  } catch (err) {
    const detail = err instanceof Error && /^Meshy API 返回 HTTP \d+。$/.test(err.message) ? err.message : '';
    const message = signal.aborted ? 'Meshy 生成或下载超时。' : detail || 'Meshy 请求、下载或保存 GLB 失败。';
    return opsErrorResult(signal.aborted ? 'TIMEOUT' : 'INTERNAL',
      `${message}${taskId ? ` 任务 ID: ${taskId}。` : ''}`, { retryable: false });
  }

  const result = { task_id: taskId, path: resourcePath, consumed_credits: credits };
  if (process.env.GODOT_MCP_AUTO_IMPORT === 'false') {
    return structuredResult({ ...result, imported: false, warning: '自动导入已关闭；请在 Godot 中导入该 GLB。' });
  }
  try {
    await runImport(projectPath, await ctx.findGodot(projectPath));
    if (hasImportedScene(projectPath, fsExport)) return structuredResult({ ...result, imported: true });
  } catch {
    return structuredResult({ ...result, imported: false, warning: 'GLB 已保存，但 Godot 自动导入失败；请手动导入。' });
  }
  return structuredResult({ ...result, imported: false, warning: 'GLB 已保存，但未找到 Godot 导入产物；请手动导入。' });
}
