#!/usr/bin/env node
// WarEra MU mercenary contract auctions -> Discord webhook.
// Runs on GitHub Actions. No dependencies (Node 18+ global fetch).
//
// Two rooms, two webhooks:
//   DISCORD_WEBHOOK_CONTRACTS -> contract posts (a new contract showing up on the market)
//   DISCORD_WEBHOOK_PILL      -> the hourly ping: role mention + the pill line + live contracts
// Each message goes only to its own webhook. If that webhook is missing or malformed the
// message fails loudly and is never sent to the other room.
//
// Data source (public, no login):
//   GET https://api2.warera.io/trpc/mercenaryContractAuction.getPaginatedAuctions?input={...}

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const STATE_PATH = process.env.STATE_FILE || join(HERE, "state.json");
const API_BASE = process.env.WARERA_API_BASE || "https://api2.warera.io";
const WEBHOOK_CONTRACTS = process.env.DISCORD_WEBHOOK_CONTRACTS || "";
const WEBHOOK_PILL = process.env.DISCORD_WEBHOOK_PILL || "";
const ROLE_ID = process.env.DISCORD_ROLE_ID || "";
const DRY_RUN = process.env.DRY_RUN === "1";

const DEFAULT_CONFIG = {
  hour: 20,
  timezone: "Africa/Cairo",
  roleId: "",
  muId: "",
  muName: "",
  postNewContracts: false,
};

const CATCH_UP_HOURS = 2; // if GitHub delays the run past the hour, still ping within this window
const MAX_PAGES = 20;

// ---------- config + state ----------

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    throw new Error(`config.json is not valid JSON: ${err.message}`);
  }
  const cfg = { ...DEFAULT_CONFIG, ...parsed };
  cfg.hour = Number(cfg.hour);
  if (!Number.isInteger(cfg.hour) || cfg.hour < 0 || cfg.hour > 23) {
    throw new Error(`config.json: "hour" must be a whole number from 0 to 23 (got ${parsed.hour})`);
  }
  if (ROLE_ID) cfg.roleId = ROLE_ID;
  // A role id must be a plain snowflake, otherwise the mention would be text (or worse).
  if (cfg.roleId && !/^\d{15,25}$/.test(String(cfg.roleId).trim())) {
    console.log(`ignoring roleId "${cfg.roleId}": it is not a numeric role id`);
    cfg.roleId = "";
  }
  cfg.roleId = cfg.roleId ? String(cfg.roleId).trim() : "";
  cfg.muId = cfg.muId ? String(cfg.muId).trim() : "";
  cfg.muName = cfg.muName ? String(cfg.muName).trim() : "";
  return cfg;
}

function loadState() {
  if (!existsSync(STATE_PATH)) return { seenIds: [], lastPingDate: "" };
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return {
      seenIds: Array.isArray(s.seenIds) ? s.seenIds.filter((x) => typeof x === "string") : [],
      lastPingDate: typeof s.lastPingDate === "string" ? s.lastPingDate : "",
    };
  } catch {
    return { seenIds: [], lastPingDate: "" };
  }
}

function saveState(state) {
  if (DRY_RUN) return;
  writeFileSync(STATE_PATH, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2) + "\n");
}

// ---------- API ----------

async function trpc(procedure, input) {
  const url = new URL(`${API_BASE}/trpc/${procedure}`);
  if (input !== undefined) url.searchParams.set("input", JSON.stringify(input));
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  const body = await res.text();
  if (!res.ok) throw new Error(`${procedure} -> HTTP ${res.status} ${body.slice(0, 200)}`);
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`${procedure} -> response was not JSON: ${body.slice(0, 200)}`);
  }
  if (json.error) throw new Error(`${procedure} -> API error ${JSON.stringify(json.error).slice(0, 300)}`);
  return json?.result?.data;
}

async function fetchActiveAuctions() {
  const byId = new Map();
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const input = { status: "active", limit: 50 };
    if (cursor) input.cursor = cursor;
    const data = await trpc("mercenaryContractAuction.getPaginatedAuctions", input);
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const item of items) if (item && item._id && !byId.has(item._id)) byId.set(item._id, item);
    cursor = data?.nextCursor || null;
    if (!cursor || items.length === 0) break;
  }
  return [...byId.values()];
}

const countryCache = new Map();
const muCache = new Map();

async function countryName(id) {
  if (!id) return null;
  if (countryCache.has(id)) return countryCache.get(id);
  let name = null;
  try {
    const data = await trpc("country.getCountryById", { countryId: id });
    name = data?.name || null;
  } catch (err) {
    console.log(`country lookup failed for ${id}: ${err.message}`);
  }
  countryCache.set(id, name);
  return name;
}

async function muName(id) {
  if (!id) return null;
  if (muCache.has(id)) return muCache.get(id);
  let name = null;
  try {
    const data = await trpc("mu.getById", { muId: id });
    name = data?.name || null;
  } catch (err) {
    console.log(`MU lookup failed for ${id}: ${err.message}`);
  }
  muCache.set(id, name);
  return name;
}

// ---------- MU membership ----------

// A mercenary contract auction is issued for a country, never for an MU. An MU only ever
// appears on it as the current winner or as one of the bidders, so "my unit's contracts"
// means: this MU is winning it, or this MU has bid on it.
function involvesMu(auction, muId) {
  if (!muId) return true;
  if (auction.currentWinner === muId) return true;
  return Array.isArray(auction.bids) && auction.bids.some((bid) => bid && bid.mu === muId);
}

function isWinning(auction, muId) {
  return Boolean(muId) && auction.currentWinner === muId;
}

// ---------- formatting ----------

// Anything the API returns is untrusted text: strip mention syntax so a country or MU name
// can never ping a role, a user or @everyone.
function sanitise(text, fallback = "?") {
  if (typeof text !== "string") return fallback;
  const clean = text
    .replace(/<@[!&]?\d+>/g, "")
    .replace(/<@[!&]?/g, "")
    .replace(/<#\d+>/g, "")
    .replace(/@everyone/gi, "everyone")
    .replace(/@here/gi, "here")
    .replace(/@/g, "")
    .replace(/[`*_~|\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 64) : fallback;
}

function fmtNum(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "?";
  return String(Math.round(n * 100) / 100);
}

function damageSize(damage) {
  if (typeof damage !== "number" || !Number.isFinite(damage) || damage <= 0) return "?";
  const millions = damage / 1e6;
  if (millions >= 1) return `${fmtNum(millions)} مليون`;
  const thousands = damage / 1e3;
  if (thousands >= 1) return `${fmtNum(thousands)} ألف`;
  return String(damage);
}

function deadline(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return null;
  return `<t:${Math.floor(ms / 1000)}:R>`;
}

function contractLine(auction, names, muId) {
  const bits = [];
  bits.push(`• **${sanitise(names.country || auction.forCountry)}**`);
  // currentPerK is money per 1,000 damage; the post shows the rate per 1,000,000 damage.
  const perMillion = typeof auction.currentPerK === "number" ? auction.currentPerK * 1000 : null;
  bits.push(`الريت **${fmtNum(perMillion)}** لكل مليون ضرر`);
  bits.push(`العقد **${damageSize(auction.minimumDamage)}** ضرر`);
  if (typeof auction.budget === "number") bits.push(`الميزانية **${fmtNum(auction.budget)}**`);
  const ends = deadline(auction.expiresAt);
  if (ends) bits.push(`ينتهي ${ends}`);

  if (muId) {
    if (isWinning(auction, muId)) {
      bits.push("كسبتوه ✅");
    } else {
      if (names.winner) bits.push(`كسبه **${sanitise(names.winner)}**`);
      bits.push("مقدّمين عليه");
    }
  } else if (names.winner) {
    bits.push(`مع **${sanitise(names.winner)}**`);
  }

  if (auction.professionalsOnly === true) bits.push("محترفين بس");
  return bits.join(" · ");
}

// Split message bodies so each stays under Discord's 2000-character limit.
function buildMessages(head, lines) {
  const messages = [];
  let current = head;
  for (const line of lines) {
    if (current.length + 1 + line.length > 1800) {
      messages.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) messages.push(current);
  return messages;
}

// kind: "contracts" or "pill" — each one has its own room and its own secret.
function webhookFor(kind) {
  const url = kind === "pill" ? WEBHOOK_PILL : WEBHOOK_CONTRACTS;
  const name = kind === "pill" ? "DISCORD_WEBHOOK_PILL" : "DISCORD_WEBHOOK_CONTRACTS";
  if (!url) {
    throw new Error(`${name} is empty. Add it under Settings -> Secrets and variables -> Actions.`);
  }
  if (!/^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\//.test(url)) {
    throw new Error(`${name} does not look like a Discord webhook link.`);
  }
  return url;
}

async function postMessages(messages, kind, allowedMentions) {
  const webhook = webhookFor(kind);
  for (const content of messages) {
    if (DRY_RUN) {
      console.log(`--- MESSAGE to ${kind} (${content.length} chars) ---\n${content}\n`);
      continue;
    }
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: allowedMentions }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`${kind} webhook -> HTTP ${res.status} ${detail.slice(0, 200)}`);
    }
    console.log(`posted a message to ${kind} (${content.length} chars)`);
  }
}

function localNow(timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
  };
}

// ---------- main ----------

async function main() {
  const config = loadConfig();
  const state = loadState();
  const now = localNow(config.timezone);

  const allAuctions = await fetchActiveAuctions();
  const auctions = allAuctions.filter((a) => involvesMu(a, config.muId));
  auctions.sort((a, b) => (b.currentPerK || 0) - (a.currentPerK || 0));

  const names = new Map();
  for (const auction of auctions) {
    const [country, winner] = await Promise.all([
      countryName(auction.forCountry),
      muName(auction.currentWinner),
    ]);
    names.set(auction._id, { country, winner });
  }

  const lines = auctions.map((a) => contractLine(a, names.get(a._id), config.muId));
  // Only the configured role may ever be pinged; nothing in the text can add another mention.
  const contractsAllowedMentions = { parse: [] };
  const pillAllowedMentions = { parse: [], roles: config.roleId ? [config.roleId] : [] };
  const roleMention = config.roleId ? `<@&${config.roleId}>` : "";
  const unitLabel = config.muName ? sanitise(config.muName) : "الوحدة";
  const unitSuffix = config.muId ? ` لـ **${unitLabel}**` : "";
  const scope = config.muId
    ? `only ${config.muName || config.muId} (${auctions.length} of ${allAuctions.length} live auctions involve it)`
    : `all auctions (no MU filter)`;
  console.log(
    `${allAuctions.length} live auction(s), posting ${scope}; local time ${now.date} ${String(now.hour).padStart(2, "0")}:${String(now.minute).padStart(2, "0")} ${config.timezone}; ping hour ${config.hour}`
  );

  // Each room is independent: one failing never redirects its message to the other room,
  // and never stops the other message from going out.
  const failures = [];
  let contractsDone = true;

  // 1. Contracts that appeared since the last run -> contracts room.
  const seen = new Set(state.seenIds);
  const fresh = auctions.filter((a) => !seen.has(a._id));
  if (config.postNewContracts && fresh.length > 0) {
    const head = fresh.length === 1
      ? `🆕 **عقد جديد**${unitSuffix}`
      : `🆕 **${fresh.length} عقود جديدة**${unitSuffix}`;
    try {
      await postMessages(
        buildMessages(head, fresh.map((a) => contractLine(a, names.get(a._id), config.muId))),
        "contracts",
        contractsAllowedMentions
      );
    } catch (err) {
      contractsDone = false;
      failures.push(err.message);
    }
  }

  // 2. The ping at the hour the admin set -> pill room, with the role mention.
  const isPingHour = now.hour === config.hour;
  const isCatchUp = now.hour > config.hour && now.hour <= config.hour + CATCH_UP_HOURS;
  if ((isPingHour || isCatchUp) && state.lastPingDate !== now.date) {
    const head = [roleMention, `⏰ **الساعة ${config.hour}** — خذو البيل واضربو ساعة بساعة`]
      .filter(Boolean)
      .join(" ");
    const body = auctions.length
      ? [
          config.muId
            ? `**عقود ${unitLabel} الشغالة دلوقتي (${auctions.length}):**`
            : `**العقود الشغالة دلوقتي (${auctions.length}):**`,
          ...lines,
        ]
      : [config.muId ? `**مفيش عقود لـ ${unitLabel} دلوقتي.**` : "**مفيش عقود شغالة دلوقتي.**"];
    if (!isPingHour) body.push("_(الورك فلو اتأخر شوية، دي آخر عقود شغالة)_");
    try {
      await postMessages(buildMessages(head, body), "pill", pillAllowedMentions);
      state.lastPingDate = now.date;
      console.log(`ping posted for ${now.date}`);
    } catch (err) {
      failures.push(err.message);
    }
  }

  // Keep only ids that are live right now, so the file cannot grow forever.
  // Only remember them once the contracts room actually took the message, so a failed
  // post is retried on the next run instead of being silently swallowed.
  if (contractsDone) state.seenIds = auctions.map((a) => a._id);
  saveState(state);

  if (failures.length > 0) throw new Error(failures.join(" | "));
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
