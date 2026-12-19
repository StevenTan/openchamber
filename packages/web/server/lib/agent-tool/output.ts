import { createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { outputPreview } from '../agent-command/src/output.js';

const PREVIEW_BYTES = 2048;
type Preview = ReturnType<typeof outputPreview> & { output_file: string };

function ends(bytes: Buffer) {
  if (bytes.length <= PREVIEW_BYTES + 1) return bytes;
  return Buffer.concat([bytes.subarray(0, PREVIEW_BYTES / 2 + 1), bytes.subarray(-PREVIEW_BYTES / 2)]);
}

function commandLog(file: string) {
  const stream = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const closed = finished(stream).catch(() => undefined);
  let preview: Buffer = Buffer.alloc(0);
  let size = 0;
  return {
    write(text: string) {
      if (stream.destroyed) return;
      const bytes = Buffer.from(text);
      size += bytes.length;
      preview = ends(Buffer.concat([preview, ends(bytes)]));
      stream.write(bytes);
    },
    end() { stream.end(); },
    async snapshot() {
      const result = { ...outputPreview(preview, PREVIEW_BYTES, size), output_file: file };
      if (stream.writableEnded || stream.destroyed) await closed;
      else await new Promise<void>(resolve => stream.write('', () => resolve()));
      if (stream.errored) throw stream.errored;
      return result;
    },
  };
}

export type CommandLog = ReturnType<typeof commandLog>;

export class ToolOutput {
  private preview?: Preview;
  private command?: CommandLog;
  private failed = false;
  private readonly allocate: (id?: string) => string;

  constructor(allocate: (id?: string) => string) { this.allocate = allocate; }

  child() { return new ToolOutput(() => this.allocate(randomUUID())); }

  private unavailable() {
    this.failed = true;
    console.warn('[agent-tool] Could not save the tool output file');
  }

  startCommand() {
    try {
      this.command = commandLog(this.allocate());
      return this.command;
    } catch { this.unavailable(); }
  }

  async snapshot(log: CommandLog) {
    try {
      this.preview = await log.snapshot();
      return this.preview.output_file;
    } catch { this.unavailable(); }
  }

  async save(text: string) {
    if (this.failed) return;
    if (this.preview) return this.preview;
    try {
      if (this.command) return await this.command.snapshot();
      const file = this.allocate();
      const bytes = Buffer.from(text);
      await writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
      this.preview = { ...outputPreview(ends(bytes), PREVIEW_BYTES, bytes.length), output_file: file };
      return this.preview;
    } catch { this.unavailable(); }
  }
}
