// Livv IB reader — runs hourly in GitHub Actions. Logs into members.livvglobal.com
// (cookie session, server-rendered — no API), reads the IB dashboard, and posts a
// commission-based broker snapshot to /track (?kind=broker).
//
// Secrets: LIVV_EMAIL, LIVV_PASSWORD, GP_ADMIN_KEY.  Optional env: SITE, DEBUG=1.
// Logs field names + digit counts only (DEBUG also logs whether each field parsed),
// never the dollar amounts.

import { chromium } from "playwright";

const EMAIL = (process.env.LIVV_EMAIL || "").trim();
const PASSWORD = (process.env.LIVV_PASSWORD || "").trim();
const ADMIN_KEY = (process.env.GP_ADMIN_KEY || "").trim();
const SITE = (process.env.SITE || "https://thegreenprint.trade").replace(/\/$/, "");
const DEBUG = String(process.env.DEBUG || "") === "1";
const BASE = "https://members.livvglobal.com";
const log = (...a) => console.log("[livv-ib]", ...a);
const digits = (n) => (n == null ? "null" : String(Math.floor(Math.abs(Number(n) || 0))).length + "d");

async function main() {
  if (!EMAIL || !PASSWORD || !ADMIN_KEY) { log("secrets not set yet (LIVV_EMAIL / LIVV_PASSWORD / GP_ADMIN_KEY) — skipping."); return; }

  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const page = await browser.newContext().then((c) => c.newPage());
  let snap = null;
  let clients = [];
  let reports = { deposits: { total: 0, byKey: {}, count: 0 }, withdrawals: { total: 0, byKey: {}, count: 0 } };
  let pageTotals = { teamDeposit: null, teamWithdraw: null };
  try {
    // 1) login
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const emailBox = page.locator('input[type="email"], input[name*="email" i], input[placeholder*="email" i]').first();
    const passBox = page.locator('input[type="password"], input[name*="pass" i], input[placeholder*="password" i]').first();
    if (await emailBox.count() && await passBox.count()) {
      await emailBox.fill(EMAIL).catch(() => {});
      await passBox.fill(PASSWORD).catch(() => {});
      const submit = page.locator('button[type="submit"], button:has-text("Log In"), button:has-text("Login"), button:has-text("Sign In")').first();
      if (await submit.count()) await submit.click({ timeout: 8000 }).catch(() => {}); else await passBox.press("Enter").catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 60000 }).catch(() => {});
    }
    log("logged in; url " + page.url());

    // 2) IB dashboard
    await page.goto(BASE + "/client/ib/ibdashboard", { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
    await page.waitForSelector("#spinner", { state: "hidden", timeout: 20000 }).catch(() => {});
    await page.waitForSelector("text=Monthly Commission", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);

    // 3) extract
    snap = await page.evaluate(() => {
      const num = (s) => { if (s == null) return null; const m = String(s).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
      const norm = (t) => (t || "").replace(/\s+/g, " ").trim().toLowerCase();
      const numIn = (s, label) => { if (!s) return null; const m = String(s).replace(new RegExp(label, "i"), " ").replace(/,/g, "").match(/-?\$?\s*(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };
      // DOM read: leaf element matching the label, then its siblings/ancestors for a number.
      const readDom = (label) => {
        const els = Array.from(document.querySelectorAll("div,span,p,h1,h2,h3,h4,h5,h6,td,strong,b,small,label,a"));
        const leaf = els.find((e) => e.children.length === 0 && (norm(e.textContent) === label.toLowerCase() || norm(e.textContent).startsWith(label.toLowerCase() + " ")));
        if (!leaf) return null;
        for (const sib of [leaf.nextElementSibling, leaf.previousElementSibling]) { const v = numIn(sib && sib.textContent, label); if (v != null) return v; }
        let node = leaf;
        for (let i = 0; i < 4 && node.parentElement; i++) { node = node.parentElement; const v = numIn(node.textContent, label); if (v != null) return v; }
        return null;
      };
      // Text fallback: find the label line, take a number from the next couple of lines.
      const lines = (document.body ? document.body.innerText : "").split("\n").map((s) => s.trim()).filter(Boolean);
      const readLine = (label) => {
        const i = lines.findIndex((l) => norm(l) === label.toLowerCase());
        if (i < 0) return null;
        for (let j = i + 1; j <= i + 2 && j < lines.length; j++) { const m = lines[j].replace(/,/g, "").match(/^-?\$?\s*(\d+(?:\.\d+)?)$/); if (m) return Number(m[1]); }
        return null;
      };
      const read = (label) => { const a = readDom(label); return a != null ? a : readLine(label); };
      const subIBs = [];
      const table = document.querySelector("#topsubibearn");
      if (table) {
        table.querySelectorAll("tbody tr").forEach((tr) => {
          const td = tr.querySelectorAll("td");
          if (td.length >= 4) subIBs.push({ name: (td[1].textContent || "").trim(), email: (td[2].textContent || "").trim().toLowerCase(), commission: num(td[3].textContent) || 0 });
        });
      }
      return {
        monthlyCommission: read("Monthly Commission"),
        withdrawnCommission: read("Withdraw Commission"),
        availableCommission: read("Available Commission"),
        clientTransaction: read("My Client Transaction"),
        totalClients: read("Total Clients"),
        payPerLot: read("My Pay per Lot"),
        activeTraders: read("Active Traders & Sub IB"),
        ftd: read("FTD"),
        subIBs,
      };
    });

    // 3b) client roster — everyone under Jay, with balance (funding) + volume.
    await page.goto(BASE + "/client/ib/myclientslist", { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
    await page.waitForSelector("#spinner", { state: "hidden", timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(4000); // datatables load async
    clients = await page.evaluate(() => {
      const parseNum = (s) => { if (s == null) return null; const m = String(s).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
      const out = [];
      for (let lvl = 1; lvl <= 7; lvl++) {
        const table = document.querySelector("#level" + lvl + "listing");
        if (!table) continue;
        const heads = Array.from(table.querySelectorAll("thead th")).map((h) => (h.textContent || "").replace(/\s+/g, " ").trim().toLowerCase());
        const col = (want) => heads.findIndex((h) => h === want);
        const colInc = (want) => heads.findIndex((h) => h.includes(want));
        const iName = colInc("name"), iEmail = colInc("email"), iPhone = colInc("phone"), iTid = colInc("trading"),
          iBal = col("balance"), iVol = colInc("volume"), iComm = colInc("commission"), iIb = colInc("ib name");
        // Prefer the DataTables API so we get ALL pages, not just the visible 10.
        let rows = [];
        try {
          const w = window;
          if (w.jQuery && w.jQuery.fn && w.jQuery.fn.dataTable && w.jQuery.fn.dataTable.isDataTable(table)) {
            w.jQuery(table).DataTable().rows().every(function () { rows.push(this.node()); });
          }
        } catch (e) {}
        if (!rows.length) rows = Array.from(table.querySelectorAll("tbody tr"));
        for (const tr of rows) {
          const td = tr.querySelectorAll("td");
          if (td.length < 5) continue;
          const cell = (i) => (i >= 0 && td[i] ? (td[i].textContent || "").replace(/\s+/g, " ").trim() : "");
          const name = cell(iName);
          if (!name || /no data/i.test(name)) continue;
          out.push({
            name, email: cell(iEmail).toLowerCase(), phone: cell(iPhone), tradingId: cell(iTid),
            balance: parseNum(cell(iBal)), volume: parseNum(cell(iVol)), commission: parseNum(cell(iComm)),
            ibName: cell(iIb), level: lvl,
          });
        }
      }
      return out;
    }).catch(() => []);

    // 3b-ii) the headline "Team Deposit" / "Team Withdraw" totals shown on the
    // clients page — read the exact displayed figures (what Jay sees), so the
    // app's Total Deposits matches Livv to the cent instead of re-summing rows.
    pageTotals = await page.evaluate(() => {
      const dollar = (s) => { const m = String(s == null ? "" : s).replace(/,/g, "").match(/-?\$?\s*(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };
      const find = (re) => {
        // DOM: a leaf node whose text is the label, climb to the nearest $ amount.
        const leaves = Array.from(document.querySelectorAll("*")).filter((e) => e.children.length === 0 && re.test(e.textContent || ""));
        for (const leaf of leaves) { let node = leaf; for (let i = 0; i < 4 && node.parentElement; i++) { node = node.parentElement; const m = (node.textContent || "").replace(/,/g, "").match(/\$\s*(\d+(?:\.\d+)?)/); if (m) return Number(m[1]); } }
        // Text fallback: label line, then the $ amount on the same/next lines.
        const lines = (document.body ? document.body.innerText : "").split("\n").map((s) => s.trim()).filter(Boolean);
        for (let i = 0; i < lines.length; i++) { if (re.test(lines[i])) { const after = lines[i].split(re)[1] || ""; let v = dollar(after); if (v != null && v > 0) return v; for (let j = i + 1; j <= i + 2 && j < lines.length; j++) { v = dollar(lines[j]); if (v != null && v > 0) return v; } } }
        return null;
      };
      return { teamDeposit: find(/team\s*deposit/i), teamWithdraw: find(/team\s*withdraw/i) };
    }).catch(() => ({ teamDeposit: null, teamWithdraw: null }));

    // 3c) team deposit + withdraw reports → total funding + per-client deposits.
    const scrapeReport = async (path) => {
      await page.goto(BASE + path, { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
      await page.waitForSelector("#spinner", { state: "hidden", timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(2500);
      // These datatables are server-side paginated (only 10 load). Ask for all rows.
      await page.evaluate(() => {
        try {
          const t = Array.from(document.querySelectorAll("table")).find((x) => x.querySelector("tbody tr")) || document.querySelector("table");
          const w = window;
          if (t && w.jQuery && w.jQuery.fn && w.jQuery.fn.dataTable && w.jQuery.fn.dataTable.isDataTable(t)) { w.jQuery(t).DataTable().page.len(10000).draw(); }
        } catch (e) {}
      }).catch(() => {});
      // wait for the big fetch to render
      await page.waitForFunction(() => { const t = Array.from(document.querySelectorAll("table")).find((x) => x.querySelector("tbody tr")); return t && t.querySelectorAll("tbody tr").length > 10; }, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2000);
      return await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll("table"));
        const t = tables.find((x) => x.querySelector("tbody tr")) || tables[0];
        if (!t) return { headers: [], rows: [] };
        const headers = Array.from(t.querySelectorAll("thead th")).map((h) => (h.textContent || "").replace(/\s+/g, " ").trim().toLowerCase());
        const rowsEl = Array.from(t.querySelectorAll("tbody tr"));
        const rows = rowsEl.map((tr) => Array.from(tr.querySelectorAll("td")).map((td) => (td.textContent || "").replace(/\s+/g, " ").trim()));
        return { headers, rows };
      }).catch(() => ({ headers: [], rows: [] }));
    };
    const mnum = (s) => { const m = String(s || "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : 0; };
    const sumReport = (rep) => {
      const h = rep.headers || [];
      const iAmt = h.findIndex((x) => x.includes("amount")), iStat = h.findIndex((x) => x.includes("status")), iName = h.findIndex((x) => x.includes("name")), iEmail = h.findIndex((x) => x.includes("email"));
      let total = 0; const byKey = {}; let count = 0;
      for (const r of rep.rows || []) {
        if (!r.length) continue;
        // Count every settled deposit. Use a block-list (skip only clearly
        // incomplete rows) rather than an allow-list, so deposits that use a
        // different "done" wording (credited, confirmed, done…) still count.
        if (iStat >= 0 && /pending|process|reject|fail|cancel|declin|void|refus|hold|review|await|unpaid|error/i.test(r[iStat] || "")) continue;
        const amt = iAmt >= 0 ? mnum(r[iAmt]) : 0; if (!amt) continue;
        total += amt; count++;
        const key = ((iEmail >= 0 && r[iEmail]) ? r[iEmail] : (iName >= 0 ? r[iName] : "")).toLowerCase().replace(/[^a-z0-9@._-]/g, "");
        if (key) byKey[key] = Math.round(((byKey[key] || 0) + amt) * 100) / 100;
      }
      return { total: Math.round(total * 100) / 100, byKey, count };
    };
    reports = { deposits: sumReport(await scrapeReport("/client/ib/myteamdepositreport")), withdrawals: sumReport(await scrapeReport("/client/ib/myteamwithdrawreport")) };
    // attach per-client deposits/withdrawals (match by email, then normalized name)
    const normk = (s) => (s || "").toLowerCase().replace(/[^a-z0-9@._-]/g, "");
    for (const c of clients) {
      const ek = normk(c.email), nk = normk(c.name);
      c.deposits = reports.deposits.byKey[ek] != null ? reports.deposits.byKey[ek] : (reports.deposits.byKey[nk] != null ? reports.deposits.byKey[nk] : null);
      c.withdrawals = reports.withdrawals.byKey[ek] != null ? reports.withdrawals.byKey[ek] : (reports.withdrawals.byKey[nk] != null ? reports.withdrawals.byKey[nk] : null);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const fundedCount = clients.filter((c) => (c.balance || 0) > 0).length;
  const tradingCount = clients.filter((c) => (c.volume || 0) > 0).length;
  log("extracted: available=" + digits(snap && snap.availableCommission) + " monthly=" + digits(snap && snap.monthlyCommission) +
    " withdrawn=" + digits(snap && snap.withdrawnCommission) + " totalClients=" + (snap && snap.totalClients) +
    " payPerLot=" + digits(snap && snap.payPerLot) + " subIBs=" + (snap && snap.subIBs ? snap.subIBs.length : 0) +
    " | roster=" + clients.length + " funded=" + fundedCount + " trading=" + tradingCount +
    " | deposits(" + reports.deposits.count + ")=" + digits(reports.deposits.total) + " withdrawals(" + reports.withdrawals.count + ")=" + digits(reports.withdrawals.total) +
    " | pageTeamDeposit=" + digits(pageTotals.teamDeposit) + " pageTeamWithdraw=" + digits(pageTotals.teamWithdraw));
  if (process.env.CHECK && process.env.CHECK.indexOf("=") > 0) {
    const [nm, amt] = process.env.CHECK.split("="); const want = Number(amt); const nk = (nm || "").trim().toLowerCase();
    const norm = (s) => (s || "").toLowerCase().replace(/[^a-z]/g, "");
    const near = (x) => x != null && Math.abs(Number(x) - want) < Math.max(1, want * 0.03);
    for (const c of clients) if ((c.name || "").toLowerCase().includes(nk)) {
      const team = clients.filter((x) => norm(x.ibName) === norm(c.name));
      const teamDep = team.reduce((a, x) => a + (x.deposits || 0), 0);
      const teamVol = team.reduce((a, x) => a + (x.volume || 0), 0);
      log("  CHECK '" + c.name + "': ownDeposits~=" + near(c.deposits) + " balance~=" + near(c.balance) + " commission~=" + near(c.commission) + " | teamDeposits~=" + near(teamDep) + " teamVol~=" + near(teamVol));
    }
  }

  if (!snap || (snap.availableCommission == null && snap.monthlyCommission == null && !clients.length)) {
    throw new Error("livv_parse_empty");
  }

  // Targeted diagnostic: given CHECK="name=amount", figure out which quantity for
  // that person equals the amount — so we learn the correct sub-IB-earnings formula.
  // Logs booleans only (does X match the amount you gave me), never other values.
  if (process.env.CHECK && process.env.CHECK.indexOf("=") > 0) {
    const [rawName, rawAmt] = process.env.CHECK.split("=");
    const want = Number(rawAmt);
    const needle = (rawName || "").trim().toLowerCase();
    const near = (x) => x != null && Math.abs(Number(x) - want) < Math.max(1, want * 0.02); // within 2%
    const norm = (s) => (s || "").toLowerCase().replace(/[^a-z]/g, "");
    const matches = clients.filter((c) => (c.name || "").toLowerCase().includes(needle));
    log("CHECK '" + needle + "'=" + want + " → roster matches: " + matches.length);
    for (const m of matches) {
      const team = clients.filter((c) => norm(c.ibName) === norm(m.name));
      const teamVol = team.reduce((a, c) => a + (c.volume || 0), 0);
      const teamComm = team.reduce((a, c) => a + (c.commission || 0), 0);
      const perLot = snap.payPerLot || 25;
      log("  '" + m.name + "' L" + m.level + " under '" + m.ibName + "': ownComm~=" + near(m.commission) +
        " ownVol~=" + near(m.volume) + " ownVolxPerLot~=" + near((m.volume || 0) * perLot) +
        " | teamSize=" + team.length + " teamVol~=" + near(teamVol) + " teamVolxPerLot~=" + near(teamVol * perLot) + " teamComm~=" + near(teamComm));
    }
  }

  // DEBUG cross-check: does each person's roster "Total Commission" equal Livv's
  // leaderboard commission for that sub-IB? If yes, the roster column IS their IB
  // commission and we can trust it for everyone. Logs booleans only, no amounts.
  if (DEBUG && snap.subIBs && snap.subIBs.length) {
    const norm = (s) => (s || "").toLowerCase().replace(/[^a-z]/g, "");
    const byName = {}; for (const c of clients) byName[norm(c.name)] = c;
    const perLot = snap.payPerLot || 25;
    for (const s of snap.subIBs) {
      const self = byName[norm(s.name)];
      const match = self ? (Math.abs((self.commission || 0) - (s.commission || 0)) < 0.01) : null;
      // team = clients whose sponsor (IB Name) is this sub-IB; does teamVol × perLot
      // (and teamVol × 25) equal their real leaderboard commission?
      const team = clients.filter((c) => norm(c.ibName) === norm(s.name));
      const teamVol = team.reduce((a, c) => a + (c.volume || 0), 0);
      const near = (x) => s.commission != null && Math.abs(x - s.commission) < Math.max(0.5, s.commission * 0.03);
      log("xcheck '" + s.name + "': rosterCommMatch=" + match + " teamSize=" + team.length + " teamVolxPerLot~=" + near(teamVol * perLot) + " teamVolx25~=" + near(teamVol * 25));
    }
  }

  // 4) post the broker snapshot (commission summary + full client roster)
  const sum = (f) => clients.reduce((a, c) => a + (Number(c[f]) || 0), 0);
  const broker = {
    name: "Livv Global",
    model: "commission",
    totals: {
      monthlyCommission: snap.monthlyCommission, availableCommission: snap.availableCommission,
      withdrawnCommission: snap.withdrawnCommission, clientTransaction: snap.clientTransaction,
      totalClients: snap.totalClients != null ? snap.totalClients : (clients.length || null),
      activeTraders: snap.activeTraders, ftd: snap.ftd, payPerLot: snap.payPerLot,
      roster: clients.length, funded: fundedCount, unfunded: clients.length - fundedCount,
      trading: tradingCount, totalBalance: Math.round(sum("balance") * 100) / 100, totalVolume: Math.round(sum("volume") * 100) / 100,
      // Prefer the exact "Team Deposit" figure Livv displays; fall back to the
      // summed deposit report only if the page figure couldn't be read.
      teamDeposits: (pageTotals.teamDeposit != null && pageTotals.teamDeposit > 0) ? pageTotals.teamDeposit : reports.deposits.total,
      teamWithdrawals: (pageTotals.teamWithdraw != null && pageTotals.teamWithdraw > 0) ? pageTotals.teamWithdraw : reports.withdrawals.total,
      netFunding: Math.round((((pageTotals.teamDeposit != null && pageTotals.teamDeposit > 0) ? pageTotals.teamDeposit : reports.deposits.total) - ((pageTotals.teamWithdraw != null && pageTotals.teamWithdraw > 0) ? pageTotals.teamWithdraw : reports.withdrawals.total)) * 100) / 100,
      depositCount: reports.deposits.count, withdrawalCount: reports.withdrawals.count,
    },
    subIBs: snap.subIBs || [],
    clients: clients,
  };
  const pr = await fetch(SITE + "/api/chat?kind=broker", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: ADMIN_KEY, source: "livv-hourly", broker }),
  });
  const pj = await pr.json().catch(() => null);
  log("posted to /track: status " + pr.status + " ok=" + !!(pj && pj.ok));
  if (!pj || !pj.ok) throw new Error("post_failed:" + pr.status + ":" + (pj && pj.error));
  log("done — Livv broker snapshot updated on /track");
}

main().catch((e) => { console.error("[livv-ib] ERROR:", String((e && e.message) || e)); process.exit(1); });
