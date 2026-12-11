// api/stats.js
import fs from "fs";
import path from "path";

const DATA_DIR = path.join(process.cwd(), "data");

const GAME_FILES = {
  "Ultra Lotto 6/58": "ultra-lotto-6-58.json",
  "Grand Lotto 6/55": "grand-lotto-6-55.json",
  "Super Lotto 6/49": "super-lotto-6-49.json",
  "Mega Lotto 6/45": "mega-lotto-6-45.json",
  "Lotto 6/42": "lotto-6-42.json",
};

// A real draw has 6 numeric values ("07", "7" or 7). "No draw" entries are skipped.
function isRealDraw(r) {
  return (
    Array.isArray(r?.numbers) &&
    r.numbers.length === 6 &&
    r.numbers.every(n => /^\d+$/.test(String(n).trim()))
  );
}

export default function handler(req, res) {
  try {
    const { game } = req.query;

    if (!game) {
      return res.status(400).json({ error: "Missing required param: game" });
    }

    const fileName = GAME_FILES[game];
    if (!fileName) {
      return res.status(400).json({ error: `Unknown game: ${game}` });
    }

    const filePath = path.join(DATA_DIR, fileName);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: `No data file found for ${game}` });
    }

    const allResults = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    const results = allResults.filter(isRealDraw);

    if (!results.length) {
      return res.status(404).json({ error: `No results available for ${game}` });
    }

    // total draws (real draws only)
    const draws = results.length;

    // latest result: newest date, whatever order the file is in.
    // Normalized so the app always gets strings: numbers as "07", winners as "0".
    const newest = results.reduce((a, b) => (b.date > a.date ? b : a));
    const latest = {
      ...newest,
      numbers: newest.numbers.map(n => String(Number(n)).padStart(2, "0")),
      jackpot: String(newest.jackpot ?? "N/A"),
      winners: String(newest.winners ?? "0"),
    };

    // frequency count: Number() so "07", "7" and 7 all count as the same number
    const freqMap = {};
    results.forEach(r => {
      r.numbers.forEach(num => {
        const n = Number(num);
        freqMap[n] = (freqMap[n] || 0) + 1;
      });
    });

    // convert to array and sort by frequency (ties: lower number first)
    // number is zero-padded ("02") to match how the app shows draw numbers on LottoBall
    const freqArray = Object.entries(freqMap).map(([number, count]) => ({
      number: number.padStart(2, "0"),
      count,
      percentage: ((count / draws) * 100).toFixed(1) // one decimal place
    }));

    freqArray.sort((a, b) => b.count - a.count || Number(a.number) - Number(b.number));

    // take top 6 as hot numbers
    const hotNumbers = freqArray.slice(0, 6);

    return res.status(200).json({
      game,
      draws,
      latest,
      hotNumbers,
    });
  } catch (err) {
    console.error("Stats API error:", err.message);
    return res.status(500).json({ error: "Internal Server Error" });
  }
}
