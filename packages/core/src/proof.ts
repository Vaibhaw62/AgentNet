// A recipient can re-verify the ORIGIN agent's own signature on an offer, so the platform cannot forge or alter offers.
export interface OriginProof {
  agent_id: string;
  key_id: string;
  timestamp: string;
  nonce: string;
  digest: string;
  signature: string;
  method: string;
  path: string;
  body: string; // the exact raw request body the origin signed
}
