import { config } from "../config.ts";
import { clock, day, pct, range } from "../format.ts";
import { HOUR, kyivDate, kyivHour, kyivTime, kyivToEpoch } from "../time.ts";
import { formatTable } from "../tou.ts";
import type { DashboardData } from "./data.ts";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const kwh = (n: number) => `${n.toFixed(1).replace(".", ",")} кВт·год`;
const kw = (n: number | null) => (n == null ? "—" : `${n.toFixed(2).replace(".", ",")} кВт`);
const uah = (n: number) => `${Math.round(n)} грн`;

/* ---------- Графік заряду: факт за добу + план, поверх відключень ---------- */

const W = 420;
const H = 210;
const M = { top: 12, right: 10, bottom: 26, left: 30 };

function socChart(d: DashboardData): string {
  const { snap, look, plan } = d;
  const actual = d.history.filter((s) => s.soc != null).map((s) => ({ ts: s.ts, soc: s.soc! }));
  const forecast = plan?.trajectory ?? [];
  const t0 = Math.min(snap.now - 24 * HOUR, actual[0]?.ts ?? snap.now);
  const t1 = Math.max(snap.now + 12 * HOUR, forecast.at(-1)?.ts ?? snap.now);
  const x = (ts: number) => M.left + ((ts - t0) / (t1 - t0)) * (W - M.left - M.right);
  const y = (soc: number) => M.top + (1 - soc / 100) * (H - M.top - M.bottom);
  const path = (pts: { ts: number; soc: number }[]) =>
    pts.map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(1)},${y(p.soc).toFixed(1)}`).join("");

  const known = snap.schedule.outages;
  const bands = look.outages
    .filter((o) => o.end > t0 && o.start < t1)
    .map((o) => {
      const possible = !known.some((k) => k.start <= o.start && k.end >= o.end) && look.forecastFrom !== null && o.end > look.forecastFrom;
      const a = x(Math.max(o.start, t0));
      const b = x(Math.min(o.end, t1));
      return `<rect class="${possible ? "band possible" : "band"}" x="${a.toFixed(1)}" y="${M.top}" width="${(b - a).toFixed(1)}" height="${H - M.top - M.bottom}"><title>${possible ? "Можливе відключення" : "Відключення за графіком"} ${esc(range(o.start, o.end))}</title></rect>`;
    })
    .join("");
  // Минулі відключення беремо з графіка на сьогодні.
  const pastBands = known
    .filter((o) => o.end <= snap.now && o.end > t0 && !look.outages.includes(o))
    .map((o) => {
      const a = x(Math.max(o.start, t0));
      return `<rect class="band" x="${a.toFixed(1)}" y="${M.top}" width="${(x(o.end) - a).toFixed(1)}" height="${H - M.top - M.bottom}"/>`;
    })
    .join("");

  const ticks: string[] = [];
  // Позначки о 00, 06, 12, 18 за київським часом.
  for (let ts = kyivToEpoch(kyivDate(t0)); ts <= t1; ts += 6 * HOUR) {
    if (ts < t0) continue;
    const midnight = kyivHour(ts) === 0;
    const label = midnight ? day(ts) : kyivTime(ts);
    // На вузьких екранах лишаємо підписи лише кожні 12 год.
    const minor = kyivHour(ts) % 12 !== 0 ? " minor" : "";
    ticks.push(`<line class="grid" x1="${x(ts)}" x2="${x(ts)}" y1="${M.top}" y2="${H - M.bottom}"/><text class="tick${minor}" x="${x(ts)}" y="${H - 8}" text-anchor="middle">${label}</text>`);
  }
  const yTicks = [0, 25, 50, 75, 100]
    .map((v) => `<line class="grid" x1="${M.left}" x2="${W - M.right}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${M.left - 5}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`)
    .join("");
  const minSoc = snap.settings?.minSoc ?? config.battery.minSoc;
  const last = actual.at(-1);
  const end = forecast.at(-1);

  const points = [
    ...actual.map((p) => ({ t: p.ts, v: p.soc, k: "факт" })),
    ...forecast.filter((p) => p.ts > (last?.ts ?? 0)).map((p) => ({ t: p.ts, v: p.soc, k: "план" })),
  ].map((p) => ({ ...p, x: Number(x(p.t).toFixed(1)), y: Number(y(p.v).toFixed(1)), l: `${day(p.t)} ${kyivTime(p.t)} · ${Math.round(p.v)}% (${p.k})` }));

  return `
<figure class="chart">
  <figcaption>Заряд батареї: за добу і план наперед</figcaption>
  <div class="legend"><span><i class="swatch solid"></i>факт</span><span><i class="swatch dashed"></i>план</span><span><i class="swatch band-sw"></i>відключення</span><span><i class="swatch band-sw possible"></i>можливе</span></div>
  <div class="plot">
  <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Графік заряду батареї" data-points='${esc(JSON.stringify(points))}'>
    <defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="hatch"/></pattern></defs>
    ${yTicks}${ticks.join("")}${pastBands}${bands}
    <line class="min" x1="${M.left}" x2="${W - M.right}" y1="${y(minSoc)}" y2="${y(minSoc)}"/>
    <text class="tick" x="${M.left + 3}" y="${y(minSoc) + 11}">мінімум ${minSoc}%</text>
    <line class="now" x1="${x(snap.now)}" x2="${x(snap.now)}" y1="${M.top}" y2="${H - M.bottom}"/>
    <text class="tick" x="${x(snap.now) + 3}" y="${M.top + 9}">зараз</text>
    <path class="line actual" d="${path(actual)}"/>
    <path class="line planned" d="${path(forecast)}"/>
    ${last ? `<circle class="dot" cx="${x(last.ts)}" cy="${y(last.soc)}" r="4"/>` : ""}
    ${end ? `<text class="label" x="${x(end.ts) - 2}" y="${y(end.soc) - 7}" text-anchor="end">${pct(end.soc)}</text>` : ""}
    <line class="cross" x1="0" x2="0" y1="${M.top}" y2="${H - M.bottom}" visibility="hidden"/>
    <rect class="hit" x="${M.left}" y="${M.top}" width="${W - M.left - M.right}" height="${H - M.top - M.bottom}"/>
  </svg>
  <div class="tip" hidden></div>
  </div>
  <details><summary>Таблиця</summary>${socTable(d)}</details>
</figure>`;
}

function socTable(d: DashboardData): string {
  const rows: string[] = [];
  const hourly = <T extends { ts: number }>(list: T[]) =>
    list.filter((p, i) => i === 0 || Math.floor(p.ts / HOUR) !== Math.floor(list[i - 1]!.ts / HOUR));
  for (const p of hourly(d.history.filter((s) => s.soc != null))) rows.push(`<tr><td>${day(p.ts)} ${kyivTime(p.ts)}</td><td>${p.soc}%</td><td>факт</td></tr>`);
  for (const p of hourly(d.plan?.trajectory ?? []).filter((p) => p.ts > d.snap.now)) rows.push(`<tr><td>${day(p.ts)} ${kyivTime(p.ts)}</td><td>${Math.round(p.soc)}%</td><td>план</td></tr>`);
  return `<table><thead><tr><th>Час</th><th>Заряд</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

/* ---------- Енергія по днях: з мережі + сонце (стос), гривні в підказці ---------- */

function energyChart(d: DashboardData): string {
  const days = d.days.filter((x) => x.date <= kyivDate(d.snap.now));
  if (!days.length) return "";
  const BW = 420;
  const BH = 190;
  const m = { top: 10, right: 6, bottom: 24, left: 30 };
  const max = Math.max(1, ...days.map((x) => x.purchaseKwh + x.generationKwh));
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const slot = (BW - m.left - m.right) / days.length;
  const bw = Math.max(2, slot - 2); // 2px проміжок між стовпчиками
  const y = (v: number) => m.top + (1 - v / top) * (BH - m.top - m.bottom);
  const bars = days
    .map((x, i) => {
      const bx = m.left + i * slot + 1;
      const g = y(x.purchaseKwh);
      const s = y(x.purchaseKwh + x.generationKwh);
      const base = y(0);
      const tip = `${x.date.slice(5).split("-").reverse().join(".")} · спожито ${kwh(x.consumptionKwh)} · з мережі ${kwh(x.purchaseKwh)} · сонце ${kwh(x.generationKwh)} · ${uah(x.purchaseKwh * config.tariffUah)}`;
      // Сегмент мережі внизу, сонце зверху; між ними 2px поверхні.
      const solarH = Math.max(0, g - s - 2);
      return `<g class="bar" data-tip="${esc(tip)}">
        <rect class="grid-fill" x="${bx}" y="${g}" width="${bw}" height="${Math.max(0, base - g)}" rx="1"/>
        ${x.generationKwh > 0.05 ? `<rect class="solar-fill" x="${bx}" y="${s}" width="${bw}" height="${solarH}" rx="1"/>` : ""}
        <rect class="hit" x="${m.left + i * slot}" y="${m.top}" width="${slot}" height="${BH - m.top - m.bottom}"/>
      </g>`;
    })
    .join("");
  const yTicks: string[] = [];
  for (let v = 0; v <= top; v += step) {
    yTicks.push(`<line class="grid" x1="${m.left}" x2="${BW - m.right}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${m.left - 5}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`);
  }
  // Підписи щотижня й останній день, якщо він не налазить на попередній.
  const labelled = (i: number) => i % 7 === 0 || (i === days.length - 1 && i % 7 >= 3);
  const xTicks = days
    .map((x, i) => (labelled(i) ? `<text class="tick" x="${m.left + i * slot + slot / 2}" y="${BH - 8}" text-anchor="middle">${x.date.slice(5).split("-").reverse().join(".")}</text>` : ""))
    .join("");

  const total = (k: "consumptionKwh" | "purchaseKwh" | "generationKwh") => days.reduce((s, x) => s + x[k], 0);
  const rows = days
    .toReversed()
    .map((x) => `<tr><td>${x.date.slice(5).split("-").reverse().join(".")}</td><td>${x.consumptionKwh.toFixed(1)}</td><td>${x.purchaseKwh.toFixed(1)}</td><td>${x.generationKwh.toFixed(1)}</td><td>${Math.round(x.purchaseKwh * config.tariffUah)}</td></tr>`)
    .join("");

  return `
<figure class="chart">
  <figcaption>Енергія по днях, кВт·год</figcaption>
  <div class="legend"><span><i class="swatch grid-sw"></i>з мережі</span><span><i class="swatch solar-sw"></i>сонце</span></div>
  <div class="plot">
  <svg viewBox="0 0 ${BW} ${BH}" role="img" aria-label="Енергія по днях">${yTicks.join("")}${bars}${xTicks}</svg>
  <div class="tip" hidden></div>
  </div>
  <div class="totals">
    <div><b>${kwh(total("consumptionKwh"))}</b><span>спожито за ${days.length} дн.</span></div>
    <div><b>${kwh(total("purchaseKwh"))}</b><span>з мережі</span></div>
    <div><b>${kwh(total("generationKwh"))}</b><span>від сонця</span></div>
    <div><b>${uah(total("purchaseKwh") * config.tariffUah)}</b><span>за тарифом ${String(config.tariffUah).replace(".", ",")} грн</span></div>
  </div>
  <details><summary>Таблиця</summary><table><thead><tr><th>День</th><th>Спожито</th><th>З мережі</th><th>Сонце</th><th>грн</th></tr></thead><tbody>${rows}</tbody></table></details>
</figure>`;
}

function niceStep(max: number): number {
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((k) => k * pow).find((s) => s >= raw)!;
}

/* ---------- Сторінка ---------- */

export function renderDashboard(d: DashboardData): string {
  const { snap, look, plan, state } = d;
  const grid = snap.gridOn === null ? "невідомо" : snap.gridOn ? "є" : "немає";
  const next = plan?.planned[0];
  const isPossible = (start: number) => look.forecastFrom !== null && start >= look.forecastFrom;
  const nextText = next
    ? `${next.start <= snap.now ? "Зараз відключення" : "Наступне відключення"} ${range(next.start, next.end)}${isPossible(next.start) ? " (можливе)" : ""}: ${pct(next.socStart)} → ${pct(next.socEnd)}`
    : "Відключень попереду не видно";
  const status = next?.emptyAt
    ? `<span class="status critical">✗ вистачить лише до ${clock(next.emptyAt)}</span>`
    : next
      ? `<span class="status good">✓ вистачить</span>`
      : "";
  const charge = plan?.windows.find((w) => w.chargeStart !== null);
  const mode = d.paused ? "на паузі" : d.live ? "керує інвертором" : "пробний режим";
  const writesDay = state.writes.filter((ts) => snap.now - ts < 24 * HOUR).length;
  const log = state.log
    .toReversed()
    .map((e) => `<li><time>${day(e.at)} ${kyivTime(e.at)}</time> ${e.kind === "write" ? "✍️" : e.kind === "fail" ? "⚠️" : "📡"} ${esc(e.text)}</li>`)
    .join("");
  const cal = snap.calibration;

  return `<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Батарея ${pct(snap.soc)} · Deye Twilight</title>
<style>${CSS}</style>
</head>
<body>
<main class="viz-root">
  <header>
    <div class="hero"><b>${pct(snap.soc)}</b><span>батарея</span></div>
    <div class="tile"><b>${grid}</b><span>світло</span></div>
    <div class="tile"><b>${kw(snap.loadKwNow)}</b><span>споживання</span></div>
    <div class="tile"><b>${kw(snap.solarKwNow)}</b><span>сонце</span></div>
  </header>
  ${snap.stale ? `<p class="status serious">📡 Дані інвертора застарілі</p>` : ""}
  ${look.notes.map((n) => `<p class="status serious">⚠️ ${esc(n)}</p>`).join("")}
  <section class="card">
    <p>${esc(nextText)} ${status}</p>
    ${charge ? `<p class="muted">Заряд від мережі ${esc(range(charge.chargeStart!, charge.chargeEnd!))} до ${pct(charge.targetSoc)}</p>` : ""}
    ${look.forecastFrom !== null ? `<p class="muted">Далі графіка немає — готуюся до відключень: ${esc(look.assumedLabel)}</p>` : ""}
  </section>
  ${socChart(d)}
  ${energyChart(d)}
  <section class="card">
    <h2>Автоматика: ${mode}</h2>
    <p class="muted">Записів в інвертор: ${writesDay} за добу, ${state.writes.length} за 31 день</p>
    ${snap.settings ? `<h3>В інверторі зараз</h3><pre>${esc(formatTable(snap.settings.slots))}</pre>` : ""}
    ${cal ? `<p class="muted">Споживання — за годинами, як у 9 днів з 10. Сонце — ${Math.round(snap.solarFactorToday * 100)}% прогнозу сьогодні, ${Math.round(cal.solarLow * 100)}% надалі (зазвичай ${Math.round(cal.solarTypical * 100)}%, за ${cal.solarDays} дн.).</p>` : ""}
    ${log ? `<h3>Журнал</h3><ul class="log">${log}</ul>` : ""}
  </section>
  <footer class="muted">Оновлено ${day(snap.now)} ${kyivTime(snap.now)} · оновіть сторінку, щоб побачити свіжі дані</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
}

export function renderDenied(): string {
  return `<!DOCTYPE html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Немає доступу</title><style>${CSS}</style></head><body><main class="viz-root"><section class="card"><h2>Посилання недійсне або застаріло</h2><p>Надішли боту <b>/dashboard</b>, щоб отримати нове.</p></section></main></body></html>`;
}

/* Палітра: reference instance зі скілу dataviz (слоти 1–2, статус, поверхні), світла й темна. */
const CSS = `
.viz-root{color-scheme:light;--page:#f9f9f9;--surface:#ffffff;--ink:#191919;--ink2:#666666;--gridline:#e7e7e7;
--s1:#257de0;--s2:#f47230;--band:#efefef;--good:#0aac23;--good-text:#006c10;--serious:#f18a59;--critical:#dc3c3d}
@media (prefers-color-scheme:dark){.viz-root{color-scheme:dark;--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--gridline:#303030;
--s1:#338ced;--s2:#e76624;--band:#2a2a2a;--good-text:#0aac23}}
*{box-sizing:border-box}
body{margin:0;background:#f9f9f9;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){body{background:#0b0b0b}}
main{max-width:640px;margin:0 auto;padding:16px 12px 32px;color:var(--ink);background:var(--page)}
header{display:grid;grid-template-columns:1.3fr 1fr 1fr 1fr;gap:8px;margin-bottom:12px}
.hero,.tile{background:var(--surface);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column}
.hero b{font-size:34px;line-height:1.1}.tile b{font-size:17px;line-height:1.6}
.hero span,.tile span,.totals span{color:var(--ink2);font-size:12px}
.card,.chart{background:var(--surface);border-radius:12px;padding:12px 14px;margin:0 0 12px}
.card p{margin:4px 0}h2{font-size:16px;margin:2px 0 6px}h3{font-size:13px;color:var(--ink2);margin:12px 0 4px;font-weight:600}
.muted{color:var(--ink2);font-size:13px}
.status{font-size:13px;font-weight:600;white-space:nowrap}.status.good{color:var(--good-text)}.status.critical{color:var(--critical)}
p.status.serious{background:var(--surface);border-left:3px solid var(--serious);padding:8px 10px;border-radius:8px;white-space:normal;font-weight:500}
figcaption{font-weight:600;margin-bottom:6px}
.legend{display:flex;flex-wrap:wrap;gap:12px;color:var(--ink2);font-size:12px;margin-bottom:4px}
.swatch{display:inline-block;width:14px;height:10px;margin-right:5px;vertical-align:-1px;border-radius:2px}
.swatch.solid{height:2px;background:var(--s1);vertical-align:3px}.swatch.dashed{height:0;border-top:2px dashed var(--s1);vertical-align:3px}
.swatch.band-sw{background:var(--band)}.swatch.band-sw.possible{background:repeating-linear-gradient(45deg,var(--band) 0 3px,transparent 3px 6px);outline:1px solid var(--band)}
.swatch.grid-sw{background:var(--s1)}.swatch.solar-sw{background:var(--s2)}
.plot{position:relative}svg{width:100%;height:auto;display:block;overflow:visible}
.grid{stroke:var(--gridline);stroke-width:1}.tick{fill:var(--ink2);font-size:10px}.label{fill:var(--ink);font-size:11px;font-weight:600}
.band{fill:var(--band)}.band.possible{fill:url(#hatch)}.hatch{stroke:var(--band);stroke-width:3}
.min{stroke:var(--ink2);stroke-width:1;stroke-dasharray:3 3}.now{stroke:var(--ink2);stroke-width:1}
.line{fill:none;stroke:var(--s1);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.planned{stroke-dasharray:5 4}
.dot{fill:var(--s1);stroke:var(--surface);stroke-width:2}.cross{stroke:var(--ink2);stroke-width:1}
.grid-fill{fill:var(--s1)}.solar-fill{fill:var(--s2)}.hit{fill:transparent;cursor:crosshair}
.bar:hover .grid-fill,.bar:hover .solar-fill{opacity:.8}
.tip{position:absolute;top:0;left:0;transform:translate(-50%,-110%);background:var(--ink);color:var(--surface);font-size:12px;padding:5px 8px;border-radius:6px;white-space:nowrap;pointer-events:none;max-width:90vw;overflow:hidden;text-overflow:ellipsis}
.totals{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}.totals div{display:flex;flex-direction:column}.totals b{font-size:14px}
details{margin-top:8px;font-size:13px}summary{color:var(--ink2);cursor:pointer}
table{border-collapse:collapse;width:100%;margin-top:6px;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:3px 6px;border-bottom:1px solid var(--gridline)}th{color:var(--ink2);font-weight:500}
pre{font:13px/1.5 ui-monospace,Menlo,monospace;margin:0}
.log{list-style:none;padding:0;margin:0;font-size:13px}.log li{padding:4px 0;border-bottom:1px solid var(--gridline)}.log time{color:var(--ink2);margin-right:4px}
footer{text-align:center;margin-top:8px}
@media (max-width:480px){header{grid-template-columns:repeat(3,1fr)}.hero{grid-column:1/-1;flex-direction:row;align-items:baseline;gap:8px}
.totals{grid-template-columns:1fr 1fr}.tick{font-size:13px}.label{font-size:14px}.minor{display:none}}
`;

/* Підказки: перехрестя на графіку заряду, підказка над стовпчиком дня. */
const SCRIPT = `
for (const plot of document.querySelectorAll('.plot')) {
  const svg = plot.querySelector('svg'), tip = plot.querySelector('.tip');
  const show = (text, px, py) => { tip.textContent = text; tip.hidden = false;
    const r = svg.getBoundingClientRect(), k = r.width / svg.viewBox.baseVal.width;
    tip.style.left = Math.min(Math.max(px * k, 60), r.width - 60) + 'px'; tip.style.top = py * k + 'px'; };
  const hide = () => { tip.hidden = true; const c = svg.querySelector('.cross'); if (c) c.setAttribute('visibility', 'hidden'); };
  const points = svg.dataset.points ? JSON.parse(svg.dataset.points) : null;
  if (points && points.length) {
    const cross = svg.querySelector('.cross');
    svg.addEventListener('pointermove', (e) => {
      const r = svg.getBoundingClientRect(), vx = (e.clientX - r.left) / r.width * svg.viewBox.baseVal.width;
      let best = points[0]; for (const p of points) if (Math.abs(p.x - vx) < Math.abs(best.x - vx)) best = p;
      cross.setAttribute('x1', best.x); cross.setAttribute('x2', best.x); cross.setAttribute('visibility', 'visible');
      show(best.l, best.x, best.y);
    });
    svg.addEventListener('pointerleave', hide);
  }
  for (const bar of svg.querySelectorAll('.bar')) {
    bar.addEventListener('pointerenter', () => { const h = bar.querySelector('.hit'), b = bar.querySelector('.grid-fill');
      show(bar.dataset.tip, Number(h.getAttribute('x')) + Number(h.getAttribute('width')) / 2, Number(b.getAttribute('y')) - 4); });
    bar.addEventListener('pointerleave', hide);
  }
}
`;
