// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The inline Markdown of one block, kept as appended pieces and read or cut only near its end.
// One growing string would not do: reading its last character after an append copies the whole
// concatenated string (V8 flattens it), at every text and `<br>` — quadratic in a body of many line breaks.

export class InlineBuffer {
  #pieces: string[] = [];
  length = 0;

  append(text: string): void {
    if (text === '') return;
    this.#pieces.push(text);
    this.length += text.length;
  }

  /** The character at `index`, or '' outside the text. Walks back from the end. */
  charAt(index: number): string {
    if (index < 0 || index >= this.length) return '';
    let end = this.length;
    for (let k = this.#pieces.length - 1; k >= 0; k -= 1) {
      const piece = this.#pieces[k] as string;
      const start = end - piece.length;
      if (index >= start) return piece[index - start] as string;
      end = start;
    }
    return '';
  }

  endsWith(char: string): boolean {
    return this.charAt(this.length - 1) === char;
  }

  /** True when the text is empty or ends with a line break. */
  atLineStart(): boolean {
    return this.length === 0 || this.endsWith('\n');
  }

  /** Removes the text from `index` on and returns it. */
  cut(index: number): string {
    const removed: string[] = [];
    while (this.length > index) {
      const piece = this.#pieces.pop() as string;
      const start = this.length - piece.length;
      if (start >= index) {
        removed.push(piece);
        this.length = start;
        continue;
      }
      this.#pieces.push(piece.slice(0, index - start));
      removed.push(piece.slice(index - start));
      this.length = index;
    }
    return removed.reverse().join('');
  }

  /** Removes the spaces at the end; true when there were any. */
  trimSpaces(): boolean {
    let trimmed = false;
    while (this.endsWith(' ')) {
      this.cut(this.length - 1);
      trimmed = true;
    }
    return trimmed;
  }

  toString(): string {
    return this.#pieces.join('');
  }
}
