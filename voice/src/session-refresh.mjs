export function sessionExpiresSeconds(header) {
  const match = typeof header === "string" ? header.match(/\d+/) : null;
  const seconds = match ? Number(match[0]) : 0;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export function sessionRefreshDelayMs(header) {
  const seconds = sessionExpiresSeconds(header) ?? 90;
  return Math.min(90, Math.max(20, Math.floor(seconds / 2) - 5)) * 1000;
}

export function sipStatusCode(subject) {
  const match = typeof subject === "string" ? subject.match(/^SIP\/2\.0 (\d+)/) : null;
  return match ? Number(match[1]) : 0;
}
