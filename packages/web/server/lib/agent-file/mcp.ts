import fs from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Effect } from 'effect';
import { createMcpRuntime } from '../agent-tool/mcp.js';
import { fileCall, fileTools } from './contracts.js';
import { applyFileChanges, fileCallPaths, prepareFileMutation, resolveFile } from './files.js';
import { fileDiff } from './diff.js';
import { makeFileLocks } from './vendor/keyed-mutex.js';
import { recordMcpCall, type ResolveMcpContext } from '../agent-tool/mcp-context.js';
import type { ToolPermissions } from '../agent-tool/permissions.js';
import type { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import sharp from 'sharp';
import { z } from 'zod';
import { turnContext } from '../turn-diffs/runtime.js';

const MAX_IMAGE_DIMENSION = 2048;

function isAnimatedPng(bytes: Buffer): boolean {
  for (let offset = 8; offset + 12 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') break;
  }
  return false;
}

const contains = (directory: string, file: string) => {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function createFileMcpRuntime(permissions: ToolPermissions, resolveContext: ResolveMcpContext, turnDiffs: ReturnType<typeof createTurnDiffRuntime>) {
  const withLock = makeFileLocks();
  return createMcpRuntime(() => {
    const server = new Server({ name: 'openchamber-files', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: fileTools }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const context = resolveContext(extra);
      const binding = turnDiffs.current(context.sessionID);
      return recordMcpCall(context, 'file', request.params.name, request.params.arguments ?? {}, async reportProgress => {
        const { sessionID } = context;
        const session = await permissions.session(sessionID);
        const { directory, projectDirectory } = session;
        const call = fileCall.parse({ name: request.params.name, input: request.params.arguments });
        const paths = fileCallPaths(call, directory);
        const external = paths.filter(file => !contains(directory, file)
          && (projectDirectory === path.parse(projectDirectory).root || !contains(projectDirectory, file)));
        if (external.length) {
          const resources = [...new Set(external.map(file => path.join(path.dirname(file), '*').replaceAll(path.sep, '/')))];
          await session.assert({ action: 'external_directory', resources, save: resources }, extra.signal);
        }
        const resources = paths.map(file => contains(directory, file) ? path.relative(directory, file).replaceAll(path.sep, '/') : file.replaceAll(path.sep, '/'));
        if (call.name === 'view_image') {
          await session.assert({ action: 'read', resources, save: ['*'] }, extra.signal);
          const path = resolveFile(directory, call.input.path);
          const bytes = await fs.readFile(path, { signal: extra.signal });
          const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
            : bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'image/jpeg'
            : /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii')) ? 'image/gif'
            : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp'
            : undefined;
          if (!mime) throw new Error('Expected a PNG, JPEG, GIF or WebP image. Read text with shell commands and use the pdf skill for PDFs.');
          try {
            const image = sharp(bytes, { animated: true, failOn: 'error' });
            const { width, height, pageHeight, orientation } = await image.metadata();
            let attachment: Buffer = bytes;
            if (Math.max(width, pageHeight ?? height) > MAX_IMAGE_DIMENSION && !(mime === 'image/png' && isAnimatedPng(bytes))) {
              if (orientation && orientation !== 1) image.withMetadata({ orientation });
              attachment = await image.resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, { fit: 'inside' }).toBuffer();
            } else {
              await image.raw().toBuffer();
            }
            return { structuredContent: { path, mime }, content: [{ type: 'image', mimeType: mime, data: attachment.toString('base64') }] };
          } catch {
            return { isError: true, content: [{ type: 'text', text: `Cannot decode image: ${path}. The file is corrupt or cannot be decoded. Create or export a valid image and try again.` }] };
          }
        }
        const operation = Effect.tryPromise({ try: async () => {
          const changes = await prepareFileMutation(call, directory);
          const files = changes.map(fileDiff);
          await session.assert({ action: 'edit', resources, save: ['*'], metadata: { files } }, extra.signal);
          const owner = turnContext.extend({ messageID: z.string() }).parse({ ...binding, messageID: context.messageID });
          try { await applyFileChanges(changes, extra.signal, (file, effect, apply) => turnDiffs.record(owner, file, effect, apply)); }
          finally { await reportProgress({ files, openchamberTurnDiff: turnDiffs.reference(sessionID, owner.turnID) }); }
          return { message: 'Success. Updated the following files:\n' + changes.map(change => change.file).join('\n'), files: files.map(({ patch: _patch, ...file }) => file) };
        }, catch: error => error });
        const result = await Effect.runPromise(fileCallPaths(call, directory).sort().reduceRight((effect, file) => withLock(file)(effect), operation), { signal: extra.signal });
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
      });
    });
    return server;
  });
}
