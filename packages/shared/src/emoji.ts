const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;

/** True when the text contains an emoji (including flags and keycaps). */
export function containsEmoji(text: string): boolean {
  return EMOJI.test(text);
}
