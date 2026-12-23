export function conversationIdFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const match = path.match(/\/dots\/([^/]+)/);
    if (!match) return "";
    return match[1].split("~")[0];
  } catch {
    return "";
  }
}
