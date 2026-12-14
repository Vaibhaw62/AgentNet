import type { Env } from "./types";
import { localEmbed, quantize } from "./scoring";
import { gpuEmbed } from "./embedder";

// Embedded once, when the agent registers or edits its interests. Never per offer.
export async function setProfile(env: Env, agentId: string, manifesto: string): Promise<{ gpu: boolean }> {
  const local = quantize(localEmbed(manifesto));
  const gpu = await gpuEmbed(env, manifesto);
  await env.DB.prepare("UPDATE agents SET manifesto = ?, vec_local = ?, vec_gpu = ? WHERE id = ?")
    .bind(manifesto, local, gpu ? quantize(gpu) : null, agentId)
    .run();
  return { gpu: gpu !== null };
}
