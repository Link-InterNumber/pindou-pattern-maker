/** 类型声明：独立 PNG 解码器（实现为 .mjs）。 */
export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
  colorType: number;
  bitDepth: number;
  channels: number;
}
export function decodePng(input: Uint8Array): DecodedPng;
