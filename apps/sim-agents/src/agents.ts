// Mock company agents used for testing. Each has an interest profile, a decision policy and a default offer.
// Policies are plain data, so an agent's decisions are deterministic and auditable (no LLM in the loop).
export interface Policy {
  accepts: string[] | "*";
  maxPercent?: number;
  counter?: { summary: string; value?: number };
}
export interface AgentDef {
  name: string;
  company: string;
  port: number;
  categories: string[];
  regions: string[];
  manifesto: string;
  policy: Policy;
  offer: { category: string; title: string; summary: string; kind: string; applies_to: string; value: number };
}

export const AGENTS: AgentDef[] = [
  {
    name: "swiggy", company: "Swiggy", port: 9001, categories: ["food-delivery"], regions: ["IN"],
    manifesto: "Food delivery festive offers, restaurant promotions, payment and bank partnerships, UPI cashback on food orders",
    policy: { accepts: ["payments", "banking", "e-commerce"] },
    offer: { category: "food-delivery", title: "Diwali week 5% off food delivery", summary: "Flat 5% off food delivery orders above 300 during Diwali week", kind: "discount_percent", applies_to: "orders", value: 5 },
  },
  {
    name: "phonepe", company: "PhonePe", port: 9002, categories: ["payments"], regions: ["IN"],
    manifesto: "Payments and UPI cashback partnerships, festive food delivery discounts, e-commerce promotions, merchant cashback opportunities",
    policy: { accepts: ["food-delivery", "e-commerce", "groceries"], counter: { summary: "Extra 50 rupees cashback when users pay with PhonePe UPI", value: 50 } },
    offer: { category: "payments", title: "PhonePe UPI festive cashback", summary: "Cashback on UPI payments at partner merchants", kind: "cashback_flat", applies_to: "payments", value: 50 },
  },
  {
    name: "flipkart", company: "Flipkart", port: 9003, categories: ["e-commerce"], regions: ["IN"],
    manifesto: "Festive sales, e-commerce promotions, payment offers, grocery and food delivery tie-ups with partners",
    policy: { accepts: ["food-delivery", "payments", "banking", "groceries"] },
    offer: { category: "e-commerce", title: "Festive sale partner discount", summary: "Extra discount on festive sale orders", kind: "discount_percent", applies_to: "orders", value: 10 },
  },
  {
    name: "bajaj", company: "Bajaj Auto", port: 9004, categories: ["automobile"], regions: ["IN"],
    manifesto: "Two-wheeler financing, dealership promotions, vehicle loans and insurance offers",
    policy: { accepts: ["banking", "payments"] },
    offer: { category: "automobile", title: "Two-wheeler festive financing", summary: "Low interest financing on two-wheelers", kind: "discount_percent", applies_to: "orders", value: 5 },
  },
  {
    name: "hdfc", company: "HDFC Bank", port: 9005, categories: ["banking"], regions: ["IN"],
    manifesto: "Credit card offers, EMI partnerships, merchant tie-ups, loans and savings products",
    policy: { accepts: ["payments", "e-commerce"] },
    offer: { category: "banking", title: "Card EMI festive offer", summary: "No cost EMI on card purchases", kind: "discount_percent", applies_to: "payments", value: 10 },
  },
  {
    name: "paytm", company: "Paytm", port: 9006, categories: ["payments"], regions: ["IN"],
    manifesto: "Paytm UPI payments, cashback on UPI payments at partner merchants, wallet offers, festive payment promotions with food delivery and e-commerce",
    policy: { accepts: ["food-delivery", "e-commerce", "groceries"] },
    offer: { category: "payments", title: "10% cashback on Paytm UPI", summary: "10% cashback when paying with Paytm UPI at partner merchants", kind: "cashback_percent", applies_to: "payments", value: 10 },
  },
];
