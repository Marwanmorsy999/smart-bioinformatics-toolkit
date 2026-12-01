// Offline test helper. Synthetic, NON-SECRET values only. No inference, no
// network, no real provider. These keys satisfy the app-level zero-cost GATE
// in offline unit tests; they attest nothing about any real upstream router.
export const ZERO_COST_ENV = Object.freeze({
  NINEROUTER_ZERO_COST_VERIFIED: "true",
  NINEROUTER_ZERO_COST_POLICY: "zero-cost-only",
  NINEROUTER_MODEL: "auto"
});
