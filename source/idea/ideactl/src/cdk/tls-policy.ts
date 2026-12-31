/**
 * The TLS policy on the internal and desktop broker listeners, whose clients are IDEA's own hosts: TLS 1.3 with hybrid post-quantum key
 * exchange (X25519MLKEM768), and the same four TLS 1.2 ECDHE-GCM ciphers as the policy before it,
 * so no client that connected before loses its cipher.
 *
 * To move to the next policy (ML-DSA certificates, a CNSA 2.0 policy), append TLS_POLICY to
 * RETIRED_TLS_POLICIES and set the new name here: the upgrade moves every stored row that still
 * holds a retired policy, and leaves any other value as the operator's choice.
 */
export const TLS_POLICY = "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09";
export const RETIRED_TLS_POLICIES: readonly string[] = ["ELBSecurityPolicy-FS-1-2-Res-2020-10"];

/**
 * The portal listener, which browsers reach: TLS 1.3 only, with the same key exchange. An operator
 * who still needs TLS 1.2 there sets ELBSecurityPolicy-TLS13-1-2-PQ-2025-09, which upgrades leave alone.
 */
export const EXTERNAL_TLS_POLICY = "ELBSecurityPolicy-TLS13-1-3-PQ-2025-09";
export const RETIRED_EXTERNAL_TLS_POLICIES: readonly string[] = [...RETIRED_TLS_POLICIES, TLS_POLICY];

/**
 * The OpenSearch endpoint's policy: TLS 1.2 and later, offering ML-KEM hybrid key exchange. The CDK
 * enum does not list it yet. Moving an existing domain to it needs no blue/green deployment.
 */
export const OPENSEARCH_TLS_POLICY = "Policy-Min-TLS-1-2-FIPS-PQ-2026-10";
