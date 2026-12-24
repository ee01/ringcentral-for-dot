export { mergeReads, readDotsRoot, storageMessageFromRecord } from "./chat-dots.mjs";

export function latestMessage(messages, origin) {
  let last = null;
  for (const message of messages || []) {
    if (message?.origin === origin) last = message;
  }
  return last;
}
