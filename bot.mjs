#!/usr/bin/env node
// WarEra MU mercenary contract auctions -> Discord webhook.
// Runs on GitHub Actions. No dependencies (Node 18+ global fetch).
//
// Two rooms, two webhooks:
//   DISCORD_WEBHOOK_CONTRACTS -> one plain message per contract: rate per million,
//                                damage in millions, battle link
//   DISCORD_WEBHOOK_PILL      -> the pill at the hour the admin set, and a second reminder
//                                followUpMinutes later, each with the role mention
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
const WEBHOOK_USERNAME = "​꧁༺ STRIKE WARLORD ༻꧂";

const DEFAULT_CONFIG = {
  hour: 20,
  timezone: "Africa/Cairo",
  roleId: "",
  muId: "",
  muName: "",
  postNewContracts: false,
  followUpMinutes: 45,
};

// Verified against the game's own frontend: the router has the route /battle/[battleId]
// and the app builds links as `/battle/${battle._id}`.
const BATTLE_URL_BASE = "https://app.warera.io/battle/";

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
  cfg.followUpMinutes = Number(cfg.followUpMinutes);
  if (!Number.isInteger(cfg.followUpMinutes) || cfg.followUpMinutes < 0 || cfg.followUpMinutes > 720) {
    throw new Error(`config.json: "followUpMinutes" must be a whole number from 0 to 720 (got ${parsed.followUpMinutes})`);
  }
  cfg.muId = cfg.muId ? String(cfg.muId).trim() : "";
  cfg.muName = cfg.muName ? String(cfg.muName).trim() : "";
  return cfg;
}

function loadState() {
  if (!existsSync(STATE_PATH)) return { seenIds: [], lastPingDate: "", lastFollowUpDate: "" };
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return {
      seenIds: Array.isArray(s.seenIds) ? s.seenIds.filter((x) => typeof x === "string") : [],
      lastPingDate: typeof s.lastPingDate === "string" ? s.lastPingDate : "",
      lastFollowUpDate: typeof s.lastFollowUpDate === "string" ? s.lastFollowUpDate : "",
    };
  } catch {
    return { seenIds: [], lastPingDate: "", lastFollowUpDate: "" };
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

// ---------- MU membership ----------

// A mercenary contract auction is issued for a country, never for an MU. An MU only ever
// appears on it as the current winner or as one of the bidders, so "my unit's contracts"
// means: this MU is winning it, or this MU has bid on it.
function involvesMu(auction, muId) {
  if (!muId) return true;
  if (auction.currentWinner === muId) return true;
  return Array.isArray(auction.bids) && auction.bids.some((bid) => bid && bid.mu === muId);
}

// ---------- message building ----------

function fmtNum(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "?";
  return String(Math.round(n * 100) / 100);
}

// Damage in Arabic words: 20,000,000 -> "20 مليون", 500,000 -> "500 ألف".
function damageLabel(damage) {
  if (typeof damage !== "number" || !Number.isFinite(damage) || damage <= 0) return "?";
  const millions = damage / 1e6;
  if (millions >= 1) return `${fmtNum(millions)} مليون`;
  const thousands = damage / 1e3;
  if (thousands >= 1) return `${fmtNum(thousands)} ألف`;
  return String(damage);
}

function battleLink(auction) {
  const id = typeof auction.battle === "string" ? auction.battle.trim() : "";
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return `${BATTLE_URL_BASE}${id}`;
}

// One contract = one message: the role mention, then rate per million, damage in millions
// and the battle link.
function contractMessage(auction, config) {
  const perMillion = typeof auction.currentPerK === "number" ? auction.currentPerK * 1000 : null;
  return [
    config.roleId ? `<@&${config.roleId}>` : null,
    "**🚨 STRIKE CONTRACT ALERT 🚨**",
    "",
    `> 📜 العقد: **${fmtNum(perMillion)} في المليون** 🔥`,
    `> 💥 الضرر المطلوب: **${damageLabel(auction.minimumDamage)}** ⚡`,
    "",
    "🔗 لينك المعركة:",
    battleLink(auction) || "مفيش لينك معركة للعقد ده",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// The server's own pill emoji, passed through literally so Discord renders it.
const PILL_EMOJI = "<:324_pill:1525209867705516064>";

// The pill stands alone: the role mention on its own line, the header, then the two lines.
function pillMessage(config) {
  return [
    config.roleId ? `<@&${config.roleId}>` : null,
    `# ${PILL_EMOJI} BILL TIME ${PILL_EMOJI}`,
    "",
    "> 💊 **مننساش البيل يا رجاله**",
    "> ⚔️ خذ البيل واضرب **ساعة بساعة** لحد ما نجيب عقد لو متاح 🔥",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// The reminder that goes out after the pill, in its own style.
function followUpMessage(config) {
  return [
    config.roleId ? `<@&${config.roleId}>` : null,
    `# ⏳ ${PILL_EMOJI} لسه مخدتش البيل؟`,
    "",
    "> 💊 لو لسه مخدتش البيل، خده دلوقتي",
    "> ⚔️ واضرب **ساعة بساعة** لحد ما نجيب عقد",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// ---------- sending ----------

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function postMessages(messages, kind, allowedMentions, delayMs = 0, expectedRoleId = "") {
  const webhook = webhookFor(kind);
  const warnings = [];
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    if (DRY_RUN) {
      console.log(`--- MESSAGE to ${kind} (${content.length} chars) ---\n${content}\n`);
      continue;
    }
    // wait=true makes Discord return the created message, so the mention can be verified
    // from mention_roles instead of assumed.
    const res = await fetch(`${webhook}?wait=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, username: WEBHOOK_USERNAME, allowed_mentions: allowedMentions }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`${kind} webhook -> HTTP ${res.status} ${detail.slice(0, 200)}`);
    }
    const created = await res.json().catch(() => null);
    const mentioned = Array.isArray(created?.mention_roles) ? created.mention_roles : null;
    if (mentioned) console.log(`posted a message to ${kind} (${content.length} chars); mention_roles=[${mentioned.join(",")}]`);
    else console.log(`posted a message to ${kind} (${content.length} chars); webhook returned no message body, mention not verified`);
    if (expectedRoleId && mentioned && !mentioned.includes(expectedRoleId)) {
      // The message is already in the room, so this is not a retry: report it and move on.
      warnings.push(
        `${kind} posted but Discord did not mention role ${expectedRoleId} (mention_roles came back empty). ` +
          `Check the role exists in the server that owns this webhook and that it allows @mention.`
      );
    }
  }
  return warnings;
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

  // Only the configured role may ever be pinged; nothing in the text can add another mention.
  const allowedMentions = { parse: [], roles: config.roleId ? [config.roleId] : [] };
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

  // 1. Contracts that appeared since the last run -> contracts room, one message each.
  const seen = new Set(state.seenIds);
  const fresh = auctions.filter((a) => !seen.has(a._id));
  if (config.postNewContracts && fresh.length > 0) {
    try {
      // Sent one after another so a busy cycle stays inside Discord's webhook rate limit.
      const contractWarnings = await postMessages(
        fresh.map((auction) => contractMessage(auction, config)),
        "contracts",
        allowedMentions,
        700,
        config.roleId
      );
      // A contract whose mention did not register is worth knowing about, but it must not
      // turn the run red: the contract itself is posted and the next ones will follow.
      for (const warning of contractWarnings) console.warn(`WARNING: ${warning}`);
    } catch (err) {
      contractsDone = false;
      failures.push(err.message);
    }
  }

  // 2. The pill at the hour the admin set -> pill room, the mention and the pill line only.
  const isPingHour = now.hour === config.hour;
  const isCatchUp = now.hour > config.hour && now.hour <= config.hour + CATCH_UP_HOURS;
  let pillJustSent = false;
  if ((isPingHour || isCatchUp) && state.lastPingDate !== now.date) {
    if (!isPingHour) {
      const lateMin = now.hour * 60 + now.minute - config.hour * 60;
      console.log(`catch-up ping: the ${config.hour}:00 run was missed, sending ${lateMin} min late`);
    }
    try {
      const pillWarnings = await postMessages([pillMessage(config)], "pill", allowedMentions, 0, config.roleId);
      state.lastPingDate = now.date;
      pillJustSent = true;
      failures.push(...pillWarnings);
      console.log(`pill posted for ${now.date}`);
    } catch (err) {
      failures.push(err.message);
    }
  }

  // 3. The reminder a configurable number of minutes later -> pill room, once a day.
  // Measured from the configured hour, with the same catch-up window as the pill itself.
  const nowMinutes = now.hour * 60 + now.minute;
  const dueMinutes = (config.hour * 60 + config.followUpMinutes) % 1440;
  let sinceDue = nowMinutes - dueMinutes;
  if (sinceDue < 0) sinceDue += 1440;
  const followUpDue = sinceDue <= CATCH_UP_HOURS * 60;
  if (followUpDue && !pillJustSent && state.lastFollowUpDate !== now.date) {
    try {
      const followWarnings = await postMessages([followUpMessage(config)], "pill", allowedMentions, 0, config.roleId);
      state.lastFollowUpDate = now.date;
      failures.push(...followWarnings);
      console.log(`follow-up posted for ${now.date} (${config.followUpMinutes} min after ${config.hour}:00)`);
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
