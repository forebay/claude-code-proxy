import type { AnthropicEnums } from "./services.js";

type Event = Readonly<Record<string, unknown>> & { readonly kind: number };

/**
 * A provider's stream with a text of its own before the first block, which every later block makes room for, when `isDue`
 * as the stream begins: one that fails before leaves the text to the next.
 */
export class ToldFirst {
  readonly #text: string;
  readonly #isDue: () => boolean;
  readonly #enums: AnthropicEnums;
  #isTold = false;

  constructor(text: string, isDue: () => boolean, enums: AnthropicEnums) {
    this.#text = text;
    this.#isDue = isDue;
    this.#enums = enums;
  }

  /** The events to write for one of the provider's. */
  before(event: unknown): readonly unknown[] {
    const given = event as Event;
    const kinds = this.#enums.forebay_ir_event_kind;
    if (given.kind === kinds.FOREBAY_IR_EVENT_MESSAGE_START) {
      this.#isTold = this.#isDue();
      return this.#isTold ? [given, ...this.#block()] : [given];
    }
    return this.#isTold && typeof given.index === "number" && this.#isOfBlock(given.kind) ? [{ ...given, index: given.index + 1 }] : [given];
  }

  /** The text as a block of a whole answer. */
  static block(text: string, enums: AnthropicEnums): unknown {
    return { kind: enums.forebay_ir_block_kind.FOREBAY_IR_BLOCK_TEXT, text };
  }

  #isOfBlock(kind: number): boolean {
    const kinds = this.#enums.forebay_ir_event_kind;
    return kind >= kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_START && kind <= kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_STOP;
  }

  #block(): readonly unknown[] {
    const kinds = this.#enums.forebay_ir_event_kind;
    return [
      { kind: kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_START, index: 0, block_kind: this.#enums.forebay_ir_block_kind.FOREBAY_IR_BLOCK_TEXT },
      { kind: kinds.FOREBAY_IR_EVENT_TEXT_DELTA, index: 0, text: this.#text },
      { kind: kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_STOP, index: 0 },
    ];
  }
}
