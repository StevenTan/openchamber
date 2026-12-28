import fs from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Effect } from 'effect';
import { createMcpRuntime } from '../agent-tool/mcp.js';
import { fileCall, fileTools } from './contracts.js';
import { applyFileChanges, fileCallPaths, parsePatch, prepareFileMutation, resolveFile } from './files.js';
import { nearbyLines, patchFailure } from './patch-retry.js';
import { Patch } from './vendor/patch.js';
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
        const { sessionID, patchDrafts } = context;
        const session = await permissions.session(sessionID);
        const { directory, projectDirectory } = session;
        const resource = (file: string) => (contains(directory, file) ? path.relative(directory, file) : file).replaceAll(path.sep, '/');
        const checkExternal = async (paths: string[]) => {
          const external = paths.filter(file => !contains(directory, file)
            && (projectDirectory === path.parse(projectDirectory).root || !contains(projectDirectory, file)));
          if (external.length) {
            const resources = [...new Set(external.map(file => path.join(path.dirname(file), '*').replaceAll(path.sep, '/')))];
            await session.assert({ action: 'external_directory', resources, save: resources }, extra.signal);
          }
        };
        const requestCall = fileCall.parse({ name: request.params.name, input: request.params.arguments });
        let call;
        let draft: string | undefined;
        if (requestCall.name === 'patch') {
          let text;
          if ('patch_file' in requestCall.input) {
            draft = requestCall.input.patch_file;
            if (!patchDrafts) throw new Error('Patch draft unavailable in this session.');
            patchDrafts.check(sessionID, draft);
            await checkExternal([draft]);
            await session.assert({ action: 'read', resources: [resource(draft)], save: [resource(draft)] }, extra.signal);
            text = patchDrafts.read(sessionID, draft);
          } else text = requestCall.input.patchText;
          try { call = { name: requestCall.name, input: parsePatch(text) } as const; }
          catch (error) {
            if (!(error instanceof Error)) throw error;
            return patchFailure(context, text, error, draft);
          }
        } else call = requestCall;
        const paths = fileCallPaths(call, directory);
        const draftTarget = patchDrafts && paths.find(file => contains(patchDrafts.root, file));
        if (draftTarget && patchDrafts) {
          if (call.name !== 'edit' && call.name !== 'write') throw new Error('Use file.edit to update a patch draft.');
          patchDrafts.check(sessionID, draftTarget);
        }
        await checkExternal(paths);
        if (patchDrafts && !draftTarget && call.name !== 'view_image') {
          for (const file of paths) {
            let target;
            try { target = await fs.realpath(file); }
            catch (error) {
              if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
              throw error;
            }
            if (contains(patchDrafts.root, target)) throw new Error('Patch draft unavailable through an alias. Use the returned patch_file.');
          }
        }
        const resources = paths.map(resource);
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
          const original = draftTarget && patchDrafts?.read(sessionID, draftTarget);
          let changes;
          try { changes = await prepareFileMutation(call, directory, original); }
          catch (error) {
            if (call.name !== 'patch' || !(error instanceof Error)) throw error;
            const mismatch = error instanceof Patch.MatchError ? error.mismatch : undefined;
            const actual = mismatch && nearbyLines(mismatch);
            if (mismatch && actual) {
              const file = resource(resolveFile(directory, mismatch.path));
              try { await session.assert({ action: 'read', resources: [file], save: [file] }, extra.signal); }
              catch {
                extra.signal.throwIfAborted();
                return patchFailure(context, call.input.text, error, draft, call.input.offset);
              }
            }
            return patchFailure(context, call.input.text, error, draft, call.input.offset, actual);
          }
          const files = changes.map(fileDiff);
          await session.assert({ action: 'edit', resources, save: ['*'], metadata: { files } }, extra.signal);
          extra.signal.throwIfAborted();
          if (draftTarget && patchDrafts && original !== undefined && changes[0]) {
            patchDrafts.update(sessionID, draftTarget, original, changes[0].content);
            const result = { patch_file: draftTarget, message: 'Draft updated. Apply it with file.patch({patch_file}).' };
            return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
          }
          const owner = turnContext.extend({ messageID: z.string() }).parse({ ...binding, messageID: context.messageID });
          if (draft && patchDrafts && call.name === 'patch') patchDrafts.claim(sessionID, draft, call.input.text);
          let applied = false;
          try {
            await applyFileChanges(changes, extra.signal, (file, effect, apply) => turnDiffs.record(owner, file, effect, async () => {
              await apply();
              applied = true;
            }));
          } catch (error) {
            if (draft && !applied) patchDrafts?.release(sessionID, draft);
            throw error;
          } finally { await reportProgress({ files, openchamberTurnDiff: turnDiffs.reference(sessionID, owner.turnID) }); }
          if (draft) patchDrafts?.discard(draft);
          const result = { message: 'Success. Updated the following files:\n' + changes.map(change => change.file).join('\n'), files: files.map(({ patch: _patch, ...file }) => file) };
          return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        }, catch: error => error });
        return Effect.runPromise(paths.sort().reduceRight((effect, file) => withLock(file)(effect), operation), { signal: extra.signal });
      });
    });
    return server;
  });
}
