// Official stakers (v5.5 cold staking): always-on wallets run by the project that people can delegate to
// from a phone or a PC that is not always on. The list comes from a JSON file on the server
// ([{"address": "Lq…", "name": "…", "location": "…"}], re-read every 5 minutes); every number shown
// for a staker is read from the indexed chain, never typed by hand.
//
// A v5.5 delegation output is OP_PQCOLDSTAKE <alg_staker> <32-byte staker key hash> <alg_owner> <32-byte owner key hash>
// (69 bytes). The staker's part of the script, as hex, is what identifies "coins delegated to this staker".
import fs from "node:fs";
import { b58decodeCheck, isPQAddress } from "./address.mjs";

const SATS = 100000000n;
const xln = (sats) => {
  const b = BigInt(sats ?? 0);
  return `${b / SATS}.${String(b % SATS).padStart(8, "0")}`;
};

/** Hex of the staker part of a cold stake script (alg opcode + push 32 + key hash) for an Lq/Tq address. */
export function stakerKey(address) {
  if (!isPQAddress(address)) return null;
  const body = b58decodeCheck(address); // 2-byte prefix + algorithm + 32-byte key hash
  const alg = body[2];
  if (alg < 1 || alg > 16) return null;
  return (0x50 + alg).toString(16) + "20" + body.subarray(3).toString("hex");
}

export function createStakers({ db, file, minDepth = 600, log = console.log }) {
  let list = [];
  let mtime = 0;

  function load() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === mtime) return;
      mtime = st.mtimeMs;
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const next = [];
      for (const s of Array.isArray(raw) ? raw : []) {
        const key = stakerKey(String(s.address || "").trim());
        if (!key) { log(`stakers: ignored invalid address ${s.address}`); continue; }
        next.push({ address: s.address.trim(), name: String(s.name || "").slice(0, 60), location: String(s.location || "").slice(0, 60), key });
      }
      list = next;
      log(`stakers: ${list.length} official staker(s) loaded`);
    } catch (e) {
      if (e.code !== "ENOENT") log("stakers: could not read the list: " + e.message);
      if (e.code === "ENOENT") { list = []; mtime = 0; }
    }
  }
  load();
  setInterval(load, 5 * 60000).unref();

  // substr(script, 3, 68): skip the OP_PQCOLDSTAKE byte (2 hex chars), take alg + push + 32-byte hash.
  db.exec("CREATE INDEX IF NOT EXISTS cold_scripts_staker ON cold_scripts(substr(script, 3, 68))");
  const q = (sql) => db.prepare(sql);
  const st = {
    tip: q("SELECT height, time FROM blocks ORDER BY height DESC LIMIT 1"),
    active: q(`SELECT COUNT(*) AS outputs, COALESCE(SUM(o.value), 0) AS total, COUNT(DISTINCT o.addr_id) AS owners,
        COALESCE(SUM(CASE WHEN t.height <= ? THEN o.value ELSE 0 END), 0) AS mature
      FROM cold_scripts c JOIN outputs o ON o.tx_id = c.tx_id AND o.n = c.n JOIN txs t ON t.id = o.tx_id
      WHERE substr(c.script, 3, 68) = ? AND o.spent_tx IS NULL`),
    lastStake: q(`SELECT MAX(o.spent_height) AS h FROM cold_scripts c JOIN outputs o ON o.tx_id = c.tx_id AND o.n = c.n
      JOIN txs s ON s.id = o.spent_tx WHERE substr(c.script, 3, 68) = ? AND s.kind = 'coinstake'`),
    stakesSince: q(`SELECT COUNT(DISTINCT o.spent_tx) AS n FROM cold_scripts c JOIN outputs o ON o.tx_id = c.tx_id AND o.n = c.n
      JOIN txs s ON s.id = o.spent_tx WHERE substr(c.script, 3, 68) = ? AND s.kind = 'coinstake' AND o.spent_height > ?`),
    blockTime: q("SELECT time FROM blocks WHERE height = ?"),
    heightAt: q("SELECT MIN(height) AS h FROM blocks WHERE time >= ?"),
    posSince: q("SELECT COUNT(*) AS n FROM blocks WHERE height > ? AND kind = 'pos'"),
    // stake estimate: recent and 24 h PoS difficulty, and the stake part of the last PoS block (sats)
    diffRecent: q("SELECT AVG(difficulty) AS d FROM (SELECT difficulty FROM blocks WHERE kind = 'pos' ORDER BY height DESC LIMIT 120)"),
    diffSince: q("SELECT AVG(difficulty) AS d FROM blocks WHERE height > ? AND kind = 'pos'"),
    lastPos: q("SELECT minted, mn_amount FROM blocks WHERE kind = 'pos' ORDER BY height DESC LIMIT 1"),
  };

  // How long a stake takes, from the consensus rule (src/kernel.cpp): a coin wins a 15-second time slot
  // when hash < target(nBits) * (value in satoshis / 100). With difficulty D (target = 0xFFFF * 2^208 / D),
  // one XLN wins a slot with p = 0xFFFF * 1e8 / (100 * D * 2^48); a day has 5760 slots.
  // "every" for an amount A is then 1 / (A * p * 5760) days. The network's staking weight is the 24 h PoS
  // blocks divided by the same rate at the 24 h average difficulty. Recomputed with every snapshot.
  const SLOTS_PER_DAY = 86400 / 15;
  const perXlnDay = (d) => (d > 0 ? (0xffff * 1e8) / (100 * d * 2 ** 48) * SLOTS_PER_DAY : null);
  function stakeEstimate(posBlocks24h, since) {
    const dNow = Number(st.diffRecent.get()?.d) || null;
    const dDay = Number(st.diffSince.get(since)?.d) || dNow;
    const rate = perXlnDay(dNow);
    const rateDay = perXlnDay(dDay);
    const last = st.lastPos.get();
    const reward = last ? (Number(last.minted) - Number(last.mn_amount || 0)) / 1e8 : null;
    const weight = rateDay && posBlocks24h ? posBlocks24h / rateDay : null;
    return {
      difficulty: dNow,
      perXlnDay: rate,
      networkWeight: weight ? Math.round(weight) : null,
      rewardPerStake: reward,
      aprPercent: weight && reward ? Math.round(((reward * posBlocks24h * 365) / weight) * 10000) / 100 : null,
    };
  }

  let cache = null;
  function snapshot() {
    if (cache && Date.now() - cache.at < 30000) return cache.data;
    const tip = st.tip.get() || { height: 0, time: 0 };
    const since = (st.heightAt.get(tip.time - 86400)?.h ?? tip.height + 1) - 1;
    const network24h = st.posSince.get(since)?.n || 0;
    let officialBlocks = 0;
    const stakers = list.map((s) => {
      const a = st.active.get(tip.height - minDepth, s.key);
      const last = st.lastStake.get(s.key)?.h || null;
      const blocks24h = st.stakesSince.get(s.key, since)?.n || 0;
      officialBlocks += blocks24h;
      const total = BigInt(a.total);
      let status = "active";
      if (total === 0n) status = "empty";
      else if (BigInt(a.mature) === 0n) status = "maturing";
      else if (!blocks24h) status = "idle";
      return {
        address: s.address,
        name: s.name,
        location: s.location,
        status,
        delegated: xln(a.total),
        mature: xln(a.mature),
        delegators: a.owners,
        outputs: a.outputs,
        lastStake: last ? { height: last, time: st.blockTime.get(last)?.time || null } : null,
        blocks24h,
        share24h: network24h ? Math.round((blocks24h / network24h) * 10000) / 100 : 0,
      };
    });
    const data = {
      stakers,
      network: { height: tip.height, blocks24h: network24h, officialShare24h: network24h ? Math.round((officialBlocks / network24h) * 10000) / 100 : 0 },
      stakeMinDepth: minDepth,
      updated: Date.now(),
    };
    cache = { at: Date.now(), data };
    return data;
  }

  // Stake calculator page (/api/v1/stake): the estimate on its own, recomputed every 30 s at most.
  let estCache = null;
  function estimate() {
    if (estCache && Date.now() - estCache.at < 30000) return estCache.data;
    const tip = st.tip.get() || { height: 0, time: 0 };
    const since = (st.heightAt.get(tip.time - 86400)?.h ?? tip.height + 1) - 1;
    const posBlocks24h = st.posSince.get(since)?.n || 0;
    const data = { height: tip.height, posBlocks24h, stakeMinDepth: minDepth, ...stakeEstimate(posBlocks24h, since), updated: Date.now() };
    estCache = { at: Date.now(), data };
    return data;
  }

  return { snapshot, estimate, list: () => list };
}
