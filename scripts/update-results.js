import fs from "fs";
import path from "path";
import axios from "axios";
import * as cheerio from "cheerio";

const DATA_DIR = path.join(process.cwd(), "data");
const BASE_URL = "https://lottomatik.com/lotto-results";

// Lotto games mapping
const GAME_FILES = {
  "Ultra Lotto 6/58": "ultra-lotto-6-58.json",
  "Grand Lotto 6/55": "grand-lotto-6-55.json",
  "Super Lotto 6/49": "super-lotto-6-49.json",
  "Mega Lotto 6/45": "mega-lotto-6-45.json",
  "Lotto 6/42": "lotto-6-42.json"
};

// Short codes the site also uses (image alt text on the main results page)
const GAME_CODE_MAP = {
  "Ultra Lotto 6/58": "UL58",
  "Grand Lotto 6/55": "GL55",
  "Super Lotto 6/49": "SL49",
  "Mega Lotto 6/45": "ML45",
  "Lotto 6/42": "LOTTO42"
};

const WINNERS_ONLY = process.env.WINNERS_ONLY === "true";
const START_DATE_ENV = process.env.START_DATE || null;
const END_DATE_ENV = process.env.END_DATE || null;

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  Referer: BASE_URL
};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

// Utility: yesterday's date as YYYY-MM-DD in Philippine time.
// Draws happen at night, so a morning run should pick up the previous night's results.
function yesterdayPH() {
  const todayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
  const d = new Date(`${todayStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split("T")[0];
}

// Utility: Generate array of YYYY-MM-DD dates between start and end inclusive
// (done in UTC so the local machine's timezone can't shift days)
function getDateRange(startDateStr, endDateStr) {
  const dates = [];
  const current = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);

  if (isNaN(current.getTime()) || isNaN(end.getTime())) {
    throw new Error("Invalid date format provided for range. Use YYYY-MM-DD");
  }

  while (current <= end) {
    dates.push(current.toISOString().split("T")[0]);
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

// "2026-12-09" -> ["December 9, 2026", "December 09, 2026"]
function longDateVariants(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const month = MONTHS[m - 1];
  return [`${month} ${d}, ${y}`, `${month} ${String(d).padStart(2, "0")}, ${y}`];
}

// Work out which of our games a card label refers to ("Grand Lotto 6/55 logo", "GL55", ...)
function identifyGame(label) {
  if (!label) return null;
  const text = label.replace(/\s+/g, " ").trim();

  const fraction = text.match(/6\s*\/\s*(\d{2})/);
  if (fraction) {
    const game = Object.keys(GAME_FILES).find(g => g.endsWith(`6/${fraction[1]}`));
    if (game) return game;
  }

  const upper = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const [game, code] of Object.entries(GAME_CODE_MAP)) {
    if (upper === code || upper.startsWith(code)) return game;
  }
  return null;
}

function formatJackpot(raw) {
  if (!raw) return "N/A";
  const num = Number(String(raw).replace(/[^\d.]/g, ""));
  if (!isNaN(num) && num > 0) {
    return `Php ${num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return "N/A";
}

// Pull one game's result out of a card element
function parseCard($, card, game, dateStr) {
  // Join leaf texts with spaces so adjacent elements don't run together ("Winners" + "07" -> "Winners07")
  const text = $(card)
    .find("*")
    .addBack()
    .contents()
    .filter((_, n) => n.type === "text")
    .map((_, n) => $(n).text().trim())
    .get()
    .filter(Boolean)
    .join(" ");

  // Winning numbers: prefer list items, else any leaf element holding just 1-2 digits
  let numbers = $(card)
    .find("ol li, ul li")
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(t => /^\d{1,2}$/.test(t));

  if (numbers.length < 6) {
    numbers = $(card)
      .find("*")
      .filter((_, el) => $(el).children().length === 0)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(t => /^\d{2}$/.test(t));
  }
  numbers = numbers.slice(-6).map(n => n.padStart(2, "0"));

  // Jackpot: first peso amount in the card
  const jackpotMatch = text.match(/(?:₱|Php|PHP)\s*([\d,]+(?:\.\d+)?)/);
  const jackpot = formatJackpot(jackpotMatch?.[1]);

  // Winners: "3 WINNERS" (site layout) or "Winners: 3"
  const winnersMatch =
    text.match(/([\d,]+)\s+winners?\b/i) || text.match(/winners?\s*:\s*([\d,]+)/i);
  const winners = winnersMatch ? winnersMatch[1].replace(/,/g, "") : "0";

  return {
    date: dateStr,
    numbers,
    jackpot,
    winners,
    source: "lottomatik.com"
  };
}

// Fetch and parse the results page for one date. Returns { [game]: entry }
async function fetchResultsForDate(dateStr) {
  const url = `${BASE_URL}/${dateStr}`;
  let html;
  try {
    await new Promise(r => setTimeout(r, 1000)); // pause 1 second between page loads
    const res = await axios.get(url, { headers: HEADERS, timeout: 20000 });
    html = res.data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 404) {
      console.log(`[INFO] No results page for ${dateStr} (404)`);
    } else {
      console.warn(`[WARN] Failed to fetch ${url}: ${err.message}`);
    }
    return {};
  }

  const $ = cheerio.load(html);

  // Make sure the page is really for the date we asked for (not a redirect to "latest")
  const pageText = $("body").text().replace(/\s+/g, " ");
  if (!longDateVariants(dateStr).some(v => pageText.includes(v))) {
    console.warn(`[WARN] ${url} doesn't mention ${longDateVariants(dateStr)[0]}; skipping`);
    return {};
  }

  const results = {};

  // Each result card has a logo image whose alt text names the game
  $("img[alt]").each((_, img) => {
    const game = identifyGame($(img).attr("alt"));
    if (!game || results[game]) return;

    // Climb to the smallest ancestor that contains the whole card (logo + 6 numbers)
    let card = $(img).parent();
    for (let depth = 0; depth < 8 && card.length; depth++) {
      const entry = parseCard($, card, game, dateStr);
      if (entry.numbers.length === 6 && entry.jackpot !== "N/A") {
        results[game] = entry;
        return;
      }
      card = card.parent();
    }
  });

  return results;
}

// Cache so each date page is fetched once per run
const dateCache = new Map();
async function getResults(dateStr) {
  if (!dateCache.has(dateStr)) {
    dateCache.set(dateStr, await fetchResultsForDate(dateStr));
  }
  return dateCache.get(dateStr);
}

// Main updater logic
async function updateAllGames() {
  let targetDates = [];
  if (START_DATE_ENV) {
    const endStr = END_DATE_ENV || START_DATE_ENV;
    targetDates = getDateRange(START_DATE_ENV, endStr);
  } else {
    targetDates = [yesterdayPH()];
  }

  if (!WINNERS_ONLY) {
    console.log(`[INFO] Processing dates: ${targetDates.join(", ")}`);
  }

  for (const [game, fileName] of Object.entries(GAME_FILES)) {
    const filePath = path.join(DATA_DIR, fileName);
    let existingResults = [];

    if (fs.existsSync(filePath)) {
      existingResults = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    }

    // 🟠 WINNERS-ONLY PATCH MODE
    if (WINNERS_ONLY) {
      let updated = false;
      for (let i = 0; i < Math.min(existingResults.length, 30); i++) {
        const entry = existingResults[i];
        if (!entry.winners || entry.winners === "*" || entry.winners === "0") {
          const matchedFresh = (await getResults(entry.date))[game];
          if (matchedFresh?.winners && matchedFresh.winners !== "*" && matchedFresh.winners !== entry.winners) {
            entry.winners = matchedFresh.winners;
            updated = true;
            console.log(`🔄 Winners updated: ${game} ${entry.date} → ${matchedFresh.winners}`);
          }
        }
      }
      if (updated) {
        fs.writeFileSync(filePath, JSON.stringify(existingResults, null, 2));
      }
      continue;
    }

    // 🟢 NORMAL / BACKFILL MODE
    console.log(`[INFO] Checking ${game}...`);
    let fileModified = false;

    for (const targetDateStr of targetDates) {
      const targetMatch = (await getResults(targetDateStr))[game];

      if (targetMatch) {
        const exists = existingResults.some(r => r.date === targetDateStr);
        if (exists) {
          console.log(`⏭️ Already have ${game} for ${targetDateStr}`);
        } else {
          existingResults.push(targetMatch);
          fileModified = true;
          console.log(`✅ Added ${game} for ${targetDateStr}: ${targetMatch.numbers.join("-")}`);
        }
      } else {
        console.log(`❌ No draw result found for ${game} on ${targetDateStr}`);
      }
    }

    if (fileModified) {
      // Sort in descending order by date (newest first)
      existingResults.sort((a, b) => new Date(b.date) - new Date(a.date));
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(existingResults, null, 2));
    }
  }
}

updateAllGames().catch(err => {
  console.error("Script failed:", err);
  process.exit(1);
});
