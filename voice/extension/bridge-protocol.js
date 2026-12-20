export function isBridgeSignal(signal) {
  if (!signal || typeof signal !== "object" || Array.isArray(signal)) return false;
  const keys = Object.keys(signal);
  if (keys.length !== 1) return false;
  if (keys[0] === "description") {
    const description = signal.description;
    return Boolean(
      description &&
      typeof description === "object" &&
      !Array.isArray(description) &&
      Object.keys(description).every((key) => key === "type" || key === "sdp") &&
      typeof description.type === "string" &&
      typeof description.sdp === "string" &&
      description.sdp.length <= 1_000_000
    );
  }
  if (keys[0] === "candidate") {
    const candidate = signal.candidate;
    return Boolean(
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      Object.keys(candidate).every((key) =>
        ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key)
      ) &&
      typeof candidate.candidate === "string" &&
      candidate.candidate.length <= 4096
    );
  }
  return false;
}
