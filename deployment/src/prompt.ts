import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { DeployError } from './log';

export interface Choice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export interface TextOptions {
  /** Shown in brackets and returned for an empty answer. */
  default?: string;
  /** Returns an error message, or null when the answer is acceptable. */
  validate?: (value: string) => string | null;
  /** Accept an empty answer (returned as ''). */
  optional?: boolean;
}

/**
 * Line-based questions on a terminal (or, in tests, on any stream). Secrets are not echoed when the
 * input is a TTY. When the input ends, questions fail instead of hanging.
 */
export class Prompter {
  private readonly rl: readline.Interface;
  private readonly lines: AsyncIterator<string>;
  private muted = false;

  constructor(
    input: Readable = process.stdin,
    private readonly output: Writable = process.stdout,
  ) {
    const terminal = !!(input as { isTTY?: boolean }).isTTY && !!(output as { isTTY?: boolean }).isTTY;
    this.rl = readline.createInterface({ input, output, terminal });
    const rl = this.rl as unknown as { _writeToOutput: (s: string) => void };
    const write = rl._writeToOutput.bind(this.rl);
    // While a secret is typed, echo nothing (the prompt itself was written directly to output).
    rl._writeToOutput = (s: string) => {
      if (!this.muted) write(s);
    };
    this.lines = this.rl[Symbol.asyncIterator]();
  }

  print(text = ''): void {
    this.output.write(`${text}\n`);
  }

  heading(text: string): void {
    this.print(`\n── ${text} ${'─'.repeat(Math.max(0, 60 - text.length))}`);
  }

  private async line(prompt: string): Promise<string> {
    this.output.write(prompt);
    const next = await this.lines.next();
    if (next.done) throw new DeployError('Input ended before setup finished.');
    return next.value.trim();
  }

  async text(question: string, opts: TextOptions = {}): Promise<string> {
    const suffix = opts.default ? ` [${opts.default}]` : opts.optional ? ' (optional)' : '';
    for (;;) {
      const answer = (await this.line(`${question}${suffix}: `)) || opts.default || '';
      if (!answer && !opts.optional) {
        this.print('  An answer is required.');
        continue;
      }
      const error = answer && opts.validate ? opts.validate(answer) : null;
      if (!error) return answer;
      this.print(`  ${error}`);
    }
  }

  /** A hidden answer. With `keep`, an empty answer keeps that existing value. */
  async secret(question: string, opts: { keep?: string; validate?: (v: string) => string | null; optional?: boolean } = {}): Promise<string> {
    const suffix = opts.keep ? ' [leave empty to keep the current one]' : opts.optional ? ' (optional)' : '';
    for (;;) {
      this.output.write(`${question}${suffix}: `);
      this.muted = true;
      let answer: string;
      try {
        const next = await this.lines.next();
        if (next.done) throw new DeployError('Input ended before setup finished.');
        answer = next.value;
      } finally {
        this.muted = false;
      }
      this.output.write('\n');
      if (!answer && opts.keep) return opts.keep;
      if (!answer && opts.optional) return '';
      if (!answer) {
        this.print('  An answer is required.');
        continue;
      }
      const error = opts.validate?.(answer) ?? null;
      if (!error) return answer;
      this.print(`  ${error}`);
    }
  }

  async confirm(question: string, defaultYes: boolean): Promise<boolean> {
    for (;;) {
      const a = (await this.line(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'}: `)).toLowerCase();
      if (!a) return defaultYes;
      if (a === 'y' || a === 'yes') return true;
      if (a === 'n' || a === 'no') return false;
      this.print('  Answer y or n.');
    }
  }

  async choose<T extends string>(question: string, choices: Choice<T>[], defaultValue?: T): Promise<T> {
    this.print(question);
    choices.forEach((c, i) => this.print(`  ${i + 1}) ${c.label}${c.hint ? `\n     ${c.hint}` : ''}`));
    const def = defaultValue ? choices.findIndex((c) => c.value === defaultValue) + 1 : 0;
    for (;;) {
      const a = await this.line(`Choose 1-${choices.length}${def ? ` [${def}]` : ''}: `);
      const n = a ? Number(a) : def;
      if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1].value;
      this.print(`  Enter a number from 1 to ${choices.length}.`);
    }
  }

  close(): void {
    this.rl.close();
  }
}
