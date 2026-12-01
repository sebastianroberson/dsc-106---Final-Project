import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7.9.0/+esm";

/* ------------------------------------------------------------------ setup */

const METRICS = {
  POTENTIAL_AST:          { label: "Potential assists / game",            fmt: d3.format(".1f"), zero: true },
  AST:                    { label: "Assists / game",                       fmt: d3.format(".1f"), zero: true },
  PASSES_MADE:            { label: "Passes made / game",                   fmt: d3.format(".1f"), zero: true },
  AST_POINTS_CREATED:     { label: "Points created by assists / game",     fmt: d3.format(".1f"), zero: true },
  SECONDARY_AST:          { label: "Secondary (hockey) assists / game",    fmt: d3.format(".2f"), zero: true },
  POT_AST_PER_100_PASSES: { label: "Shots created per 100 passes",         fmt: d3.format(".1f"), zero: true },
  CONVERSION:             { label: "Teammate conversion (AST ÷ potential)", fmt: d3.format(".0%"), zero: false },
  AST_PCT:                { label: "Assist % (teammate FGs assisted)",     fmt: d3.format(".0%"), zero: true },
  USG_PCT:                { label: "Usage %",                              fmt: d3.format(".0%"), zero: false },
  TOV:                    { label: "Turnovers / game",                     fmt: d3.format(".1f"), zero: true },
};

const state = {
  x: "POTENTIAL_AST",
  y: "AST",
  minMpg: 20,
  selected: null,  // PLAYER_ID
  team: null,      // team abbreviation shown in the network
  linkMin: 3,
  shotReceiver: null,  // shooter index highlighted in the shot map
  weights: {},         // builder: metric key -> weight 0..3
};

const tooltip = d3.select("#tooltip");
let players = [];
let byId = new Map();
let networks = {};

async function loadJSON(url) {
  try {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function showEmpty(sel, extra = "") {
  d3.select(sel).html(`
    <div class="empty">
      <strong>Data not loaded yet.</strong> Generate it with nba_api from the repo root:<br/>
      <code>python3 -m venv .venv &amp;&amp; .venv/bin/pip install -r requirements.txt</code><br/>
      <code>.venv/bin/python scripts/fetch_data.py</code><br/>
      then commit the <code>data/</code> folder. ${extra}
    </div>`);
}

/* ---------------------------------------------------------------- tooltip */

function showTip(event, html) {
  tooltip.html(html).attr("hidden", null);
  const node = tooltip.node();
  const { innerWidth: W, innerHeight: H } = window;
  const r = node.getBoundingClientRect();
  let x = event.clientX + 14, y = event.clientY + 14;
  if (x + r.width > W - 8) x = event.clientX - r.width - 14;
  if (y + r.height > H - 8) y = event.clientY - r.height - 14;
  tooltip.style("left", `${x}px`).style("top", `${y}px`);
}
const hideTip = () => tooltip.attr("hidden", true);
const row = (k, v) => `<div class="tt-row"><span>${k}</span><span>${v}</span></div>`;

/* ------------------------------------------------------------ viz 1: scatter */

function initScatterControls() {
  const opts = Object.entries(METRICS);
  for (const [id, key] of [["#x-metric", "x"], ["#y-metric", "y"]]) {
    d3.select(id).selectAll("option").data(opts).join("option")
      .attr("value", d => d[0]).text(d => d[1].label)
      .property("selected", d => d[0] === state[key]);
    d3.select(id).on("change", function () { state[key] = this.value; drawScatter(); });
  }
  d3.select("#min-mpg").on("input", function () {
    state.minMpg = +this.value;
    d3.select("#min-mpg-out").text(this.value);
    drawScatter();
  });
  d3.select("#player-list").selectAll("option")
    .data(players.slice().sort((a, b) => d3.ascending(a.PLAYER_NAME, b.PLAYER_NAME)))
    .join("option").attr("value", d => d.PLAYER_NAME);
  d3.select("#player-search").on("change", function () {
    const p = players.find(d => d.PLAYER_NAME.toLowerCase() === this.value.trim().toLowerCase());
    if (p) {
      if (p.MIN < state.minMpg) {               // make sure the player is visible
        state.minMpg = Math.floor(p.MIN);
        d3.select("#min-mpg").property("value", state.minMpg);
        d3.select("#min-mpg-out").text(state.minMpg);
      }
      selectPlayer(p.PLAYER_ID);
    }
  });
}

function drawScatter() {
  const fig = d3.select("#scatter");
  fig.selectAll("*").remove();

  const X = state.x, Y = state.y, mx = METRICS[X], my = METRICS[Y];
  const data = players.filter(d => d.MIN >= state.minMpg && d[X] != null && d[Y] != null);

  const showGuides = X === "POTENTIAL_AST" && Y === "AST";
  const leaders = data.slice().sort((a, b) => d3.descending(a[Y], b[Y])).slice(0, 5);
  const leaderRank = new Map(leaders.map((d, i) => [d.PLAYER_ID, i + 1]));

  // Legend (HTML so it wraps on narrow screens): one entry per line type / mark type
  const sw = {
    cross:  `<svg width="26" height="10"><line x1="0" x2="26" y1="5" y2="5" class="median"/></svg>`,
    full:   `<svg width="26" height="10"><line x1="0" x2="26" y1="5" y2="5" class="guide guide-full"/></svg>`,
    guide:  `<svg width="26" height="10"><line x1="1" x2="26" y1="5" y2="5" class="guide"/></svg>`,
    leader: `<svg width="14" height="14"><circle cx="7" cy="7" r="5" class="dot leader"/></svg>`,
    dot:    `<svg width="14" height="14"><circle cx="7" cy="7" r="4" class="dot"/></svg>`,
  };
  fig.append("div").attr("class", "chart-legend").html(`
    <span>${sw.dot} Player</span>
    <span>${sw.leader} Top 5 in ${my.label.replace(" / game", "").toLowerCase()}</span>
    <span>${sw.cross} League median (crosshair)</span>
    ${showGuides ? `<span>${sw.full} 100% converted</span><span>${sw.guide} Teammate conversion rate</span>` : ""}`);

  const width = Math.max(320, fig.node().clientWidth - 16);
  const height = Math.round(Math.min(560, Math.max(360, width * 0.62)));
  const m = { top: 28, right: 28, bottom: 48, left: 56 };

  const ext = (k, meta) => {
    const [lo, hi] = d3.extent(data, d => d[k]);
    if (meta.zero) return [0, hi * 1.05];
    const pad = (hi - lo) * 0.05;
    return [lo - pad, hi + pad];
  };
  const x = d3.scaleLinear(ext(X, mx), [m.left, width - m.right]).nice();
  const y = d3.scaleLinear(ext(Y, my), [height - m.bottom, m.top]).nice();

  const svg = fig.append("svg").attr("viewBox", [0, 0, width, height]);

  // grid + axes
  svg.append("g").attr("class", "grid").attr("transform", `translate(0,${height - m.bottom})`)
    .call(d3.axisBottom(x).ticks(6).tickSize(-(height - m.top - m.bottom)).tickFormat(""));
  svg.append("g").attr("class", "grid").attr("transform", `translate(${m.left},0)`)
    .call(d3.axisLeft(y).ticks(6).tickSize(-(width - m.left - m.right)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${height - m.bottom})`)
    .call(d3.axisBottom(x).ticks(6).tickFormat(mx.fmt));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.left},0)`)
    .call(d3.axisLeft(y).ticks(6).tickFormat(my.fmt));
  svg.append("text").attr("class", "axis-label").attr("x", width - m.right).attr("y", height - 10)
    .attr("text-anchor", "end").text(`${mx.label} →`);
  svg.append("text").attr("class", "axis-label").attr("x", 12).attr("y", m.top - 12)
    .text(`↑ ${my.label}`);

  // Reference lines: teammate conversion rates (dotted; 100% ceiling dashed).
  // Drawn under the dots: they're background context, not the focus.
  if (showGuides) {
    const [x0, x1] = x.domain(), [, y1] = y.domain();
    for (const k of [1, 0.6, 0.5, 0.4]) {
      const xe = Math.min(x1, y1 / k);
      svg.append("line").attr("class", `guide${k === 1 ? " guide-full" : ""}`)
        .attr("x1", x(x0)).attr("y1", y(x0 * k)).attr("x2", x(xe)).attr("y2", y(xe * k));
      svg.append("text").attr("class", "guide-label")
        .attr("x", x(xe) - 4).attr("y", y(xe * k) - 6).attr("text-anchor", "end")
        .text(k === 1 ? "100% converted" : `${k * 100}%`);
    }
  }

  // dots: leaders above the crowd, selected player drawn last so it sits on top
  const layer = d => (d.PLAYER_ID === state.selected ? 2 : leaderRank.has(d.PLAYER_ID) ? 1 : 0);
  const sorted = data.slice().sort((a, b) => layer(a) - layer(b));
  const g = svg.append("g").selectAll("g").data(sorted, d => d.PLAYER_ID).join("g")
    .attr("transform", d => `translate(${x(d[X])},${y(d[Y])})`);
  g.append("circle")
    .attr("class", d => `dot${leaderRank.has(d.PLAYER_ID) ? " leader" : ""}${d.PLAYER_ID === state.selected ? " selected" : ""}`)
    .attr("r", d => d.PLAYER_ID === state.selected ? 7 : leaderRank.has(d.PLAYER_ID) ? 5.5 : 4);

  // League-median crosshair: solid lines drawn ABOVE the dots with a halo so the
  // cross stays readable through dense clusters. Doesn't intercept the mouse.
  const medX = d3.median(data, d => d[X]), medY = d3.median(data, d => d[Y]);
  const cross = svg.append("g").attr("class", "crosshair").attr("pointer-events", "none");
  for (const cls of ["median-halo", "median"]) {
    cross.append("line").attr("class", cls)
      .attr("x1", x(medX)).attr("x2", x(medX)).attr("y1", m.top).attr("y2", height - m.bottom);
    cross.append("line").attr("class", cls)
      .attr("x1", m.left).attr("x2", width - m.right).attr("y1", y(medY)).attr("y2", y(medY));
  }
  cross.append("circle").attr("class", "cross-center").attr("cx", x(medX)).attr("cy", y(medY)).attr("r", 5);
  cross.append("text").attr("class", "cross-label").attr("x", x(medX) + 9).attr("y", y(medY) - 8)
    .text("Median player");
  cross.append("text").attr("class", "median-label").attr("x", x(medX) + 5).attr("y", m.top + 11)
    .text(`median ${mx.fmt(medX)}`);
  cross.append("text").attr("class", "median-label").attr("x", width - m.right - 4).attr("y", y(medY) + 15)
    .attr("text-anchor", "end").text(`median ${my.fmt(medY)}`);

  g.append("circle").attr("class", "dot-hit").attr("r", 10)
    .on("mouseenter", function (event, d) {
      d3.select(this.parentNode).select(".dot").classed("hot", true);
      const lr = leaderRank.get(d.PLAYER_ID);
      showTip(event, `
        <div class="tt-title">${d.PLAYER_NAME}</div>
        <div class="tt-sub">${d.TEAM_ABBREVIATION} · ${d.GP} games · ${d3.format(".1f")(d.MIN)} min</div>
        ${lr ? `<div class="tt-badge">#${lr} in ${my.label.toLowerCase()}</div>` : ""}
        ${row(mx.label, mx.fmt(d[X]))}
        ${row(my.label, my.fmt(d[Y]))}
        ${X !== "POTENTIAL_AST" && Y !== "POTENTIAL_AST" ? row("Potential assists / game", d3.format(".1f")(d.POTENTIAL_AST)) : ""}
        ${row("Teammate conversion", d.CONVERSION != null ? d3.format(".0%")(d.CONVERSION) : "–")}`);
    })
    .on("mousemove", (event, d) => showTip(event, tooltip.html()))
    .on("mouseleave", function () {
      d3.select(this.parentNode).select(".dot").classed("hot", false);
      hideTip();
    })
    .on("click", (event, d) => selectPlayer(d.PLAYER_ID));

  // Annotation: label the top 5 on the y metric (numbered by rank), plus the selected player
  const labelled = new Set(leaderRank.keys());
  if (state.selected && data.some(d => d.PLAYER_ID === state.selected)) labelled.add(state.selected);
  const labels = data.filter(d => labelled.has(d.PLAYER_ID)).map(d => {
    const px = x(d[X]), right = px > width - 150;
    const r = leaderRank.get(d.PLAYER_ID);
    return { d, px, right, x: px + (right ? -10 : 10), y: y(d[Y]) + 4, dotY: y(d[Y]),
             text: `${r ? `${r}. ` : ""}${lastName(d.PLAYER_NAME)}` };
  });
  nudgeLabels(labels);
  const lab = svg.append("g").attr("pointer-events", "none");
  lab.selectAll("line").data(labels.filter(l => Math.abs(l.y - 4 - l.dotY) > 6)).join("line")
    .attr("class", "label-leader")
    .attr("x1", l => l.px).attr("y1", l => l.dotY)
    .attr("x2", l => l.x + (l.right ? 2 : -2)).attr("y2", l => l.y - 4);
  lab.selectAll("text").data(labels).join("text")
    .attr("class", l => `dot-label${l.d.PLAYER_ID === state.selected ? " selected" : ""}`)
    .attr("x", l => l.x).attr("y", l => l.y)
    .attr("text-anchor", l => (l.right ? "end" : "start"))
    .text(l => l.text);

  drawLeaders(data, leaders, medX);
}

// Push apart labels on the same side that would overlap vertically.
function nudgeLabels(labels, gap = 14) {
  for (let iter = 0; iter < 30; iter++) {
    let moved = false;
    labels.sort((a, b) => a.y - b.y);
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        const a = labels[i], b = labels[j];
        if (a.right !== b.right || Math.abs(a.x - b.x) > 110) continue;
        const overlap = gap - (b.y - a.y);
        if (overlap > 0) { a.y -= overlap / 2; b.y += overlap / 2; moved = true; }
      }
    }
    if (!moved) break;
  }
}

// "Why these five?" panel: explains the labeled players in plain language.
function drawLeaders(data, leaders, medX) {
  const box = d3.select("#leaders");
  if (!leaders.length) { box.html(""); return; }
  const X = state.x, Y = state.y, mx = METRICS[X], my = METRICS[Y];
  const rankIn = (k, p) => data.filter(d => d[k] != null && d[k] > p[k]).length + 1;
  const pct = d3.format(".0%");
  const isDefault = X === "POTENTIAL_AST" && Y === "AST";
  const medConv = d3.median(data, d => d.CONVERSION);

  let intro = `These are the five players with the most <strong>${my.label.toLowerCase()}</strong>
    among the ${data.length} shown, so they get labeled on the chart.`;
  if (isDefault) {
    const worstX = d3.max(leaders, p => rankIn("POTENTIAL_AST", p));
    const aboveMed = leaders.filter(p => p.POTENTIAL_AST > medX).length;
    intro = `Assists are how most fans rank passers, so we labeled the league's top 5 in
      <strong>assists per game</strong>. They aren't just finishing teammates' work: all
      ${aboveMed === 5 ? "five" : aboveMed} sit far right of the median and rank in the top
      ${worstX} for potential assists, meaning they create the most shots. What separates them
      is how often teammates make those shots (the median is ${pct(medConv)}).`;
  }

  const why = p => {
    if (isDefault) {
      const c = p.CONVERSION;
      const vsMed = pct(c) === pct(medConv) ? "right at" : c > medConv ? "above" : "below";
      return `Sets up ${d3.format(".1f")(p.POTENTIAL_AST)} shots a game
        (#${rankIn("POTENTIAL_AST", p)}). Teammates make ${pct(c)} of them,
        ${vsMed} the median.`;
    }
    return `${mx.label}: ${p[X] != null ? mx.fmt(p[X]) : "–"}
      ${p[X] != null ? `(#${rankIn(X, p)})` : ""}`;
  };

  box.html(`
    <div class="leaders-head">
      <h4>Why these five are labeled</h4>
      <p>${intro}</p>
    </div>
    <ol class="leaders-list"></ol>`);
  const li = box.select("ol").selectAll("li").data(leaders).join("li")
    .classed("selected", p => p.PLAYER_ID === state.selected)
    .append("button").attr("type", "button")
    .on("click", (event, p) => selectPlayer(p.PLAYER_ID));
  li.html((p, i) => `
    <span class="rank">${i + 1}</span>
    <span class="who"><strong>${p.PLAYER_NAME}</strong> <small>${p.TEAM_ABBREVIATION}</small></span>
    <span class="val">${my.fmt(p[Y])} <small>${my.label.replace(/ \/ game$/, "/g")}</small></span>
    <span class="why">${why(p)}</span>`);
}

function drawPlayerCard() {
  const card = d3.select("#player-card");
  const p = byId.get(state.selected);
  if (!p) { card.html(`<p>Click a dot to see a player's passing profile.</p>`); return; }

  const pool = players.filter(d => d.MIN >= state.minMpg);
  const rank = k => {
    if (p[k] == null) return "";
    const r = pool.filter(d => d[k] != null && d[k] > p[k]).length + 1;
    return `<small>#${r}</small>`;
  };
  const stat = (label, k) =>
    `<dt>${label}</dt><dd>${p[k] != null ? METRICS[k].fmt(p[k]) : "–"}${rank(k)}</dd>`;

  card.html(`
    <h4>${p.PLAYER_NAME}</h4>
    <div class="team">${p.TEAM_ABBREVIATION} · ${p.GP} games · ${d3.format(".1f")(p.MIN)} min/game</div>
    <dl>
      ${stat("Passes made", "PASSES_MADE")}
      ${stat("Potential assists", "POTENTIAL_AST")}
      ${stat("Assists", "AST")}
      ${stat("Points created", "AST_POINTS_CREATED")}
      ${stat("Shots / 100 passes", "POT_AST_PER_100_PASSES")}
      ${stat("Teammate conversion", "CONVERSION")}
      ${stat("Turnovers", "TOV")}
    </dl>
    <p style="margin-top:12px;font-size:12px;color:var(--muted)">
      Ranks are among the ${pool.length} players shown (≥ ${state.minMpg} min/game).
    </p>`);
}

/* ------------------------------------------------------------ viz 2: network */

function initNetworkControls() {
  const teams = Object.keys(networks).sort();
  d3.select("#team-select").selectAll("option").data(teams).join("option")
    .attr("value", d => d).text(d => d);
  d3.select("#team-select").on("change", function () { state.team = this.value; drawNetwork(); });
  d3.select("#team-player").on("change", function () {
    const playerId = Number(this.value);
    if (byId.has(playerId)) selectPlayer(playerId, { keepTeam: true });
  });
  d3.select("#link-min").on("input", function () {
    state.linkMin = +this.value;
    d3.select("#link-min-out").text(d3.format(".1f")(state.linkMin));
    drawNetwork();
  });
}

function updateNetworkRoster(nodes) {
  const roster = nodes.filter(n => byId.has(n.id)).sort((a, b) => d3.ascending(a.name, b.name));
  const select = d3.select("#team-player").property("disabled", roster.length === 0);
  select.selectAll("option")
    .data([null, ...roster], n => n?.id ?? "")
    .join("option")
    .attr("value", n => n?.id ?? "")
    .property("disabled", n => n === null)
    .text(n => n?.name ?? "Choose a player");
  const selected = roster.find(n => n.id === state.selected);
  select.property("value", selected?.id ?? "");
}

function drawNetwork() {
  const fig = d3.select("#network-chart");
  fig.selectAll("*").remove();
  const net = networks[state.team];
  updateNetworkRoster(net?.nodes ?? []);
  if (!net) { fig.html(`<div class="empty">No network data for this team.</div>`); return; }
  d3.select("#team-select").property("value", state.team);

  const nodes = net.nodes.slice().sort((a, b) => d3.descending(a.passes_made, b.passes_made));
  const nodeById = new Map(nodes.map(n => [n.id, n]));
  const allLinks = net.links
    .filter(l => nodeById.has(l.source) && nodeById.has(l.target))
    .map(l => {
      const gp = nodeById.get(l.source).gp || 1;
      return { ...l, ppg: l.passes / gp, apg: (l.ast || 0) / gp };
    });
  const links = allLinks.filter(l => l.ppg >= state.linkMin);

  // Full-width canvas with nodes on a wide ellipse: uses the horizontal space and
  // spreads players further apart than a circle in a square would.
  const width = Math.max(320, fig.node().clientWidth - 16);
  const height = Math.round(Math.min(780, Math.max(440, width * 0.66)));
  const cx = width / 2, cy = height / 2;
  const padX = Math.min(140, width * 0.2), padY = 62;   // room for name labels
  const Rx = width / 2 - padX, Ry = height / 2 - padY;

  const rScale = d3.scaleSqrt([0, d3.max(nodes, n => n.passes_made) || 1], [6, 24]);
  const wScale = d3.scaleSqrt([0, d3.max(allLinks, l => l.ppg) || 1], [0.5, 9]);

  nodes.forEach((n, i) => {
    n.angle = (i / nodes.length) * 2 * Math.PI - Math.PI / 2;
    n.x = cx + Rx * Math.cos(n.angle);
    n.y = cy + Ry * Math.sin(n.angle);
    n.r = rScale(n.passes_made || 0);
  });

  const svg = fig.append("svg").attr("viewBox", [0, 0, width, height]);

  // Curved directed link that stops at the edge of the target circle.
  // Curving to the same side means A→B and B→A arc apart instead of overlapping.
  const linkPath = l => {
    const s = nodeById.get(l.source), t = nodeById.get(l.target);
    const dx = t.x - s.x, dy = t.y - s.y, dist = Math.hypot(dx, dy);
    const nx = -dy / dist, ny = dx / dist;            // unit normal
    const bend = dist * 0.18;
    const mx = (s.x + t.x) / 2 + nx * bend, my = (s.y + t.y) / 2 + ny * bend;
    // pull endpoints back to circle edges along the control direction
    const back = (p, q, r) => {
      const vx = q[0] - p[0], vy = q[1] - p[1], d = Math.hypot(vx, vy);
      return [p[0] + (vx / d) * r, p[1] + (vy / d) * r];
    };
    const [sx, sy] = back([s.x, s.y], [mx, my], s.r + 2);
    const [tx, ty] = back([t.x, t.y], [mx, my], t.r + 4 + wScale(l.ppg));
    return `M${sx},${sy} Q${mx},${my} ${tx},${ty}`;
  };

  const defs = svg.append("defs");
  for (const [id, cls] of [["arrow", "var(--link)"], ["arrow-out", "var(--accent)"], ["arrow-in", "var(--in)"]]) {
    defs.append("marker").attr("id", id).attr("viewBox", "0 -5 10 10")
      .attr("refX", 2).attr("markerWidth", 2.5).attr("markerHeight", 2.5).attr("orient", "auto")
      .append("path").attr("d", "M0,-5L10,0L0,5").attr("fill", cls);
  }

  const linkSel = svg.append("g").selectAll("path")
    .data(links.sort((a, b) => a.ppg - b.ppg)).join("path")
    .attr("class", "net-link")
    .attr("d", linkPath)
    .attr("stroke-width", l => wScale(l.ppg))
    .attr("marker-end", "url(#arrow)")
    .on("mouseenter", function (event, l) {
      const s = nodeById.get(l.source), t = nodeById.get(l.target);
      d3.select(this).classed("out", true).attr("marker-end", "url(#arrow-out)");
      showTip(event, `
        <div class="tt-title">${lastName(s.name)} → ${lastName(t.name)}</div>
        ${row("Passes / game", d3.format(".1f")(l.ppg))}
        ${row("Assists / game", d3.format(".2f")(l.apg))}
        ${row("Passes that became assists", l.passes ? d3.format(".1%")((l.ast || 0) / l.passes) : "–")}
        ${row("Receiver FG% after pass", l.fga ? d3.format(".0%")(l.fgm / l.fga) : "–")}`);
    })
    .on("mousemove", event => showTip(event, tooltip.html()))
    .on("mouseleave", function () {
      d3.select(this).classed("out", false).attr("marker-end", "url(#arrow)");
      hideTip();
    });

  const nodeSel = svg.append("g").selectAll("g").data(nodes).join("g")
    .attr("class", n => `net-node${n.id === state.selected ? " selected" : ""}`)
    .attr("transform", n => `translate(${n.x},${n.y})`);
  nodeSel.append("circle").attr("r", n => n.r);
  const label = nodeSel.append("text")
    .attr("text-anchor", n => (Math.abs(Math.cos(n.angle)) < 0.2 ? "middle" : Math.cos(n.angle) > 0 ? "start" : "end"))
    .attr("x", n => Math.cos(n.angle) * (n.r + 8))
    .attr("y", n => Math.sin(n.angle) * (n.r + 10) + (Math.sin(n.angle) > 0.2 ? 8 : Math.sin(n.angle) < -0.2 ? -2 : 4));
  label.append("tspan").text(n => lastName(n.name));
  label.append("tspan").attr("class", "ppg").text(n => ` ${d3.format(".0f")(n.passes_made)} p/g`);

  nodeSel
    .on("mouseenter", (event, n) => {
      linkSel
        .classed("out", l => l.source === n.id)
        .classed("in", l => l.target === n.id)
        .classed("faded", l => l.source !== n.id && l.target !== n.id)
        .attr("marker-end", l => l.source === n.id ? "url(#arrow-out)" : l.target === n.id ? "url(#arrow-in)" : "url(#arrow)");
      const linked = new Set([n.id]);
      allLinks.forEach(l => { if (l.source === n.id) linked.add(l.target); if (l.target === n.id) linked.add(l.source); });
      nodeSel.classed("faded", d => !linked.has(d.id));
      const out = allLinks.filter(l => l.source === n.id).sort((a, b) => b.ppg - a.ppg);
      showTip(event, `
        <div class="tt-title">${n.name}</div>
        <div class="tt-sub">${d3.format(".1f")(n.min)} min · ${d3.format(".1f")(n.ast)} ast / game</div>
        ${row("Passes made / game", d3.format(".1f")(n.passes_made))}
        ${row("Potential assists / game", d3.format(".1f")(n.potential_ast))}
        ${out[0] ? row("Favorite target", `${lastName(nodeById.get(out[0].target).name)} (${d3.format(".1f")(out[0].ppg)})`) : ""}`);
    })
    .on("mousemove", event => showTip(event, tooltip.html()))
    .on("mouseleave", () => {
      linkSel.classed("out", false).classed("in", false).classed("faded", false).attr("marker-end", "url(#arrow)");
      nodeSel.classed("faded", false);
      hideTip();
    })
    .on("click", (event, n) => { if (byId.has(n.id)) selectPlayer(n.id, { keepTeam: true }); });

  // Legend: link width
  const lg = svg.append("g").attr("transform", `translate(16, ${height - 20})`);
  const ex = [2, 6, 12].filter(v => v <= (d3.max(allLinks, l => l.ppg) || 0) * 1.2);
  let lx = 0;
  lg.append("text").attr("class", "guide-label").attr("y", -14).text("Passes / game");
  ex.forEach(v => {
    lg.append("line").attr("x1", lx).attr("x2", lx + 26).attr("stroke", "var(--link)").attr("stroke-width", wScale(v));
    lg.append("text").attr("class", "guide-label").attr("x", lx + 30).attr("y", 4).text(v);
    lx += 56;
  });

  drawNetworkNotes(nodes, allLinks, nodeById);
}

function drawNetworkNotes(nodes, allLinks, nodeById) {
  const notes = d3.select("#network-notes");
  if (!allLinks.length) { notes.html("<p>No passes recorded.</p>"); return; }
  const total = d3.sum(allLinks, l => l.ppg);
  const outBy = d3.rollup(allLinks, v => d3.sum(v, l => l.ppg), l => l.source);
  const inBy = d3.rollup(allLinks, v => d3.sum(v, l => l.ppg), l => l.target);
  const hub = d3.greatest(outBy, d => d[1]);
  const sink = d3.greatest(inBy, d => d[1]);
  const top = d3.greatest(allLinks, l => l.ppg);
  const fmt = d3.format(".1f"), pct = d3.format(".0%");
  const nm = id => nodeById.get(id).name;

  const sel = nodeById.get(state.selected);
  let selLine = "";
  if (sel) {
    const o = outBy.get(sel.id) || 0;
    const fav = d3.greatest(allLinks.filter(l => l.source === sel.id), l => l.ppg);
    selLine = `<p><strong>${sel.name}</strong> makes ${pct(o / total)} of the passes between these
      rotation players${fav ? `, most often to <strong>${lastName(nm(fav.target))}</strong> (${fmt(fav.ppg)}/game)` : ""}.</p>`;
  }

  notes.html(`
    <h4>${state.team}</h4>
    <div class="team">${nodes.length} rotation players · ${fmt(total)} passes/game between them</div>
    <div class="notes-grid">
      <p><strong>Hub:</strong> ${nm(hub[0])} sends ${pct(hub[1] / total)} of the team's passes.</p>
      <p><strong>Busiest connection:</strong> ${lastName(nm(top.source))} → ${lastName(nm(top.target))},
        ${fmt(top.ppg)} passes/game.</p>
      <p><strong>Most fed:</strong> ${nm(sink[0])} receives ${pct(sink[1] / total)}.</p>
      ${selLine}
    </div>`);
}

/* ------------------------------------------------ viz 3: playmaker builder */

// Each stat becomes a percentile within the pool; the score is their weighted
// average, so it always reads 0–100. Colors follow the metric (slot m0..m5),
// never its rank, so turning a slider off doesn't repaint the others.
const BUILDER_MIN_MPG = 20;
const BUILDER_TOP = 12;
const BUILDER_METRICS = [
  { key: "POTENTIAL_AST",          group: "Volume",  label: "Shots created",       help: "Potential assists per game" },
  { key: "AST",                    group: "Volume",  label: "Assists",             help: "Made baskets off their passes" },
  { key: "SECONDARY_AST",          group: "Volume",  label: "Hockey assists",      help: "The pass before the assist" },
  { key: "POT_AST_PER_100_PASSES", group: "Quality", label: "Shots per 100 passes", help: "How often a pass leads to a shot" },
  { key: "AST_TO",                 group: "Quality", label: "Assists per turnover", help: "Creating without giving the ball away" },
  { key: "CONVERSION",             group: "Quality", label: "Teammate conversion", help: "Mostly measures the teammates' shooting" },
].map((m, i) => ({ ...m, i, fmt: METRICS[m.key]?.fmt ?? d3.format(".2f") }));
const PRESETS = [
  { name: "Box score",     w: { AST: 3 } },
  { name: "Court vision",  w: { POTENTIAL_AST: 3, POT_AST_PER_100_PASSES: 2, AST_TO: 1 } },
  { name: "Ball movement", w: { SECONDARY_AST: 3, POT_AST_PER_100_PASSES: 2, POTENTIAL_AST: 1 } },
  { name: "Even mix",      w: Object.fromEntries(BUILDER_METRICS.map(m => [m.key, 1])) },
];
const presetWeights = p => Object.fromEntries(BUILDER_METRICS.map(m => [m.key, p.w[m.key] || 0]));

let builder = null;   // { pool, pct: Map(id -> {key: percentile}), astRank: Map(id -> rank) }

const ordinal = n => {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

function initBuilder() {
  const pool = players.filter(d => d.MIN >= BUILDER_MIN_MPG);
  const pct = new Map(pool.map(d => [d.PLAYER_ID, {}]));
  for (const m of BUILDER_METRICS) {
    const vals = pool.map(d => d[m.key]).sort(d3.ascending);
    for (const d of pool) {   // ties share the middle of their range; min → 0, max → 100
      const lo = d3.bisectLeft(vals, d[m.key]), hi = d3.bisectRight(vals, d[m.key]);
      pct.get(d.PLAYER_ID)[m.key] = ((lo + hi - 1) / 2) / (vals.length - 1) * 100;
    }
  }
  const astRank = new Map(pool.map(d => [d.PLAYER_ID, pool.filter(o => o.AST > d.AST).length + 1]));
  builder = { pool, pct, astRank };
  state.weights = presetWeights(PRESETS[1]);
  d3.selectAll("[data-builder='pool']").text(pool.length);

  const box = d3.select("#builder-weights");
  box.html(`
    <h4>Your weights</h4>
    <div class="presets" role="group" aria-label="Presets"></div>
    <div class="weight-groups"></div>
    <p class="weights-note">0 turns a stat off. The presets leave teammate conversion off,
      since it mostly reflects how well teammates shoot.</p>`);
  box.select(".presets").selectAll("button").data(PRESETS).join("button")
    .attr("type", "button").text(p => p.name)
    .on("click", (event, p) => { state.weights = presetWeights(p); syncWeights(); drawBuilder(); });
  const grp = box.select(".weight-groups").selectAll("div").data(d3.groups(BUILDER_METRICS, m => m.group))
    .join("div").attr("class", "wgroup");
  grp.append("h5").text(([g]) => g);
  const lab = grp.selectAll("label").data(([, ms]) => ms).join("label").attr("class", "weight");
  lab.append("span").attr("class", m => `swatch m${m.i}`).attr("aria-hidden", true);
  lab.append("span").attr("class", "wlabel").html(m => `${m.label}<small>${m.help}</small>`);
  lab.append("output");
  lab.append("input").attr("type", "range").attr("min", 0).attr("max", 3).attr("step", 1)
    .attr("aria-label", m => `${m.label} weight`)
    .on("input", function (event, m) { state.weights[m.key] = +this.value; syncWeights(); drawBuilder(); });
  syncWeights();
}

function syncWeights() {
  const box = d3.select("#builder-weights");
  box.selectAll("label.weight input").property("value", m => state.weights[m.key]);
  box.selectAll("label.weight output").text(m => (state.weights[m.key] ? `×${state.weights[m.key]}` : "off"));
  box.selectAll("label.weight").classed("off", m => !state.weights[m.key]);
  box.selectAll(".presets button")
    .classed("active", p => BUILDER_METRICS.every(m => (p.w[m.key] || 0) === state.weights[m.key]))
    .attr("aria-pressed", p => BUILDER_METRICS.every(m => (p.w[m.key] || 0) === state.weights[m.key]));
}

function drawBuilder() {
  const fig = d3.select("#builder-chart");
  const summary = d3.select("#builder-summary");
  const active = BUILDER_METRICS.filter(m => state.weights[m.key] > 0);
  const W = d3.sum(active, m => state.weights[m.key]);
  if (!W) {
    fig.selectAll("*").remove();
    fig.html(`<div class="empty">Turn up at least one slider to rank the players.</div>`);
    summary.text("");
    return;
  }

  const scored = builder.pool.map(d => {
    const p = builder.pct.get(d.PLAYER_ID);
    let acc = 0;
    const segs = active.map(m => {
      const v = (state.weights[m.key] * p[m.key]) / W;
      const seg = { m, x0: acc, x1: acc + v, pct: p[m.key] };
      acc += v;
      return seg;
    });
    return { d, score: acc, segs, astRank: builder.astRank.get(d.PLAYER_ID) };
  }).sort((a, b) => b.score - a.score || d3.ascending(a.d.PLAYER_NAME, b.d.PLAYER_NAME));
  // Competition ranking (ties share a rank), the same rule as the assist ranks
  scored.forEach((s, i) => {
    s.rank = i > 0 && Math.abs(s.score - scored[i - 1].score) < 1e-9 ? scored[i - 1].rank : i + 1;
  });

  // Summary: who leads, and how much the list differs from the assist leaderboard
  const top10 = scored.slice(0, 10);
  const risers = top10.filter(s => s.astRank > 10);
  const jump = d3.greatest(risers, s => s.astRank - s.rank);
  const boxOnly = active.length === 1 && active[0].key === "AST";
  summary.html(boxOnly
    ? `This is the box-score view: the ranking simply follows assists, with <strong>${scored[0].d.PLAYER_NAME}</strong> on top.`
    : `With these weights, <strong>${scored[0].d.PLAYER_NAME}</strong> ranks first.
       ${risers.length ? `${risers.length} of the top 10 ${risers.length === 1 ? "isn't" : "aren't"} in the top 10 for assists;
       the biggest climber is <strong>${jump.d.PLAYER_NAME}</strong>, #${jump.rank} here but #${jump.astRank} in assists.`
       : "The top 10 is the same set of players as the assist leaders, in a different order."}`);

  let rows = scored.slice(0, BUILDER_TOP);
  const sel = scored.find(s => s.d.PLAYER_ID === state.selected);
  const extra = sel && sel.rank > BUILDER_TOP ? sel : null;
  if (extra) rows = [...rows, extra];

  const width = Math.max(320, fig.node().clientWidth - 16);
  const narrow = width < 520;
  const rowH = 30, top = 30, gapExtra = extra ? 24 : 0;
  const height = top + rows.length * rowH + gapExtra + 6;
  const nameW = narrow ? 150 : 214, rightW = narrow ? 64 : 92;
  // "Shai Gilgeous-Alexander" → "S. Gilgeous-Alexander" so long names clear the bars
  const shortName = n => (n.length > 18 ? `${n[0]}. ${n.split(" ").slice(1).join(" ")}` : n);
  const x = d3.scaleLinear([0, 100], [nameW, width - rightW]);
  const yOf = (s, i) => top + i * rowH + rowH / 2 + (s === extra ? gapExtra : 0);

  // Keep the svg between draws so rows animate to their new places; rebuild on resize.
  let svg = fig.select("svg");
  if (svg.empty() || +svg.attr("data-w") !== width) {
    fig.selectAll("*").remove();
    svg = fig.append("svg").attr("data-w", width);
    svg.append("g").attr("class", "b-axis");
    svg.append("g").attr("class", "b-rows");
  }
  svg.attr("viewBox", [0, 0, width, height]);
  const t = svg.transition().duration(650).ease(d3.easeCubicInOut);

  // Header and grid
  const ax = svg.select(".b-axis");
  ax.selectAll("*").remove();
  for (const v of narrow ? [0, 50, 100] : [0, 25, 50, 75, 100]) {
    ax.append("line").attr("class", "b-grid").attr("x1", x(v)).attr("x2", x(v))
      .attr("y1", top - 4).attr("y2", height - 4);
    ax.append("text").attr("class", "guide-label").attr("x", x(v)).attr("y", top - 10)
      .attr("text-anchor", v === 0 ? "start" : v === 100 && narrow ? "end" : "middle")
      .text(v === 0 && !narrow ? "Score 0" : v);
  }
  ax.append("text").attr("class", "guide-label").attr("x", width - 4).attr("y", top - 10)
    .attr("text-anchor", "end").text(narrow ? "vs. AST" : "vs. assists");
  if (extra) {
    const yy = top + BUILDER_TOP * rowH + gapExtra / 2 + 2;
    ax.append("line").attr("class", "b-gap").attr("x1", 4).attr("x2", width - 4).attr("y1", yy).attr("y2", yy);
  }

  const rowSel = svg.select(".b-rows").selectAll("g.b-row").data(rows, s => s.d.PLAYER_ID).join(
    enter => {
      const g = enter.append("g").attr("class", "b-row").attr("opacity", 0)
        .attr("transform", (s, i) => `translate(0,${yOf(s, i)})`);
      g.append("rect").attr("class", "b-hit");
      g.append("text").attr("class", "b-rank").attr("x", 4).attr("dy", "0.35em");
      g.append("text").attr("class", "b-name").attr("x", 30).attr("dy", "0.35em");
      g.append("g").attr("class", "b-segs");
      g.append("text").attr("class", "b-score").attr("dy", "0.35em");
      g.append("text").attr("class", "b-delta").attr("dy", "0.35em").attr("text-anchor", "end");
      return g;
    },
    update => update,
    exit => exit.transition(t).attr("opacity", 0).remove());

  rowSel.classed("selected", s => s.d.PLAYER_ID === state.selected)
    .on("click", (event, s) => selectPlayer(s.d.PLAYER_ID))
    .on("mouseenter mousemove", (event, s) => showTip(event, `
      <div class="tt-title">${s.d.PLAYER_NAME}</div>
      <div class="tt-sub">#${s.rank} with these weights · #${s.astRank} in assists</div>
      ${s.segs.map(g => row(`<span class="tt-swatch m${g.m.i}"></span>${g.m.label}`,
        `${g.m.fmt(s.d[g.m.key])} · ${ordinal(Math.round(g.pct))} pct · +${d3.format(".0f")(g.x1 - g.x0)}`)).join("")}
      ${row("Score", d3.format(".0f")(s.score))}`))
    .on("mouseleave", hideTip);
  rowSel.transition(t).attr("opacity", 1).attr("transform", (s, i) => `translate(0,${yOf(s, i)})`);

  rowSel.select(".b-hit").attr("x", 0).attr("y", -rowH / 2).attr("width", width).attr("height", rowH);
  rowSel.select(".b-rank").text(s => s.rank);
  rowSel.select(".b-name").text(s => (narrow ? lastName(s.d.PLAYER_NAME) : shortName(s.d.PLAYER_NAME)))
    .append("tspan").attr("class", "b-team").text(s => (narrow ? "" : ` ${s.d.TEAM_ABBREVIATION}`));
  rowSel.select(".b-name").classed("narrow", narrow);
  rowSel.select(".b-score").transition(t).attr("x", s => x(s.score) + 6).tween("text", function (s) {
    const i = d3.interpolateNumber(+this.textContent || 0, s.score);
    return u => { this.textContent = d3.format(".0f")(i(u)); };
  });
  rowSel.select(".b-delta").attr("x", width - 4)
    .attr("class", s => `b-delta ${s.astRank > s.rank ? "up" : s.astRank < s.rank ? "down" : ""}`)
    .text(s => (s.astRank === s.rank ? "=" : `${s.astRank > s.rank ? "▲" : "▼"} ${Math.abs(s.astRank - s.rank)}`));

  rowSel.select(".b-segs").selectAll("rect").data(s => s.segs, g => g.m.key).join(
    enter => enter.append("rect").attr("x", g => x(g.x0)).attr("width", 0),
    update => update,
    exit => exit.transition(t).attr("width", 0).remove())
    .attr("class", g => `b-seg m${g.m.i}`).attr("y", -8).attr("height", 16)
    .transition(t).attr("x", g => x(g.x0)).attr("width", g => Math.max(0, x(g.x1) - x(g.x0)));
}

/* ----------------------------------------------------------- viz 3: shot map */

// Court geometry in feet, origin at the center of the hoop, y toward half court.
const COURT = {
  baseline: -5.25, halfcourt: 41.75, side: 25,
  laneW: 8, ftY: 13.75, ftR: 6, raR: 4, arcR: 23.75, cornerX: 22,
};
COURT.cornerY = Math.sqrt(COURT.arcR ** 2 - COURT.cornerX ** 2);   // where the arc meets the corner lines

// Zones, closest first. Rim attempts and corner 3s are the high-value looks.
const ZONES = [
  { key: "rim",    label: "At the rim (< 5 ft)" },
  { key: "short",  label: "Short (5–14 ft)" },
  { key: "mid",    label: "Long two (14 ft+)" },
  { key: "corner", label: "Corner 3" },
  { key: "above",  label: "Above-the-break 3" },
];
function zoneOf([x, y, v]) {
  if (v === 3) return y <= COURT.cornerY ? "corner" : "above";
  const d = Math.hypot(x, y);
  return d < 5 ? "rim" : d < 14 ? "short" : "mid";
}
const zoneShare = shots => {
  const c = d3.rollup(shots, v => v.length, zoneOf);
  return new Map(ZONES.map(z => [z.key, (c.get(z.key) || 0) / (shots.length || 1)]));
};

let shotData = null;    // { meta, shooters, passers }
let leagueZones = null;

function initShotControls() {
  const opts = Object.keys(shotData.passers)
    .map(Number).filter(id => byId.has(id))
    .map(id => byId.get(id))
    .sort((a, b) => d3.ascending(a.PLAYER_NAME, b.PLAYER_NAME));
  d3.select("#shot-passer").selectAll("option").data(opts).join("option")
    .attr("value", d => d.PLAYER_ID).text(d => `${d.PLAYER_NAME} (${d.TEAM_ABBREVIATION})`);
  d3.select("#shot-passer").on("change", function () { selectPlayer(Number(this.value)); });
  leagueZones = zoneShare(Object.values(shotData.passers).flat());
}

function drawShotMap() {
  const fig = d3.select("#shot-chart");
  const notes = d3.select("#shot-notes");
  fig.selectAll("*").remove();
  const p = byId.get(state.selected);
  const shots = shotData.passers[String(state.selected)] ?? [];
  d3.select("#shot-passer").property("value", shots.length ? state.selected : "");
  if (!p || !shots.length) {
    fig.html(`<div class="empty">No assisted baskets on record for ${p ? p.PLAYER_NAME : "this player"}.</div>`);
    notes.html("<p>Pick a passer to see where their assists lead.</p>");
    return;
  }
  if (!shots.some(s => s[3] === state.shotReceiver)) state.shotReceiver = null;

  // Legend: two series (2 vs 3 points), on the page's blue/orange slots
  const sw = cls => `<svg width="12" height="12"><circle cx="6" cy="6" r="4.5" class="shot ${cls}"/></svg>`;
  fig.append("div").attr("class", "chart-legend").html(`
    <span>${sw("two")} 2-pointer</span><span>${sw("three")} 3-pointer</span>`);

  // Half court is 50 ft wide by 47 ft deep; keep it to scale.
  const width = Math.max(300, Math.min(fig.node().clientWidth - 16, 620));
  const pad = 10;
  const s = d3.scaleLinear([-COURT.side, COURT.side], [pad, width - pad]);
  const k = s(1) - s(0);                                   // px per foot
  const height = Math.round((COURT.halfcourt - COURT.baseline) * k + 2 * pad);
  const Y = y => pad + (y - COURT.baseline) * k;           // hoop at the top
  const X = x => s(x);

  const svg = fig.append("svg").attr("viewBox", [0, 0, width, height])
    .attr("class", "court-svg").style("max-width", `${width}px`);

  // Court lines
  const c = svg.append("g").attr("class", "court");
  const ring = (r, a0, a1) => d3.arc()({ innerRadius: r * k, outerRadius: r * k, startAngle: a0, endAngle: a1 });
  const three = d3.path();
  three.moveTo(X(-COURT.cornerX), Y(COURT.baseline));
  three.lineTo(X(-COURT.cornerX), Y(COURT.cornerY));
  three.arc(X(0), Y(0), COURT.arcR * k,
    Math.atan2(COURT.cornerY, -COURT.cornerX), Math.atan2(COURT.cornerY, COURT.cornerX), true);
  three.lineTo(X(COURT.cornerX), Y(COURT.baseline));
  c.append("rect").attr("x", X(-COURT.side)).attr("y", Y(COURT.baseline))
    .attr("width", 2 * COURT.side * k).attr("height", (COURT.halfcourt - COURT.baseline) * k);
  c.append("path").attr("d", three.toString());
  c.append("rect").attr("x", X(-COURT.laneW)).attr("y", Y(COURT.baseline))
    .attr("width", 2 * COURT.laneW * k).attr("height", (COURT.ftY - COURT.baseline) * k);
  c.append("path").attr("d", ring(COURT.ftR, Math.PI / 2, 1.5 * Math.PI))
    .attr("transform", `translate(${X(0)},${Y(COURT.ftY)})`);
  c.append("path").attr("d", ring(COURT.raR, Math.PI / 2, 1.5 * Math.PI))
    .attr("transform", `translate(${X(0)},${Y(0)})`);
  c.append("path").attr("d", ring(6, -Math.PI / 2, Math.PI / 2))
    .attr("transform", `translate(${X(0)},${Y(COURT.halfcourt)})`);
  c.append("line").attr("x1", X(-3)).attr("x2", X(3)).attr("y1", Y(-1.25)).attr("y2", Y(-1.25));
  c.append("circle").attr("class", "hoop").attr("cx", X(0)).attr("cy", Y(0)).attr("r", 0.75 * k);

  // Shots: the picked receiver's on top, everyone else's faded.
  // Shots past half court are clamped to the edge so heaves still show.
  const r = Math.max(2.5, Math.min(4.5, 1500 / shots.length));
  const R = state.shotReceiver;
  const ordered = shots.slice().sort((a, b) => (a[3] === R) - (b[3] === R));
  svg.append("g").selectAll("circle").data(ordered).join("circle")
    .attr("class", d => `shot ${d[2] === 3 ? "three" : "two"}${R != null && d[3] !== R ? " faded" : ""}`)
    .attr("cx", d => X(Math.max(-COURT.side, Math.min(COURT.side, d[0]))))
    .attr("cy", d => Y(Math.min(COURT.halfcourt, d[1])))
    .attr("r", r)
    .on("mouseenter", (event, d) => showTip(event, `
      <div class="tt-title">${shotData.shooters[d[3]].name}</div>
      <div class="tt-sub">${d[2]}-pointer, assisted by ${lastName(p.PLAYER_NAME)}</div>
      ${row("Distance", `${Math.round(Math.hypot(d[0], d[1]))} ft`)}
      ${row("Zone", ZONES.find(z => z.key === zoneOf(d)).label)}`))
    .on("mousemove", event => showTip(event, tooltip.html()))
    .on("mouseleave", hideTip)
    .on("click", (event, d) => { state.shotReceiver = d[3] === R ? null : d[3]; hideTip(); drawShotMap(); });

  drawShotNotes(p, shots);
}

function drawShotNotes(p, shots) {
  const notes = d3.select("#shot-notes");
  const pct = d3.format(".0%");
  const R = state.shotReceiver;
  const view = R == null ? shots : shots.filter(s => s[3] === R);
  const mine = zoneShare(view);
  const pts = d3.sum(view, s => s[2]);
  const maxShare = Math.max(...mine.values(), ...leagueZones.values());
  const receivers = d3.rollups(shots, v => v.length, s => s[3])
    .sort((a, b) => b[1] - a[1]).slice(0, 6);

  notes.html(`
    <h4>${p.PLAYER_NAME}</h4>
    <div class="team">${view.length} assisted baskets · ${pts} points${R != null ? ` to ${lastName(shotData.shooters[R].name)}` : ""}</div>
    <h5>Where the shots came from</h5>
    <div class="zone-bars"></div>
    <p class="zone-key"><span class="zone-tick" aria-hidden="true"></span> League-wide share</p>
    <h5>Favorite targets</h5>
    <ol class="receiver-list"></ol>
    ${R != null ? `<button type="button" class="link-btn" id="shot-clear">Show all teammates</button>` : ""}`);

  const bar = notes.select(".zone-bars").selectAll("div").data(ZONES).join("div").attr("class", "zone-row");
  bar.append("span").attr("class", "zone-label").text(z => z.label);
  const track = bar.append("span").attr("class", "zone-track");
  track.append("span").attr("class", "zone-fill").style("width", z => `${(mine.get(z.key) / maxShare) * 100}%`);
  track.append("span").attr("class", "zone-tick")
    .style("left", z => `${(leagueZones.get(z.key) / maxShare) * 100}%`)
    .attr("title", z => `League: ${pct(leagueZones.get(z.key))}`);
  bar.append("span").attr("class", "zone-val").text(z => pct(mine.get(z.key)));

  notes.select(".receiver-list").selectAll("li").data(receivers).join("li")
    .classed("active", ([id]) => id === R)
    .append("button").attr("type", "button")
    .on("click", (event, [id]) => { state.shotReceiver = id === R ? null : id; drawShotMap(); })
    .html(([id, n]) => `<span>${shotData.shooters[id].name}</span><span>${n}</span>`);
  notes.select("#shot-clear").on("click", () => { state.shotReceiver = null; drawShotMap(); });
}

/* ---------------------------------------------------------------- linking */

function selectPlayer(id, { keepTeam = false } = {}) {
  state.selected = id;
  const p = byId.get(id);
  if (p) d3.select("#player-search").property("value", p.PLAYER_NAME);
  if (!keepTeam && p && networks[p.TEAM_ABBREVIATION]) state.team = p.TEAM_ABBREVIATION;
  drawScatter();
  drawPlayerCard();
  if (Object.keys(networks).length) drawNetwork();
  if (builder) drawBuilder();
  if (shotData) drawShotMap();
}

const lastName = name => {
  const parts = name.split(" ");
  const suffix = /^(Jr\.?|Sr\.?|II|III|IV)$/i;
  return parts.length > 2 && suffix.test(parts.at(-1)) ? parts.at(-2) : parts.at(-1);
};

/* ------------------------------------------------------------------ primer */

// Fill the glossary's "Typical" values with medians computed from the data,
// using the same default pool as the scatter (≥ 20 min/game).
function fillPrimer() {
  const pool = players.filter(d => d.MIN >= 20);
  d3.selectAll("[data-count='players']").text(players.length);
  d3.selectAll("[data-median]").each(function () {
    const k = this.dataset.median;
    const med = d3.median(pool, d => d[k]);
    if (med == null) { d3.select(this.parentNode).remove(); return; }
    const unit = k === "MIN" ? " min" : k in METRICS && !METRICS[k].fmt(med).endsWith("%") ? " per game" : "";
    const fmt = METRICS[k]?.fmt ?? d3.format(".1f");
    this.textContent = (k === "POT_AST_PER_100_PASSES" ? fmt(med) : fmt(med) + unit);
  });
}

/* ------------------------------------------------------------------- init */

async function init() {
  const [pData, nData, sData] = await Promise.all([
    loadJSON("data/players.json"),
    loadJSON("data/networks.json"),
    loadJSON("data/shots.json"),
  ]);

  if (!pData) {
    showEmpty("#scatter");
    showEmpty("#network-chart");
    d3.select("#player-card").html("<p>Player profiles appear here once data is loaded.</p>");
    d3.select("#network-notes").html("<p>Team summaries appear here once data is loaded.</p>");
    return;
  }

  players = pData.players;
  byId = new Map(players.map(d => [d.PLAYER_ID, d]));
  networks = nData?.teams ?? {};
  const meta = pData.meta;
  d3.select("#data-meta").text(`${meta.season} ${meta.season_type}, players with ≥ ${meta.min_gp} games (fetched ${meta.fetched}).`);
  fillPrimer();

  // Default to the league leader in potential assists: the "court vision" archetype
  const leader = d3.greatest(players.filter(d => d.MIN >= state.minMpg), d => d.POTENTIAL_AST);
  state.selected = leader?.PLAYER_ID ?? null;
  state.team = leader?.TEAM_ABBREVIATION ?? Object.keys(networks)[0];

  initScatterControls();
  if (Object.keys(networks).length) {
    initNetworkControls();
  } else {
    showEmpty("#network-chart", "(networks.json is missing.)");
  }
  initBuilder();
  // The shot map is off the page for now; it draws only if its section is restored.
  if (sData && document.querySelector("#shot-chart")) {
    shotData = sData;
    initShotControls();
  }
  selectPlayer(state.selected);

  let t;
  window.addEventListener("resize", () => {
    clearTimeout(t);
    t = setTimeout(() => {
      drawScatter();
      if (Object.keys(networks).length) drawNetwork();
      if (builder) drawBuilder();
      if (shotData) drawShotMap();
    }, 150);
  });
}

init();
