import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { outputPreview } from '../agent-command/src/output.js';

const HISTORY_BYTES = 64 * 1024;
const omission = '\n... output truncated for history ...\n';

export function scriptHistoryOutput(text: string) {
  if (Buffer.byteLength(text) <= HISTORY_BYTES) return text;
  const { head, tail } = outputPreview(Buffer.from(text), HISTORY_BYTES - Buffer.byteLength(omission));
  return head + omission + tail;
}

type OutputReference = { output_file: string; output_bytes: number };

function commandLog(file: string) {
  const stream = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const closed = finished(stream).catch(() => undefined);
  let size = 0;
  return {
    write(text: string) {
      if (stream.destroyed) return;
      size += Buffer.byteLength(text);
      stream.write(text);
    },
    end() { stream.end(); },
    async snapshot() {
      const result = { output_file: file, output_bytes: size };
      if (stream.writableEnded || stream.destroyed) await closed;
      else await new Promise<void>(resolve => stream.write('', () => resolve()));
      if (stream.errored) throw stream.errored;
      return result;
    },
  };
}

export type CommandLog = ReturnType<typeof commandLog>;

export class ToolOutput {
  private reference?: OutputReference;
  private command?: CommandLog;
  private failed = false;
  private readonly allocate: () => string;

  constructor(allocate: () => string) { this.allocate = allocate; }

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
      this.reference = await log.snapshot();
      return this.reference.output_file;
    } catch { this.unavailable(); }
  }

  async save(text: string) {
    if (this.failed) return;
    if (this.reference) return this.reference;
    try {
      if (this.command) return await this.command.snapshot();
      const file = this.allocate();
      await writeFile(file, text, { mode: 0o600, flag: 'wx' });
      this.reference = { output_file: file, output_bytes: Buffer.byteLength(text) };
      return this.reference;
    } catch { this.unavailable(); }
  }
}
