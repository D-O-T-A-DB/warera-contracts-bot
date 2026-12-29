#!/usr/bin/env node
// Look up a military unit's id by name, so config.json can point at the right one.
// Usage: node find-mu.mjs "Strike force"

const API_BASE = process.env.WARERA_API_BASE || "https://api2.warera.io";

const query = process.argv.slice(2).join(" ").trim();
if (!query) {
  console.error('usage: node find-mu.mjs "<MU name>"');
  process.exit(1);
}

const url = new URL(`${API_BASE}/trpc/mu.getManyPaginated`);
url.searchParams.set("input", JSON.stringify({ search: query, limit: 50 }));

const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
const body = await res.text();
if (!res.ok) {
  console.error(`mu.getManyPaginated -> HTTP ${res.status} ${body.slice(0, 200)}`);
  process.exit(1);
}
const data = JSON.parse(body)?.result?.data;
const items = Array.isArray(data?.items) ? data.items : [];

if (items.length === 0) {
  console.log(`مفيش وحدة اسمها فيه "${query}".`);
  process.exit(0);
}
if (items.length > 1) {
  console.log(`أكتر من وحدة طلعت للاسم "${query}" — متخمنش، بص على القايمة واختار:`);
}
for (const mu of items) {
  const members = Array.isArray(mu.members) ? mu.members.length : "?";
  console.log(`${mu._id}  ${mu.name}  members=${members}`);
}
console.log(`\nحط الـ id في config.json في "muId"، والاسم في "muName".`);
