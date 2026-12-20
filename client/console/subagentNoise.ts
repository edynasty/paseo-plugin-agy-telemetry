const SYSTEM_MESSAGE_PREAMBLE_RE =
  /(?:^|\n)The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\s*/g;
const SYSTEM_MESSAGE_BLOCK_RE = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\s*/g;

export function stripSystemMessageNoise(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(SYSTEM_MESSAGE_PREAMBLE_RE, "\n")
    .replace(SYSTEM_MESSAGE_BLOCK_RE, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
