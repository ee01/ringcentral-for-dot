// Loaded only by activate preflight CLI tests. A gate regression must fail the
// test without ever contacting the real RingCentral endpoint.
globalThis.fetch = async () => {
  globalThis.console.error("TEST_UNEXPECTED_NETWORK_CALL");
  throw new Error("Network disabled in CLI preflight test");
};
