// Drives index.html in Chromium with a fake clock (Asia/Taipei) and seeded localStorage, and reads
// what the page shows: the status chip, the split line under the big number, the payday and the
// per-day log. Run with `npm test` (installs nothing but Playwright; see CLAUDE.md, Testing).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".webmanifest": "application/manifest+json", ".png": "image/png" };
let server, base, browser;

before(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(root, decodeURIComponent(req.url.split("?")[0]) === "/" ? "index.html" : decodeURIComponent(req.url.split("?")[0]));
    fs.readFile(file, (err, data) => {
      res.writeHead(err ? 404 : 200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
      res.end(data);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

// 月薪 72,000 (a made-up figure): 300 an overtime hour, 2,400 a holiday's extra day (÷ 30). The meter's day is 月薪 ÷ the
// month's workdays: November 2026 has 21 (3,428.57 a day), December 22 (23 weekdays less 12/25). Insurance off, so the figures are gross.
const SALARY = 72000;
const cfgWith = (today, extra = {}) => ({
  salary: SALARY,
  startDate: "2026-11-01",
  rota: 1,
  lastBackup: "2026-11-19",
  ins: { labor: 0, health: 0, dependents: 0, net: false },
  today: { type: "normal", shift: 0, punch: 0, dutyPay: 1500, leave: { kind: "", from: "", to: "" }, ...today },
  ...extra,
});
const at = (local) => new Date(`${local}+08:00`);

/** Opens the page at `time` with `cfg` saved; returns the page and a reader for the shown text. */
async function open(cfg, time, seedLog) {
  const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "Asia/Taipei" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Seeded once per tab (sessionStorage survives a reload): a reload - the storage event of a save in another tab - must not put the seed back
  // and so set off a storage event of its own in the other tab
  await page.addInitScript(({ c, l }) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("salary-meter-v1", JSON.stringify(c));
    if (l) localStorage.setItem("salary-meter-extra-log", JSON.stringify(l));
  }, { c: cfg, l: seedLog || null });
  await page.clock.install({ time: at(time) });
  await page.goto(base);
  await page.clock.runFor(1000);
  const read = async () => ({
    status: await page.textContent("#status"),
    split: (await page.innerText("#split")).replace(/\s+/g, " "),
    payday: await page.textContent("#pdDate"),
  });
  const log = () => page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-extra-log") || "{}"));
  return { page, read, log, errors, close: () => context.close() };
}

test("a workday at 15:00 has 3 of its 8 paid hours left", async () => {
  const p = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T15:00:00");
  const shown = await p.read();
  assert.equal(shown.status, "跳表中");
  assert.match(shown.split, /到 18:00 還會再入帳 1,286/); // 3 of 8 hours left: 72,000 ÷ 21 × 3/8
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("lunch doesn't count, and before the shift nothing has", async () => {
  const lunch = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T12:30:00");
  assert.equal((await lunch.read()).status, "休息中");
  assert.match((await lunch.read()).split, /到 18:00 還會再入帳 2,143/); // 3 of 8 hours done, 5 left: 72,000 ÷ 21 × 5/8
  await lunch.close();
  const early = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T08:00:00");
  assert.equal((await early.read()).status, "上班前");
  await early.close();
});

test("weekday overtime: punched out at 20:00 is 2 hours at ×4/3, logged the next day", async () => {
  const punch = +at("2026-11-18T20:00:00");
  const p = await open(cfgWith({ date: "2026-11-18", punch }), "2026-11-18T21:00:00");
  assert.equal((await p.read()).status, "已下班");
  assert.match((await p.read()).split, /加班費 800/); // 2 × 300 × 4/3
  await p.page.clock.setSystemTime(at("2026-11-19T09:30:00"));
  await p.page.clock.runFor(1000);
  const rec = (await p.log())["2026-11-18"];
  assert.equal(rec.extra, 800);
  assert.equal(rec.ot, 2 * 3600e3);
  await p.close();
});

test("rest day: every hour is extra, the first 2 at ×4/3 and the next at ×5/3", async () => {
  const punch = +at("2026-11-21T13:00:00"); // 09:00-13:00 less lunch from 12:00 = 3 hours
  const p = await open(cfgWith({ date: "2026-11-21", type: "rest", punch }), "2026-11-21T14:00:00");
  // 2 × 300 × 4/3 + 1 × 300 × 5/3 = 800 + 500
  assert.match((await p.read()).split, /休息日加班費 1,300/);
  await p.close();
});

test("holiday: punched out after 3 hours still earns the whole extra day", async () => {
  const punch = +at("2026-11-20T13:00:00");
  const p = await open(cfgWith({ date: "2026-11-20", type: "holiday", punch }), "2026-11-20T15:00:00");
  assert.match((await p.read()).split, /假日加發工資 2,400/);
  await p.close();
});

test("a night shift past midnight stays on the meter until its end", async () => {
  // 夜輪 19:30-07:30, break 00:00-01:00
  const p = await open(cfgWith({ date: "2026-11-18", shift: 2 }), "2026-11-19T02:00:00");
  const shown = await p.read();
  assert.equal(shown.status, "跳表中");
  // 19:30-02:00 less the break = 5.5 of 11 paid hours, 5.5 left
  assert.match(shown.split, /到 07:30 還會再入帳 1,714/); // 72,000 ÷ 21 × 5.5/11
  await p.close();
});

test("a night shift from the month's last day keeps the month card on that month after midnight", async () => {
  // 夜輪 12/31 19:30 – 1/1 07:30 (整班看上班日): at 02:00 it is still December's, 5.5 of its 11 paid hours done
  const p = await open(cfgWith({ date: "2026-12-31", shift: 2 }), "2027-01-01T02:00:00");
  assert.equal((await p.read()).status, "跳表中");
  assert.equal(await p.page.textContent("#mBase"), "NT$70,364"); // 72,000 × 21.5/22
  assert.equal(await p.page.textContent("#mExtraLabel"), "加班／值班（11/21–12/20）");
  // Once that shift is over (not punched: 4 hours past its end), the card moves on to January; 1/1 is a holiday
  await p.page.clock.setSystemTime(at("2027-01-01T12:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#mBase"), "NT$0");
  assert.equal(await p.page.textContent("#mExtraLabel"), "加班／值班（12/21–1/20）");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("past midnight on a night shift from the month's last day, the record list stays on that month", async () => {
  // 結算到月底 (otCut 0): the list shows the month's records. At 02:00 on 1/1 the 12/31 夜輪 is still on the meter (整班看上班日), so
  // December's records stay; the list used to follow the clock and jump to 「1/1 以來還沒有」 for the rest of the shift
  const rec = { type: "normal", shift: 0, punch: 0, leave: { kind: "personal", from: "09:00", to: "18:00" }, ot: 0, extra: 0, deduct: 2400 };
  const p = await open(cfgWith({ date: "2026-12-31", shift: 2 }, { otCut: 0 }), "2027-01-01T02:00:00", { "2026-12-15": rec });
  assert.equal((await p.read()).status, "跳表中");
  assert.match(await p.page.textContent("#logList"), /12\/15/);
  // Once that shift is over (4 hours past its end, not punched), the list moves on to January like the month card
  await p.page.clock.setSystemTime(at("2027-01-01T12:00:00"));
  await p.page.clock.runFor(1000);
  assert.match(await p.page.textContent("#logList"), /1\/1 以來還沒有加班或請假紀錄/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("a day off says so; a day before the start date earns nothing", async () => {
  const off = await open(cfgWith({ date: "2026-11-22", type: "off" }), "2026-11-22T11:00:00");
  assert.equal((await off.read()).status, "放假中");
  await off.close();
  const before = await open(cfgWith({ date: "2026-10-30" }, { startDate: "2026-11-02" }), "2026-10-30T11:00:00");
  assert.equal((await before.read()).status, "還沒到職");
  await before.close();
});

test("a day off: the meter shows the month so far and the next payday, no row of zeros, no countdown or full bar", async () => {
  const p = await open(cfgWith({ date: "2026-11-22", type: "off" }), "2026-11-22T11:00:00");
  await p.page.clock.runFor(4000);
  const seen = (sel) => p.page.locator(sel).isVisible();
  assert.equal(await p.page.textContent("#mtLabel"), "本月實領累積");
  // the big number is 目前實領累積, the line under it the card's 預估整月實領
  const big = +(await p.page.getAttribute("#earned", "aria-label")).match(/^NT\$([\d.]+)，/)[1];
  assert.equal("NT$" + Math.round(big).toLocaleString("en-US"), await p.page.textContent("#mNet"));
  assert.ok(big > 0);
  assert.equal(await p.page.textContent("#offFull"), await p.page.textContent("#mFull"));
  assert.equal(await p.page.textContent("#offPay"), "11/30・8 天後");
  assert.deepEqual([await seen("#rates"), await seen("#offRates"), await seen("#cdCard")], [false, true, false]);
  await p.page.locator("#types button", { hasText: "平日上班" }).click();
  await p.page.clock.runFor(4000);
  assert.equal(await p.page.textContent("#mtLabel"), "今日已入帳");
  assert.deepEqual([await seen("#rates"), await seen("#offRates"), await seen("#countdown"), await seen("#bar")], [true, false, true, true]);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("no start date and no workday ticked: the page still runs", async () => {
  // share 0 used to read the start date for its note, and with none the start-up refresh() threw before setInterval(tick)
  const p = await open(cfgWith({ date: "2026-12-18", type: "off" }, { startDate: "", workDays: [] }), "2026-12-18T10:00:00");
  assert.equal((await p.read()).status, "放假中");
  assert.match(await p.page.textContent("#mNote"), /這個月沒有排到上班日/);
  const clock = await p.page.textContent("#clock");
  await p.page.clock.runFor(2000);
  assert.notEqual(await p.page.textContent("#clock"), clock);   // tick() keeps running
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("事假 13:00-18:00 deducts 5 hours at 月薪 ÷ 240, logged the next day", async () => {
  const p = await open(cfgWith({ date: "2026-11-18", leave: { kind: "personal", from: "13:00", to: "18:00" } }), "2026-11-18T19:00:00");
  await p.page.clock.setSystemTime(at("2026-11-19T09:30:00"));
  await p.page.clock.runFor(1000);
  assert.equal((await p.log())["2026-11-18"].deduct, 1500); // 5 × 300
  await p.close();
});

test("a new day starts as the weekday rule says: Saturday is a day off", async () => {
  const p = await open(cfgWith({ date: "2026-11-20" }), "2026-11-20T20:00:00");
  await p.page.clock.setSystemTime(at("2026-11-21T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal((await p.read()).status, "放假中");
  await p.close();
});

test("payday on the month's last day moves back over the weekend", async () => {
  // 2027-02-28 is a Sunday: paid Friday 2/26
  const p = await open(cfgWith({ date: "2027-02-10" }, { payDay: 0 }), "2027-02-10T10:00:00");
  assert.match((await p.read()).payday, /^2\/26（五）/);
  await p.close();
});

test("特休 is logged although it deducts nothing, and the anniversary year's balance drops by it", async () => {
  // 1 year of service on 2026-11-01: 7 days for 2026-11-01 – 2027-10-31
  const p = await open(cfgWith({ date: "2026-11-18", leave: { kind: "annual", from: "09:00", to: "18:00" } }, { startDate: "2025-11-01" }), "2026-11-18T19:00:00");
  await p.page.clock.setSystemTime(at("2026-11-19T09:30:00"));
  await p.page.clock.runFor(1000);
  assert.equal((await p.log())["2026-11-18"].leave.kind, "annual");
  await p.page.evaluate(() => { document.getElementById("yearBox").open = true; });
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#yAnnualLabel"), "特休（2026/11/1–2027/10/31）");
  assert.equal(await p.page.textContent("#yAnnual"), "剩 6 天（共 7 天，已請 8 小時）"); // lunch is not leave
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("before 6 months there is no 特休 yet, and it says when the 3 days start", async () => {
  const p = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T10:00:00");
  await p.page.evaluate(() => { document.getElementById("yearBox").open = true; });
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#yAnnual"), "到職滿半年（2027/5/1）起有 3 天");
  await p.close();
});

test("特休 from a start on the 29th-31st falls on the month's last day in a month without that day", async () => {
  const annual = async (startDate, date) => {
    const p = await open(cfgWith({ date }, { startDate }), `${date}T10:00:00`);
    await p.page.evaluate(() => { document.getElementById("yearBox").open = true; });
    await p.page.clock.runFor(1000);
    const out = [await p.page.textContent("#yAnnualLabel"), await p.page.textContent("#yAnnual")];
    assert.deepEqual(p.errors, []);
    await p.close();
    return out;
  };
  // 8/31 + 6 months is 2/28, not 3/3
  assert.deepEqual(await annual("2026-08-31", "2026-11-18"), ["特休", "到職滿半年（2027/2/28）起有 3 天"]);
  // 5/31 + 6 months is 11/30: the 3 days start that day, not 12/1
  assert.deepEqual(await annual("2026-05-31", "2026-11-30"), ["特休（2026/11/30–2027/5/30）", "剩 3 天（共 3 天，已請 0 小時）"]);
  // 2/29's anniversaries are 2/28 in other years, not 3/1
  assert.deepEqual(await annual("2024-02-29", "2026-11-18"), ["特休（2026/2/28–2027/2/27）", "剩 10 天（共 10 天，已請 0 小時）"]);
});

test("leave after the 20th is deducted on next month's payday, like overtime", async () => {
  const rec = (kind, deduct) => ({ type: "normal", shift: 0, punch: 0, leave: { kind, from: "09:00", to: "18:00" }, ot: 0, extra: 0, deduct });
  const log = { "2026-11-18": rec("personal", 1333), "2026-11-23": rec("sick", 1200) };
  const nov = await open(cfgWith({ date: "2026-11-30" }), "2026-11-30T10:00:00", log);
  assert.equal(await nov.page.textContent("#mLeaveLabel"), "請假扣薪（10/21–11/20）");
  assert.equal(await nov.page.textContent("#mLeave"), "−NT$1,333");
  assert.deepEqual(nov.errors, []);
  await nov.close();
  const dec = await open(cfgWith({ date: "2026-12-01" }), "2026-12-01T10:00:00", log);
  assert.equal(await dec.page.textContent("#mLeave"), "−NT$1,200");
  await dec.close();
});

test("a day off earns nothing on the meter, and the month card stands still", async () => {
  // 2026-12-01 is a Tuesday: 12/1–12/4 are the month's first 4 workdays
  const p = await open(cfgWith({ date: "2026-12-05", type: "off" }), "2026-12-05T11:00:00");
  assert.match((await p.read()).split, /跳表不跳/);
  assert.equal(await p.page.textContent("#mBase"), "NT$13,091"); // 72,000 × 4/22
  await p.page.clock.setSystemTime(at("2026-12-05T17:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#mBase"), "NT$13,091");
  assert.equal(await p.page.textContent("#perDay"), "3,273"); // 72,000 ÷ 22
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a shift rotation, holiday pay goes to the holiday's own date, not the weekday 補假", async () => {
  // 日輪, 日輪, off, off from 2027-10-10: 國慶 falls on Sunday 10/10 (worked holiday), its 補假 Monday 10/11 is an ordinary shift
  const cycle = { start: "2027-10-10", days: [1, 1, -1, -1] };
  const p = await open(cfgWith({ date: "2027-10-09", shift: 1 }, { cycle }), "2027-10-09T20:00:00");
  await p.page.clock.setSystemTime(at("2027-10-10T10:00:00"));
  await p.page.clock.runFor(1000);
  const type = () => p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.type);
  assert.equal(await type(), "holiday");
  assert.equal((await p.read()).status, "假日出勤");
  await p.page.clock.setSystemTime(at("2027-10-11T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal(await type(), "normal");
  assert.equal((await p.read()).status, "跳表中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("the month card accrues over the workdays' paid hours", async () => {
  // 12/1 whole, 12/2 09:00–15:00 less lunch = 5 of 8 hours: 1.625 of 22 workdays
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T15:00:00");
  assert.equal(await p.page.textContent("#mBase"), "NT$5,318");
  await p.close();
});

test("a national holiday on a weekday starts as a day off", async () => {
  const p = await open(cfgWith({ date: "2026-12-24" }), "2026-12-24T20:00:00");
  await p.page.clock.setSystemTime(at("2026-12-25T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal((await p.read()).status, "放假中");
  await p.close();
});

test("the first month is prorated by workdays on the payroll", async () => {
  // Start 11/16 (Monday): 11 of November's 21 workdays
  const p = await open(cfgWith({ date: "2026-11-30" }, { startDate: "2026-11-16" }), "2026-11-30T19:00:00");
  assert.equal(await p.page.textContent("#mBase"), "NT$37,714"); // 72,000 × 11/21
  await p.close();
});

test("insurance follows the year's table: 勞保 12.5% in 2026, 13% from 2027", async () => {
  // 月薪 72,000: 勞保 45,800 (top grade), 健保 72,800; month done, so the whole month's share shows
  const ins = { labor: 0, health: 0, dependents: 0, net: true };
  const dec = await open(cfgWith({ date: "2026-12-31" }, { ins }), "2026-12-31T20:00:00");
  assert.equal(await dec.page.textContent("#mIns"), "−NT$2,274"); // 45,800 × 12.5% × 20% = 1,145 + 72,800 × 5.17% × 30% = 1,129
  await dec.close();
  const jan = await open(cfgWith({ date: "2027-01-30", type: "off" }, { ins }), "2027-01-30T10:00:00");
  // 就業保險 has its own table from 2027, up to 50,600: 45,800 × 12% × 20% = 1,099 + 50,600 × 1% × 20% = 101, + 1,129
  assert.equal(await jan.page.textContent("#mIns"), "−NT$2,329");
  assert.match(await jan.page.textContent("#insSummary"), /勞保 NT\$1,200（45,800 × 12% × 20% ＋ 就業保險 50,600 × 1% × 20%）/);
  assert.deepEqual(jan.errors, []);
  await jan.close();
  // 2027's first grade is the new minimum wage, 30,900
  const low = await open(cfgWith({ date: "2027-01-05" }, { salary: 30000 }), "2027-01-05T10:00:00");
  assert.equal(await low.page.getAttribute("#insLabor", "placeholder"), "自動：30,900");
  assert.equal(await low.page.getAttribute("#insHealth", "placeholder"), "自動：30,900");
  await low.close();
});

test("labor insurance matches 勞保局's 2027 table grade by grade", async () => {
  // 一般單位保險費分擔金額表 from 116/1/1, the employee's share of a whole month; each insurance rounds on its own (40,100 is 1,042, not 1,043)
  const table = { 30900: "804", 31800: "827", 33300: "866", 34800: "905", 36300: "944", 38200: "993", 40100: "1,042", 42000: "1,092", 43900: "1,142", 45800: "1,191", 48000: "1,195", 50000: "1,200" };
  const p = await open(cfgWith({ date: "2027-01-05" }), "2027-01-05T10:00:00");
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; document.getElementById("setPay").open = true; });
  for (const [salary, share] of Object.entries(table)) {
    await p.page.fill("#salary", salary);
    assert.match(await p.page.textContent("#insSummary"), new RegExp("勞保 NT\\$" + share + "（"), salary);
  }
  // A lower 勞保 grade typed in is what both are reported at
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; document.getElementById("setIns").open = true; });
  await p.page.fill("#insLabor", "42000");
  assert.match(await p.page.textContent("#insSummary"), /勞保 NT\$1,092（42,000 × 13% × 20%）/);
  await p.close();
});

test("每月固定扣款 comes off the month's take-home and shows in the breakdown", async () => {
  const p = await open(cfgWith({ date: "2026-12-31" }, { fixedDeduct: 900 }), "2026-12-31T20:00:00");
  const net = (await p.page.textContent("#mNet")).replace(/\D/g, "");
  assert.equal(await p.page.textContent("#mFixed"), "−NT$900");
  assert.equal(await p.page.textContent("#mFull"), await p.page.textContent("#mNet"));   // the month is done
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; document.getElementById("setIns").open = true; });
  await p.page.fill("#fixedDeduct", "0");
  assert.equal(await p.page.isHidden("#mFixedRow"), true);
  assert.equal(+(await p.page.textContent("#mNet")).replace(/\D/g, "") - +net, 900);
  // Emptying it keeps the saved amount, like the other number fields
  await p.page.fill("#fixedDeduct", "850");
  await p.page.fill("#fixedDeduct", "");
  await p.page.locator("#fixedDeduct").blur();
  assert.equal(await p.page.inputValue("#fixedDeduct"), "850");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("with take-home on, the day's pay under the meter is take-home too", async () => {
  // (72,000 − 1,145 − 1,129 − 360 福利金) ÷ 22 = 3,153
  const p = await open(cfgWith({ date: "2026-12-02" }, { ins: { labor: 0, health: 0, dependents: 0, net: true } }), "2026-12-02T10:00:00");
  assert.equal(await p.page.textContent("#perDay"), "3,153");
  assert.equal(await p.page.textContent("#perDayLabel"), "實領日薪");
  await p.close();
});

test("the settings' cut-off note follows the chosen day", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }, { otCut: 25 }), "2026-12-02T10:00:00");
  assert.match(await p.page.textContent("#cutHint"), /結算到 25 號，代表上月 26 日到本月 25 日/);
  await p.close();
});

test("ticking another weekday as a workday updates the day's pay right away", async () => {
  // Wednesday 12/2; with Saturdays December has 26 workdays: 72,000 ÷ 26
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  assert.equal(await p.page.textContent("#perDay"), "3,273");
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; document.getElementById("setWork").open = true; });
  await p.page.locator("#workDays input").nth(6).check();
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#perDay"), "2,769");
  await p.close();
});

test("leaving early without leave still pays the whole day, like the month card", async () => {
  const punch = +at("2026-12-02T14:00:00");
  const p = await open(cfgWith({ date: "2026-12-02", punch }), "2026-12-02T20:00:00");
  await p.page.clock.runFor(5000);
  assert.match(await p.page.getAttribute("#earned", "aria-label"), /^NT\$3272\.73，/); // 72,000 ÷ 22
  assert.match((await p.read()).split, /今天的份都入帳了/);
  await p.close();
});

test("復原 after 我下班了 puts the overtime back on the meter", async () => {
  // 19:00, overtime confirmed: 1 hour in at ×4/3 = 400
  const p = await open(cfgWith({ date: "2026-11-18", otConfirmed: true }), "2026-11-18T19:00:00");
  assert.equal((await p.read()).status, "加班中");
  await p.page.click("#punchBtn");
  await p.page.clock.runFor(1000);
  assert.equal((await p.read()).status, "已下班");
  assert.match(await p.page.textContent("#toast"), /打卡下班 19:00.*復原/);
  await p.page.click("#toastUndo");
  await p.page.clock.runFor(1000);
  assert.equal((await p.read()).status, "加班中");
  const today = await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today);
  assert.equal(today.punch, 0);
  assert.equal(today.otConfirmed, true);
  // still counting: half an hour later the second unit has landed (1.5 hours × 300 × 4/3)
  await p.page.clock.runFor(30 * 60e3);
  assert.match((await p.read()).split, /加班費 600/);
  assert.deepEqual(p.errors, []);
  await p.close();
  const none = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  await none.page.setViewportSize({ width: 1280, height: 800 });
  assert.equal(await none.page.evaluate(() => getComputedStyle(document.querySelector("#logList").closest(".card")).flexGrow), "0");   // no records: a short card
  await none.close();
});

test("復原 after tapping 放假 puts the workday back; the button goes after 5 seconds", async () => {
  const p = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T10:00:00");
  await p.page.locator("#types button", { hasText: "放假" }).click();
  await p.page.clock.runFor(500);
  assert.equal((await p.read()).status, "放假中");
  await p.page.click("#toastUndo");
  await p.page.clock.runFor(500);
  assert.equal((await p.read()).status, "跳表中");
  assert.equal(await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.type), "normal");
  // a second change: no tap on 復原, it disappears with the toast
  await p.page.locator("#types button", { hasText: "放假" }).click();
  await p.page.clock.runFor(6000);
  assert.equal(await p.page.locator("#toastUndo").count(), 0);
  assert.equal((await p.read()).status, "放假中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("settings are grouped, each summary showing the current values", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }, { payDay: 0 }), "2026-12-02T10:00:00");
  const open_ = (id) => p.page.evaluate((i) => document.getElementById(i).open, id);
  assert.equal(await open_("setPay"), true);
  for (const id of ["setWork", "setIns", "setShift", "setBk"]) assert.equal(await open_(id), false);
  assert.equal(await p.page.textContent("#sumPay"), "月薪 72,000 · 每月最後一個工作日發薪");
  assert.equal(await p.page.textContent("#sumWork"), "上班日 週一、二、三、四、五");
  assert.equal(await p.page.textContent("#sumBk"), "上次匯出 2026-11-19");
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; });
  await p.page.fill("#payDay", "5");
  await p.page.fill("#salary", "45000");
  await p.page.clock.runFor(500);
  assert.equal(await p.page.textContent("#sumPay"), "月薪 45,000 · 每月 5 號發薪");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a shift rotation, a shift that falls on a national holiday is worked holiday pay", async () => {
  // 日輪, 日輪, off, off, 夜輪, 夜輪, off, off from 2026-12-31: 元旦 2027-01-01 is the second 日輪 (07:30-19:30)
  const cycle = { start: "2026-12-31", days: [1, 1, -1, -1, 2, 2, -1, -1] };
  const p = await open(cfgWith({ date: "2026-12-31", shift: 1 }, { cycle }), "2026-12-31T20:00:00");
  await p.page.clock.setSystemTime(at("2027-01-01T10:00:00"));
  await p.page.clock.runFor(1000);
  const today = await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today);
  assert.equal(today.type, "holiday");
  assert.equal(today.shift, 1);
  assert.equal((await p.read()).status, "假日出勤");
  assert.match((await p.read()).split, /假日加發工資 750/); // 2.5 of the 8 hours the extra day (72,000 ÷ 30 = 2,400) accrues over
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("a punch-out more than 4 hours past the end asks first; declined, it isn't recorded", async () => {
  // 日班 09:00-18:00: 07:00 can only be 07:00 the next morning, 13 hours past the end (AM / PM picked wrong)
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T19:00:00");
  const dialogs = [];
  let accept = false;
  p.page.on("dialog", (d) => { dialogs.push(d.message()); accept ? d.accept() : d.dismiss(); });
  const punch = () => p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.punch);
  await p.page.evaluate(() => { document.getElementById("adjBox").open = true; });
  await p.page.fill("#punchTime", "07:00");
  await p.page.clock.runFor(500);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /晚超過 4 小時/);
  assert.equal(await punch(), 0);
  assert.equal(await p.page.inputValue("#punchTime"), "");
  await p.page.fill("#punchTime", "20:00"); // inside the cap: no question
  await p.page.clock.runFor(500);
  assert.equal(dialogs.length, 1);
  assert.equal(await punch(), +at("2026-12-02T20:00:00"));
  accept = true;
  await p.page.fill("#punchTime", "07:00");
  await p.page.clock.runFor(500);
  assert.equal(dialogs.length, 2);
  assert.equal(await punch(), +at("2026-12-03T07:00:00"));
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("補登 asks first when the punch-out is more than 4 hours past the end", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  let accept = false;
  p.page.on("dialog", (d) => (accept ? d.accept() : d.dismiss()));
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-01");
  await p.page.fill("#lfPunch", "06:00"); // 06:00 on 12/2: 12 hours past 18:00
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-01"], undefined);
  assert.equal(await p.page.isVisible("#logForm"), true);
  accept = true;
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-01"].ot, 12 * 3600e3);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("事假 filled in ahead with 補登 is still there when its day starts", async () => {
  const p = await open(cfgWith({ date: "2026-12-11" }), "2026-12-11T10:00:00");
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-14"); // next Monday
  await p.page.selectOption("#lfLeave", "personal"); // 09:00-18:00, the shift's hours
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-14"].deduct, 2400); // 8 hours × 300
  await p.page.clock.setSystemTime(at("2026-12-14T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal((await p.read()).status, "請假中");
  assert.equal((await p.log())["2026-12-14"].deduct, 2400);
  assert.equal(await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.leave.kind), "personal");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("deleting today's record on a Saturday puts the day back to 放假, not a workday", async () => {
  const p = await open(cfgWith({ date: "2026-11-21", type: "rest" }), "2026-11-21T14:00:00");
  assert.ok((await p.log())["2026-11-21"].extra > 0); // worked on the rest day
  await p.page.click("#logList li button.linkbtn");
  await p.page.click("#lfDelete");
  await p.page.clock.runFor(500);
  assert.equal((await p.read()).status, "放假中");
  assert.equal((await p.log())["2026-11-21"], undefined);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("the meter stops redrawing while the amount stands still and starts again when it moves", async () => {
  const label = () => p.page.getAttribute("#earned", "aria-label");
  const p = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T12:30:00");
  await p.page.clock.runFor(5000);
  assert.match(await label(), /^NT\$1285\.71，/); // lunch: 3 of 8 hours, 72,000 ÷ 21 × 3/8
  await p.page.clock.setSystemTime(at("2026-11-18T13:30:00"));
  await p.page.clock.runFor(5000);
  assert.match(await label(), /^NT\$150[01]\.\d\d，/); // 3.5 hours and a few seconds
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("outside the home-screen app, a hint to add it shows until dismissed", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  assert.equal(await p.page.isVisible("#a2hs"), true);
  await p.page.click("#a2hsOk");
  assert.equal(await p.page.isVisible("#a2hs"), false);
  await p.page.reload();
  assert.equal(await p.page.isVisible("#a2hs"), false);
  await p.close();
});

test("past the last year of national holidays, the month card says they aren't in yet", async () => {
  const dec = await open(cfgWith({ date: "2027-12-29" }), "2027-12-29T10:00:00");
  assert.equal(await dec.page.isVisible("#mHol"), false);
  await dec.close();
  const p = await open(cfgWith({ date: "2028-03-01" }), "2028-03-01T10:00:00");
  assert.equal(await p.page.isVisible("#mHol"), true);
  assert.match(await p.page.textContent("#mHol"), /^2028 年的國定假日還沒加進來/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a shift rotation, a holiday shift on a day the app wasn't opened still earns its holiday pay", async () => {
  // 日班, 日班, off, off from 2026-12-24: 12/25 (聖誕節／行憲紀念日) is the second 日班; last opened 12/24, next opened 12/26
  const cycle = { start: "2026-12-24", days: [0, 0, -1, -1] };
  const p = await open(cfgWith({ date: "2026-12-24" }, { cycle }), "2026-12-26T10:00:00");
  const rec = (await p.log())["2026-12-25"];
  assert.equal(rec.type, "holiday");
  assert.equal(rec.extra, 2400); // one extra day: 72,000 ÷ 30
  assert.equal((await p.read()).status, "放假中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("moving today's 補登 record to another date takes its leave off today", async () => {
  const p = await open(cfgWith({ date: "2026-12-10" }), "2026-12-10T10:00:00");
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-10"); // meant for tomorrow, picked today by mistake
  await p.page.selectOption("#lfLeave", "personal"); // 09:00-18:00
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-10"].deduct, 2400);
  await p.page.click("#logList li button.linkbtn");
  await p.page.fill("#lfDate", "2026-12-11");
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(1000);
  assert.equal((await p.log())["2026-12-10"], undefined);
  assert.equal((await p.log())["2026-12-11"].deduct, 2400);
  assert.equal(await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.leave.kind), "");
  assert.equal((await p.read()).status, "跳表中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("補登 starts as the picked day was planned: its shift, its end and a day off as 休息日", async () => {
  // 日輪, 日輪, 夜輪, 夜輪, off, off from 2026-12-21; today 12/23 is 夜輪
  const cycle = { start: "2026-12-21", days: [1, 1, 2, 2, -1, -1] };
  const p = await open(cfgWith({ date: "2026-12-23", shift: 2 }, { cycle }), "2026-12-23T10:00:00");
  await p.page.click("#logAdd");
  assert.equal(await p.page.inputValue("#lfDate"), "2026-12-22"); // yesterday, a 日輪
  assert.equal(await p.page.inputValue("#lfShift"), "1");
  assert.equal(await p.page.inputValue("#lfPunch"), "19:30");
  await p.page.fill("#lfDate", "2026-12-24");
  assert.equal(await p.page.inputValue("#lfShift"), "2");
  assert.equal(await p.page.inputValue("#lfPunch"), "07:30");
  assert.equal(await p.page.inputValue("#lfType"), "normal");
  await p.page.fill("#lfDate", "2026-12-25");
  assert.equal(await p.page.inputValue("#lfType"), "rest");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("今天是 says what tomorrow is", async () => {
  const cycle = { start: "2026-12-21", days: [1, 1, 2, 2, -1, -1] };
  const rota = await open(cfgWith({ date: "2026-12-22", shift: 1 }, { cycle }), "2026-12-22T10:00:00");
  assert.equal(await rota.page.textContent("#tmrw"), "明天：夜輪 19:30–07:30");
  await rota.close();
  const fri = await open(cfgWith({ date: "2026-12-11" }), "2026-12-11T10:00:00");
  assert.equal(await fri.page.textContent("#tmrw"), "明天放假");
  await fri.close();
  // tomorrow filled in ahead with 補登: what it will start as, its leave included
  const ahead = await open(cfgWith({ date: "2026-12-10" }), "2026-12-10T10:00:00", {
    "2026-12-11": { type: "normal", shift: 0, punch: +at("2026-12-11T18:00:00"), otConfirmed: false, dutyPay: 1500,
      leave: { kind: "personal", from: "09:00", to: "18:00" }, ot: 0, extra: 0, deduct: 2400 },
  });
  assert.equal(await ahead.page.textContent("#tmrw"), "明天：日班 09:00–18:00，事假 09:00–18:00");
  await ahead.close();
});

test("the very first open on a Saturday starts as 放假, not a workday", async () => {
  const p = await open(null, "2026-11-21T10:00:00");
  assert.equal((await p.read()).status, "放假中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("取消打卡 beside the punch-out puts the question back", async () => {
  const p = await open(cfgWith({ date: "2026-11-18", punch: +at("2026-11-18T19:00:00") }), "2026-11-18T19:30:00");
  assert.equal((await p.read()).status, "已下班");
  await p.page.click("#punchUndo");
  await p.page.clock.runFor(500);
  assert.equal((await p.read()).status, "下班了嗎？");
  assert.equal(await p.page.isVisible("#punchUndo"), false);
  assert.equal(await p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).today.punch), 0);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("a day left at 下班了嗎？ asks the next day, and 補登 opens on it", async () => {
  const p = await open(cfgWith({ date: "2026-12-10" }), "2026-12-11T10:00:00");
  assert.equal(await p.page.isVisible("#missRow"), true);
  assert.equal(await p.page.textContent("#missText"), "昨天沒回答有沒有加班，要補登嗎？");
  await p.page.click("#missAdd");
  assert.equal(await p.page.isVisible("#missRow"), false);
  assert.equal(await p.page.isVisible("#logForm"), true);
  assert.equal(await p.page.inputValue("#lfDate"), "2026-12-10");
  assert.equal(await p.page.inputValue("#lfShift"), "0");
  await p.page.fill("#lfPunch", "20:00");
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-10"].extra, 800); // 2 × 300 × 4/3
  assert.deepEqual(p.errors, []);
  await p.close();
  // punched out: nothing to ask
  const punched = await open(cfgWith({ date: "2026-12-10", punch: +at("2026-12-10T18:00:00") }), "2026-12-11T10:00:00");
  assert.equal(await punched.page.isVisible("#missRow"), false);
  await punched.close();
});

test("the 要補登嗎？ question stays after a reload until it is answered", async () => {
  const p = await open(cfgWith({ date: "2026-12-10" }), "2026-12-11T10:00:00");
  assert.equal(await p.page.isVisible("#missRow"), true);
  const context = p.page.context();
  // the phone reloads the app before the question is answered (no seeding this time: the page's own saved state)
  const reopen = async (time) => {
    const page = await context.newPage();
    await page.clock.install({ time: at(time) });
    await page.goto(base);
    await page.clock.runFor(1000);
    return page;
  };
  await p.page.close();
  const again = await reopen("2026-12-11T10:05:00");
  assert.equal(await again.isVisible("#missRow"), true);
  assert.equal(await again.textContent("#missText"), "昨天沒回答有沒有加班，要補登嗎？");
  await again.click("#missNo");
  await again.close();
  const answered = await reopen("2026-12-11T10:10:00");
  assert.equal(await answered.isVisible("#missRow"), false);
  await p.close();
});

test("a 值班 day doesn't ask about overtime past its end, nor the next day", async () => {
  const p = await open(cfgWith({ date: "2026-12-10", type: "duty" }), "2026-12-10T18:30:00");
  assert.equal((await p.read()).status, "已下班");
  assert.equal(await p.page.isVisible("#askRow"), false);
  await p.page.clock.setSystemTime(at("2026-12-11T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.isVisible("#missRow"), false);
  assert.equal((await p.log())["2026-12-10"].extra, 1500); // the allowance is still settled
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("補登 on a day that already has a record starts from it, so adding overtime keeps its leave", async () => {
  const p = await open(cfgWith({ date: "2026-12-11" }), "2026-12-11T10:00:00");
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-14");
  await p.page.selectOption("#lfLeave", "personal"); // 09:00-18:00
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-14");
  assert.equal(await p.page.inputValue("#lfLeave"), "personal");
  await p.page.fill("#lfPunch", "20:00");
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  const rec = (await p.log())["2026-12-14"];
  assert.equal(rec.deduct, 2400);
  assert.equal(rec.extra, 800); // 2 × 300 × 4/3
  // another day picked after it doesn't take its leave along
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-14");
  await p.page.fill("#lfDate", "2026-12-15");
  assert.equal(await p.page.inputValue("#lfLeave"), "");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("ticking today's weekday on a national holiday keeps it 放假", async () => {
  const p = await open(cfgWith({ date: "2026-12-25", type: "off" }), "2026-12-25T10:00:00"); // a Friday
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; document.getElementById("setWork").open = true; });
  await p.page.locator("#workDays input").nth(5).uncheck();
  await p.page.locator("#workDays input").nth(5).check();
  await p.page.clock.runFor(500);
  assert.equal((await p.read()).status, "放假中");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("paydays left this year count next January's when a holiday moves it back into December", async () => {
  // payday the 1st: 2027-01-01 is a holiday, so January's pay comes on Thursday 2026-12-31
  const p = await open(cfgWith({ date: "2026-12-12", type: "off" }, { payDay: 1 }), "2026-12-12T10:00:00");
  await p.page.evaluate(() => { document.getElementById("yearBox").open = true; });
  await p.page.clock.runFor(500);
  assert.equal(await p.page.textContent("#yPayLeft"), "1 次");
  assert.match((await p.read()).payday, /^12\/31/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a phone, the toggles, the day-type buttons and 復原 are at least 44 px tall", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  await p.page.setViewportSize({ width: 390, height: 844 });
  await p.page.locator("#types button", { hasText: "放假" }).click();
  await p.page.clock.runFor(500);
  const sizes = await p.page.$$eval(".more > summary, details.card > summary, #types button, #toastUndo",
    (els) => els.map((e) => [e.textContent.trim().slice(0, 10), e.getBoundingClientRect().height]));
  assert.equal(sizes.length, 3 + 2 + 5 + 1);
  for (const [name, h] of sizes) assert.ok(h >= 44, `${name} is ${h.toFixed(1)} px tall`);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a phone, the settings' and 調整今天's fields are at least 44 px tall", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  await p.page.setViewportSize({ width: 390, height: 844 });
  await p.page.evaluate(() => { document.querySelectorAll("details").forEach((d) => { d.open = true; }); });
  const sizes = await p.page.$$eval(".form input:not([type=checkbox]), .form select, .shift input",
    (els) => els.filter((e) => e.offsetParent).map((e) => [e.id, e.getBoundingClientRect().height]));
  assert.ok(sizes.length >= 20, `only ${sizes.length} fields`);
  for (const [id, h] of sizes) assert.ok(h >= 44, `#${id} is ${h.toFixed(1)} px tall`);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("on a computer the cards sit in two columns (today left, the month right), on a phone in one; the settings run across", async () => {
  // with a record: the records card takes the shorter column's spare room (without one it stays short, below)
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00", { "2026-12-01": 800 });
  const boxes = () => p.page.evaluate(() => Object.fromEntries(["#earned", "#countdown", "#types", "#mFull", "#logList", "#yearBox", "#settingsBox"]
    .map((sel) => { const card = document.querySelector(sel).closest(".meter, .card"); const r = card.getBoundingClientRect(); return [sel, { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) }]; })));
  await p.page.setViewportSize({ width: 1280, height: 800 });
  let b = await boxes();
  for (const sel of ["#countdown", "#types"]) assert.equal(b[sel].x, b["#earned"].x, sel);
  for (const sel of ["#logList", "#yearBox"]) assert.equal(b[sel].x, b["#mFull"].x, sel);
  assert.ok(b["#mFull"].x >= b["#earned"].x + b["#earned"].w, JSON.stringify(b));
  assert.equal(b["#mFull"].y, b["#earned"].y);   // both columns start at the top
  assert.equal(b["#settingsBox"].x, b["#earned"].x);
  assert.ok(b["#settingsBox"].w >= b["#earned"].w * 2, JSON.stringify(b));
  assert.ok(b["#settingsBox"].w <= 1120);
  const colEnds = () => p.page.evaluate(() => [...document.querySelectorAll(".col")].map((c) => Math.round(c.lastElementChild.getBoundingClientRect().bottom)));
  let ends = await colEnds();
  assert.equal(ends[0], ends[1], "both columns end level: " + ends);
  await p.page.evaluate(() => { document.getElementById("yearBox").open = true; });   // the right column grows: the left still ends level with it
  ends = await colEnds();
  assert.equal(ends[0], ends[1], "both columns end level with 今年戰績 open: " + ends);
  await p.page.evaluate(() => { document.getElementById("yearBox").open = false; });
  assert.equal(await p.page.evaluate(() => getComputedStyle(document.body).fontSize), "15px");
  await p.page.setViewportSize({ width: 1920, height: 1080 });
  b = await boxes();
  assert.equal(await p.page.evaluate(() => getComputedStyle(document.body).fontSize), "16px");   // a size larger on a wide screen
  assert.ok(b["#settingsBox"].w > 1120 && b["#settingsBox"].w <= 1200, JSON.stringify(b));
  ends = await colEnds();
  assert.equal(ends[0], ends[1], "both columns end level at 1920: " + ends);
  await p.page.setViewportSize({ width: 390, height: 844 });
  b = await boxes();
  const order = ["#earned", "#countdown", "#types", "#mFull", "#logList", "#yearBox", "#settingsBox"];
  for (const sel of order) { assert.equal(b[sel].x, b["#earned"].x, sel); assert.equal(b[sel].w, b["#earned"].w, sel); }
  assert.ok(b["#earned"].w >= 340, JSON.stringify(b));   // one column across the phone
  for (let i = 1; i < order.length; i++) assert.ok(b[order[i]].y > b[order[i - 1]].y, `${order[i]} under ${order[i - 1]}`);
  assert.equal(await p.page.evaluate(() => getComputedStyle(document.body).fontSize), "15px");   // the phone's text size is unchanged
  assert.equal(await p.page.evaluate(() => getComputedStyle(document.querySelector("#types").closest(".card")).flexGrow), "0");   // no stretched cards on a phone
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("班別's time fields are wide enough for their time at every width (a tablet too)", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  await p.page.evaluate(() => { document.querySelectorAll("details").forEach((d) => { d.open = true; }); });
  // What a time field needs: the same field, unsized (its own width fits 上午 07:30 and the clock button)
  const widths = () => p.page.evaluate(() => {
    const fields = [...document.querySelectorAll(".shift input[type=time]")];
    const probe = fields[0].cloneNode(); probe.removeAttribute("id"); probe.style.cssText = "width:auto;min-width:0;position:absolute;visibility:hidden";
    fields[0].parentNode.appendChild(probe);
    const need = probe.getBoundingClientRect().width; probe.remove();
    return { need: Math.round(need), have: Math.round(Math.min(...fields.map((e) => e.getBoundingClientRect().width))) };
  });
  for (const width of [390, 800, 1024, 1280]) {
    await p.page.setViewportSize({ width, height: 900 });
    const w = await widths();
    assert.ok(w.have >= w.need, `at ${width} px the narrowest time field is ${w.have} px, its time needs ${w.need} px`);
  }
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("the settings' 自動 hint is as readable as the labels, and ticked boxes use the page's blue", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  const got = await p.page.evaluate(() => {
    const field = document.getElementById("insLabor"), box = document.getElementById("lunchPaid");
    const bill = getComputedStyle(document.documentElement).getPropertyValue("--bill").trim();
    const probe = document.createElement("i"); probe.style.color = bill; document.body.appendChild(probe);
    const billRgb = getComputedStyle(probe).color; probe.remove();
    return { hint: getComputedStyle(field, "::placeholder").color, ground: getComputedStyle(field).backgroundColor, accent: getComputedStyle(box).accentColor, billRgb };
  });
  const lum = (rgb) => {
    const c = rgb.match(/[\d.]+/g).slice(0, 3).map((x) => +x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  assert.ok(ratio(got.hint, got.ground) >= 4.5, `自動 hint ${got.hint} on ${got.ground}: ${ratio(got.hint, got.ground).toFixed(2)}:1`);
  assert.equal(got.accent, got.billRgb);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("light theme: the cards have a soft shadow off the grey ground (none in dark); 已完成 N% has digits of one width", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  const look = () => p.page.$$eval("section.card, details.card", (els) => els.map((e) => getComputedStyle(e).boxShadow));
  await p.page.emulateMedia({ colorScheme: "light" });
  const light = await look();
  assert.ok(light.length >= 5);
  for (const s of light) assert.match(s, /rgba\(16, 32, 47, 0\.06\)/, s);
  await p.page.emulateMedia({ colorScheme: "dark" });
  for (const s of await look()) assert.equal(s, "none");
  assert.match(await p.page.textContent("#pct"), /^已完成 \d+\.\d%$/);
  assert.equal(await p.page.$eval("#pct", (e) => getComputedStyle(e).fontVariantNumeric), "tabular-nums");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("Chinese inside the number font uses a Chinese UI font before the generic monospace (細明體 on Windows)", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  const fams = await p.page.$$eval("#countdown, #mOt, #punchTime, #insLabor", (els) => els.map((e) => getComputedStyle(e).fontFamily));
  assert.equal(fams.length, 4);
  for (const f of fams) {
    const i = (name) => f.indexOf(name);
    assert.ok(i("IBM Plex Mono") >= 0 && i("IBM Plex Mono") <= 1, f);   // digits still in the number font first
    assert.ok(i("Microsoft JhengHei") > 0 && i("PingFang TC") > 0, f);
    assert.ok(f.lastIndexOf("monospace") > i("Microsoft JhengHei"), "the generic monospace comes after the Chinese fonts: " + f);
  }
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("a #shifts= link sets the shifts' names and hours, keeps their breaks, and 復原 puts them back", async () => {
  const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "Asia/Taipei" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((c) => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem("salary-meter-v1", JSON.stringify(c)); } }, cfgWith({ date: "2026-12-18" }));
  await page.clock.install({ time: at("2026-12-18T10:00:00") });
  await page.goto(base + "#shifts=" + encodeURIComponent("日班,07:30,17:00;小夜,14:30,22:00;大夜,21:00,09:00"));
  await page.clock.runFor(1000);
  const shifts = () => page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")).shifts);
  assert.deepEqual(await shifts(), [
    { name: "日班", start: "07:30", end: "17:00", bs: "12:00", be: "13:00" },
    { name: "小夜", start: "14:30", end: "22:00", bs: "12:00", be: "13:00" },
    { name: "大夜", start: "21:00", end: "09:00", bs: "00:00", be: "01:00" },
  ]);
  assert.equal(await page.inputValue("#shift1-start"), "14:30");
  assert.equal(new URL(page.url()).hash, "");                  // the link is used once
  assert.match(await page.textContent("#toast"), /班別改好了：日班 07:30–17:00、小夜 14:30–22:00、大夜 21:00–09:00/);
  await Promise.all([page.waitForEvent("load"), page.click("#toastUndo")]);
  await page.clock.runFor(1000);
  assert.equal((await shifts())[1].name, "日輪");
  assert.equal(await page.inputValue("#shift1-start"), "07:30");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a #shifts= link in the wrong shape changes nothing", async () => {
  const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "Asia/Taipei" });
  const page = await context.newPage();
  await page.addInitScript((c) => localStorage.setItem("salary-meter-v1", JSON.stringify(c)), cfgWith({ date: "2026-12-18" }));
  await page.clock.install({ time: at("2026-12-18T10:00:00") });
  await page.goto(base + "#shifts=" + encodeURIComponent("日班,7:30,17:00;多一班,08:00,17:00;再一班,08:00,17:00;第四班,08:00,17:00"));
  await page.clock.runFor(1000);
  assert.equal(await page.inputValue("#shift0-start"), "09:00");
  assert.match(await page.textContent("#toast"), /格式不對/);
  await context.close();
});

test("a settings number the page can't use goes back to the saved one when leaving the field, with a toast", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }, { payDay: 0 }), "2026-12-02T10:00:00");
  const saved = () => p.page.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")));
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; });
  await p.page.fill("#payDay", "10.5"); // a day of the month must be whole
  await p.page.focus("#salary");       // leaving the field
  assert.equal((await saved()).payDay, 0);
  assert.equal(await p.page.inputValue("#payDay"), "0");
  assert.match(await p.page.textContent("#toast"), /發薪日要填 0–28 的整數/);
  await p.page.fill("#salary", "");
  await p.page.focus("#otCut");
  assert.equal((await saved()).salary, SALARY);
  assert.equal(await p.page.inputValue("#salary"), String(SALARY));
  await p.page.fill("#otUnit", "0.01"); // would toast every 0.6 seconds of overtime
  await p.page.focus("#salary");
  assert.notEqual((await saved()).otUnit, 0.01);
  assert.equal(await p.page.inputValue("#otUnit"), "30");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("left open past midnight into a new month: 日薪 and 上次匯出備份 follow the new day", async () => {
  // November 2026 has 21 workdays (72,000 ÷ 21 = 3,429 a day), December 22 (3,273)
  const p = await open(cfgWith({ date: "2026-11-30" }), "2026-11-30T10:00:00");
  assert.equal(await p.page.textContent("#perDay"), "3,429");
  assert.match(await p.page.textContent("#bkLast"), /11 天前/);
  await p.page.clock.setSystemTime(at("2026-12-01T10:00:00"));
  await p.page.clock.runFor(1000);
  assert.equal(await p.page.textContent("#perDay"), "3,273");
  assert.match(await p.page.textContent("#bkLast"), /12 天前/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("open in two tabs: a change in one reloads the other, which then doesn't write its old copy back", async () => {
  const p = await open(cfgWith({ date: "2026-11-18" }), "2026-11-18T10:00:00");
  const other = await p.page.context().newPage();
  const otherErrors = [];
  other.on("pageerror", (e) => otherErrors.push(e.message));
  await other.goto(base);
  await p.page.clock.runFor(1000);
  assert.equal(await other.textContent("#otBase"), "300");
  const reloaded = other.waitForEvent("load");
  await p.page.evaluate(() => { document.getElementById("settingsBox").open = true; });
  await p.page.fill("#salary", "60000");
  await reloaded;
  await p.page.clock.runFor(1000);
  assert.equal(await other.textContent("#otBase"), "250");   // 60,000 ÷ 240
  await other.locator("#types button", { hasText: "休息日加班" }).click();   // a save in the other tab
  const saved = await other.evaluate(() => JSON.parse(localStorage.getItem("salary-meter-v1")));
  assert.equal(saved.salary, 60000);
  assert.equal(saved.today.type, "rest");
  assert.deepEqual(otherErrors, []);
  await p.close();
});

test("補登 for another day: the focus goes back to 補登一天, and the first record shows 該備份了 right away", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }, { lastBackup: "" }), "2026-12-02T10:00:00");
  assert.equal(await p.page.isHidden("#bkWarn"), true);   // nothing to back up yet
  await p.page.click("#logAdd");
  await p.page.fill("#lfDate", "2026-12-01");
  await p.page.fill("#lfPunch", "20:00");   // 2 hours past 18:00
  await p.page.click("#logForm button[type=submit]");
  await p.page.clock.runFor(500);
  assert.equal((await p.log())["2026-12-01"].ot, 2 * 3600e3);
  assert.equal(await p.page.isVisible("#logForm"), false);
  assert.equal(await p.page.evaluate(() => document.activeElement.id), "logAdd");
  assert.equal(await p.page.isVisible("#bkWarn"), true);
  await p.page.click("#logList button");   // 修改 → 刪除這筆: the warning goes with the last record
  await p.page.click("#lfDelete");
  await p.page.clock.runFor(500);
  assert.equal(await p.page.evaluate(() => document.activeElement.id), "logAdd");
  assert.equal(await p.page.isHidden("#bkWarn"), true);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("補登一天's ＋ is a drawn line icon, not the font's character, and the button stays 44 px tall", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  const b = await p.page.$eval("#logAdd", (e) => ({ text: e.textContent, svg: !!e.querySelector("svg[aria-hidden='true'] path"), w: e.querySelector("svg").getBoundingClientRect().width, h: e.getBoundingClientRect().height }));
  assert.equal(b.text, "補登一天");
  assert.equal(b.svg, true);
  assert.equal(b.w, 16);
  assert.ok(b.h >= 44, "補登一天 " + b.h + " px");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("the cards' fold marks are drawn ＋ / － line icons, and the month's bars grow from 0 (not with reduced motion)", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00");
  const mark = (sel) => p.page.$eval(sel, (e) => { const s = getComputedStyle(e, "::after"); return { content: s.content, mask: s.maskImage || s.webkitMaskImage, w: s.width }; });
  const closed = await mark("#yearBox > summary");
  assert.equal(closed.content, '""');   // no ＋ character from the font
  assert.match(closed.mask, /M12 5v14M5 12h14/);
  assert.equal(closed.w, "18px");
  await p.page.click("#yearBox > summary");
  assert.match((await mark("#yearBox > summary")).mask, /M5 12h14/);
  assert.doesNotMatch((await mark("#yearBox > summary")).mask, /M12 5v14/);
  assert.match((await mark(".grp > summary")).mask, /svg/);
  assert.equal(await p.page.$eval("#mOtBar", (e) => getComputedStyle(e).animationName), "bar-fill");
  await p.page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await p.page.$eval("#mOtBar", (e) => getComputedStyle(e).animationName), "none");
  assert.deepEqual(p.errors, []);
  await p.close();
});

test("buttons, fold lines, tick boxes and the big number aren't selected by a long press; amounts and records still are", async () => {
  const p = await open(cfgWith({ date: "2026-12-02" }), "2026-12-02T10:00:00", { "2026-12-01": { type: "normal", shift: 0, punch: 0, ot: 2, extra: 600 } });
  const sel = (q) => p.page.$eval(q, (e) => getComputedStyle(e).userSelect);
  for (const q of ["#earned", "#types button", "#logAdd", "#yearBox > summary", ".grp > summary", "label.check"]) assert.equal(await sel(q), "none", q);
  for (const q of ["#split", "#mFull", "#mExtra", ".log .d", ".log .amt", "#pdDate"]) assert.notEqual(await sel(q), "none", q);
  assert.deepEqual(p.errors, []);
  await p.close();
});

// What runs past its card or off the page, or is squeezed to a sliver (under a character wide): read in the page, for the zoom test below.
// A phone zoomed to 150 % / 200 % is the same page at 2/3 / 1/2 the width in CSS px (390 -> 260 / 195).
const OVERFLOW = () => {
  const out = [], vw = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > vw + 1) out.push(`page ${document.documentElement.scrollWidth} px wide in ${vw}`);
  const name = (e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\s+/).join(".") : "") + ` "${e.textContent.trim().slice(0, 12)}"`;
  for (const e of document.querySelectorAll(".wrap *")) {
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height || e.parentElement.closest(".odo") || e.closest(".sr-only, .g-s, [hidden]")) continue;   // the big number is checked whole
    const box = e.parentElement.closest(".card, .meter, .a2hs");
    if (box) {
      const b = box.getBoundingClientRect();
      if (r.right > b.right + 1 || r.left < b.left - 1) out.push(`${name(e)} ${Math.round(r.left)}–${Math.round(r.right)} outside ${Math.round(b.left)}–${Math.round(b.right)}`);
    }
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length >= 2);
    if (own && r.width < parseFloat(getComputedStyle(e).fontSize) * 1.2) out.push(`${name(e)} squeezed to ${Math.round(r.width)} px`);   // under a character wide: a word a character to a line
  }
  return out;
};

test("zoomed to 150 % and 200 % on a phone, nothing runs past its card or off the page, in every number style", async () => {
  const rec = { type: "normal", shift: 0, punch: 0, leave: { kind: "personal", from: "09:00", to: "12:00" }, ot: 2, extra: 600, deduct: 900 };
  const bad = [];
  for (const numStyle of ["odo", "led", "flap", "plain"]) {
    const p = await open(cfgWith({ date: "2026-12-02" }, { numStyle }), "2026-12-02T17:59:00", { "2026-12-01": rec });
    await p.page.evaluate(() => { document.querySelectorAll("details").forEach((d) => { d.open = true; }); });
    await p.page.click("#logAdd");
    for (const width of [260, 195]) {
      await p.page.setViewportSize({ width, height: Math.round(width * 844 / 390) });
      await p.page.clock.runFor(1500);
      for (const b of await p.page.evaluate(OVERFLOW)) bad.push(`${numStyle} at ${width} px: ${b}`);
    }
    assert.deepEqual(p.errors, []);
    await p.close();
  }
  assert.deepEqual(bad, [], bad.join("\n"));
});
