import { z } from "zod";

export const OFFER_KINDS = ["discount_percent", "discount_flat", "cashback_percent", "cashback_flat"] as const;

// Structured terms only. No free-form instructions reach other agents; `summary` is display data.
export const OfferTerms = z
  .object({
    category: z.string().trim().toLowerCase().min(1).max(40),
    title: z.string().trim().min(3).max(120),
    summary: z.string().trim().max(280).default(""),
    kind: z.enum(OFFER_KINDS),
    applies_to: z.enum(["orders", "payments"]),
    value: z.number().positive().max(1_000_000),
    min_order: z.number().min(0).max(10_000_000).default(0),
    max_benefit: z.number().positive().max(10_000_000).optional(),
    currency: z.literal("INR").default("INR"),
    valid_from: z.number().int().positive(), // unix seconds
    valid_until: z.number().int().positive(), // unix seconds
    timezone: z.string().trim().max(40).default("Asia/Kolkata"), // display only
    regions: z.array(z.string().trim().toUpperCase().min(1).max(10)).min(1).max(20),
    exclusions: z.array(z.string().trim().max(80)).max(20).default([]),
    stackable: z.boolean().default(false),
    tnc_url: z.string().trim().max(300),
    tnc_sha256: z.string().regex(/^[A-Za-z0-9_-]{43}$/), // base64url sha256 of the T&C document
  })
  .strict();

export type OfferTerms = z.infer<typeof OfferTerms>;
