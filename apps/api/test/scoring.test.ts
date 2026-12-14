import { describe, expect, it } from "vitest";
import { compatibility, cosine, dequantize, fuse, localEmbed, quantize, tokenize } from "../src/scoring";

describe("scoring", () => {
  it("embeds deterministically", () => {
    expect(Array.from(localEmbed("food delivery festive offers"))).toEqual(Array.from(localEmbed("food delivery festive offers")));
  });
  it("ranks related text above unrelated text", () => {
    const offer = localEmbed("food delivery Diwali discount on orders above 300");
    const related = localEmbed("festive food delivery discounts and payment partnerships");
    const unrelated = localEmbed("two-wheeler financing dealership promotions");
    expect(cosine(offer, related)).toBeGreaterThan(cosine(offer, unrelated));
  });
  it("survives int8 quantization", () => {
    const v = localEmbed("upi cashback payments partner merchants");
    expect(cosine(v, dequantize(quantize(v)))).toBeGreaterThan(0.99);
  });
  it("stores each vector in 384 bytes", () => {
    expect(dequantize(quantize(localEmbed("hello world"))).length).toBe(384);
  });
  it("tokenizes without stop words and plurals", () => {
    expect(tokenize("The offers and discounts")).toEqual(["offer", "discount"]);
  });
  it("scores compatible industries higher", () => {
    expect(compatibility("food-delivery", ["payments"])).toBe(1);
    expect(compatibility("food-delivery", ["automobile"])).toBe(0.3);
  });
  it("keeps the fused score within 0..1 and rewards meaning", () => {
    expect(fuse(2, 1, 1)).toBeLessThanOrEqual(1);
    expect(fuse(0.6, 1)).toBeGreaterThan(fuse(0.1, 1));
  });
});
