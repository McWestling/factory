// Draws the figures for Factory's public page. Run `node docs/public-page/draw.ts`; it rewrites the `images/` folder beside it.
// Every figure is one SVG file that carries its own colors, dark mode and motion, so it works as a plain image.
// The `-live` strips are the same drawing with no items on it, plus what a site's belt script needs to move items along it.
import { mkdirSync, writeFileSync } from "node:fs";

const out = process.argv[2] ?? `${import.meta.dirname}/images`;
const r1 = (n: number) => +n.toFixed(1);

// Icons from Lucide (ISC licence), in step order.
const names = ["capture", "triage", "refine", "implement", "review", "closeout"];
const lucide = [
  `<path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"/><path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/>`,
  `<path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/>`,
  `<path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z"/><path d="M15 5.764v15"/><path d="M9 3.236v15"/>`,
  `<path d="m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9"/><path d="m18 15 4-4"/><path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5"/>`,
  `<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>`,
  `<path d="m16 22-1-4"/><path d="M19 14a1 1 0 0 0 1-1v-1a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v1a1 1 0 0 0 1 1"/><path d="M19 14H5l-1.973 6.767A1 1 0 0 0 4 22h16a1 1 0 0 0 .973-1.233z"/><path d="m8 22 1-4"/>`,
];
// The steps where a human is brought in to decide.
const lit = [false, true, true, false, true, false];

// Grays only, set once as custom properties, so a site can swap in its own colors (see the contract).
// Each means one thing: --tone is the machine, --work is the work passing through it, --mark is the human. --on draws on a patch of any of them.
const css = `.fd{--ink:#000;--tone:#888;--work:#ccc;--on:#000;--mark:#444;color:var(--ink)}
@media(prefers-color-scheme:dark){.fd{--ink:#fff;--tone:#999;--mark:#bbb}}
.fd text{fill:var(--ink);font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.fd text.hand{font-family:"Bradley Hand","Segoe Print","Chalkboard SE","Comic Sans MS",cursive}
.fd text.on{fill:var(--on)}
.fd .a{fill:var(--tone)}.fd .w{fill:var(--work)}.fd .i{fill:var(--ink)}.fd .m{fill:var(--mark)}
.fd .l{fill:none;stroke:var(--ink)}.fd .o{fill:none;stroke:var(--on)}
.fd .sa{fill:var(--tone);stroke:var(--tone)}.fd .sd{fill:var(--on);stroke:var(--on);opacity:.28}.fd .sm{fill:var(--mark);stroke:var(--mark)}
.fd .lamp{fill:var(--mark);animation:fd-lamp 2s steps(1,end) infinite}
@keyframes fd-lamp{0%{fill-opacity:1}50%{fill-opacity:.4}}
.fd .rays{fill:none;stroke:var(--mark);animation:fd-rays 2s steps(1,end) infinite}
@keyframes fd-rays{50%{opacity:0}}`;
// Motion for the live strips only. An item enters a gap, stops, and leaves (go), or crosses without stopping (pass).
const liveCss = `
.fd .seal{opacity:0;transition:opacity .3s}
.fd .hop{fill:transparent;stroke:none;cursor:pointer;pointer-events:all}
.fd .go,.fd .pass{opacity:0;animation:fd-go 3.4s ease-in-out 1}
.fd .pass{animation:fd-pass 1.4s ease-in-out 1}
@keyframes fd-go{0%{opacity:var(--i,1);transform:translate(var(--ax),var(--ay))}25%,75%{opacity:1;transform:none}100%{opacity:var(--o,1);transform:translate(var(--bx),var(--by))}}
@keyframes fd-pass{0%{opacity:1;transform:translate(var(--ax),var(--ay))}100%{opacity:var(--o,1);transform:translate(var(--bx),var(--by))}}
.fd .fly{animation:fd-fly .7s ease-in-out 1 backwards}
@keyframes fd-fly{0%{transform:translate(var(--fx),var(--fy))}50%{transform:translate(calc(var(--fx) / 2),calc(var(--fy) - 24px))}100%{transform:none}}
.fd .fly.sink{animation:fd-sink .5s ease-in 1 forwards}
@keyframes fd-sink{to{transform:translateY(30px);opacity:0}}`;

// The drawings paint no background. Where a mark is cut out of a patch, or a gap separates two patches, a mask lets the page show through.
const qm = "M-3.6-2.6a3.6 3.6 0 1 1 5.6 3c-1.2.8-2 1.4-2 3M0 6.4v.1"; // a question mark, centred on 0,0
const white = `<rect x="-99" y="-99" width="999" height="999" fill="#fff"/>`;
// Orca's logo is a black tile with these marks cut out of it.
const orca = "m 177.81311,248.33334 c 23.82304,-41.29793 40.54045,-66.84626 49.51207,-75.66667 6.81685,-6.70196 10.07373,-8.7374 20.07265,-12.54475 34.57822,-13.16655 61.04674,-26.78733 72.37222,-37.24295 9.62924,-8.88966 9.34286,-9.01142 -23.43671,-9.964 -35.71756,-1.03796 -43.72989,0.42119 -62.17546,11.323 -16.72118,9.88265 -34.20103,30.11225 -42.74704,49.47157 -2.57353,5.82985 -14.81294,44.3056 -27.96399,87.90747 -2.86036,9.48343 -3.02466,11.71633 -0.86213,11.71633 0.44382,0 7.29659,-11.25 15.22839,-25 z m -65.14644,-8.32267 C 120,239.3326 130.5,237.50979 136,235.95998 c 5.5,-1.5498 12.25,-3.13783 15,-3.52895 2.75,-0.39111 5,-0.95485 5,-1.25275 0,-0.29789 2.15135,-7.58487 4.78078,-16.19328 8.49209,-27.80201 12.21334,-40.41629 21.13747,-71.65166 4.81891,-16.86667 11.23502,-39.185 14.25802,-49.596301 5.12803,-17.66103 5.74763,-23.07037 2.64253,-23.07037 -1.84887,0 -4.07048,6.908293 -16.72243,52.000001 -21.78975,77.65896 -20.80806,74.74393 -26.84794,79.72251 -7.5925,6.25838 -25.03916,14.82524 -36.10856,17.73044 -17.0947,4.48656 -33.410599,3.86724 -53.116765,-2.01622 -18.569242,-5.54403 -23.142662,-5.80284 -33.639754,-1.9037 -5.875424,2.18242 -9.864152,5.04363 -16.716684,11.99127 -4.95,5.0187 -9.0000001,10.02884 -9.0000001,11.13364 0,1.75174 5.9276921,2.00299 46.3333351,1.96383 25.483334,-0.0247 52.333338,-0.59969 59.666668,-1.27777 z M 252.69513,104.63708 c 12.18267,-3.48651 15.77304,-7.895503 9.63821,-11.835773 -10.19296,-6.546726 -36.19849,-1.77301 -41.19436,7.561863 -1.2556,2.3461 -0.98698,3.2037 1.68353,5.375 2.69471,2.19098 4.59991,2.47691 12.53928,1.88189 5.14899,-0.3859 12.94899,-1.72824 17.33334,-2.98298 z";
const cuts: Record<string, string> = {
  "fd-orca": `<path transform="translate(3.500 6.600) scale(.0534) translate(-6.667 -70.667)" d="${orca}" fill="#000"/>`,
  "fd-check": `<path d="M8 13.5l3 3 5-6.5" fill="none" stroke="#000" stroke-width="2.2"/>`,
  "fd-two": `<rect x="5.5" y="9" width="17" height="13" rx="2.5" fill="#000" stroke="#000" stroke-width="2.4"/>`,
  "fd-ask": `<path d="${qm}" fill="none" stroke="#000" stroke-width="2" transform="scale(1.3)"/>`,
};
const svg = (w: number, h: number, label: string, body: string, live = "", moreCss = "") => {
  const masks = Object.entries(cuts).filter(([id]) => body.includes(`#${id})`)).map(([id, hole]) => `<mask id="${id}">${white}${hole}</mask>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" class="fd" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}" stroke-linecap="round" stroke-linejoin="round"${live && ` data-belt='${live}'`}>
<style>${css}${live && liveCss}${moreCss}</style>
${masks && `<defs>${masks}</defs>`}${body}
</svg>
`;
};
const at = (x: number, y: number, s: string) => `<g transform="translate(${r1(x)} ${r1(y)})">${s}</g>`;

// ---- The work ----
// What passes along the belt, each drawn in a 24 by 24 box. Planned work is a patch of the work color; built work is solid ink.
// A sticky note is scribbled and has a curled corner; a filed note is square, with straight lines.
const taskCard = (x: number, y: number, mask = "") =>
  `<rect class="w" x="${x}" y="${y}" width="17" height="13" rx="2.5"${mask}/><circle class="o" cx="${x + 4.6}" cy="${y + 6.5}" r="2" stroke-width="1.3"/><path class="o" d="M${x + 9} ${y + 6.5}h4.5" stroke-width="1.5"/>`;
const change = `<rect class="i" x="4" y="5" width="16" height="16" rx="3.5"`;
const G = {
  sticky: `<path class="w" d="M3 3h18v12l-6 6H3z"/><path d="M21 15h-6v6z" fill="var(--on)" opacity=".35"/><path class="o" d="M6.5 8.5c1-2 2 2 3 0s2 2 3 0 2 2 3 0 1.5 1.5 2 .5M6.5 13.5c1-2 2 2 3 0s2 2 3 0" stroke-width="1.5"/>`,
  note: `<rect class="w" x="3" y="3" width="18" height="18" rx="1.5"/><path class="o" d="M7 8h10M7 12h10M7 16h6" stroke-width="1.6"/>`,
  map: `<path class="w" d="M2 6l7-3v15l-7 3zM9 3l6 3v15l-6-3zM15 6l7-3v15l-7 3z"/><path d="M9 3l6 3v15l-6-3z" fill="var(--on)" opacity=".18"/><path class="o" d="M5 16c2.5-6 5 1.5 8-2.5s3-3 5.5-5" stroke-width="1.4" stroke-dasharray="1.8 2.4"/>`,
  task: taskCard(3.5, 6),
  tasks: `<g mask="url(#fd-two)">${taskCard(2, 2.5)}</g>${taskCard(5.5, 9)}`,
  change: `${change}/>`,
  done: `${change} mask="url(#fd-check)"/>`,
  happy: `<circle class="w" cx="12" cy="12.5" r="9"/><circle cx="8.8" cy="10.5" r="1.2" fill="var(--on)"/><circle cx="15.2" cy="10.5" r="1.2" fill="var(--on)"/><path class="o" d="M8 14.5c2 3 6 3 8 0" stroke-width="1.6"/>`,
  voice: `<rect class="w" x="1" y="7" width="22" height="10" rx="5"/><circle cx="5.8" cy="12" r="1.8" fill="var(--on)"/><path class="o" d="M10 10.5v3M12.5 9.5v5M15 11v2M17.5 10v4M20 11v2" stroke-width="1.3"/>`,
  message: `<path class="w" d="M5 4h14a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-8l-5 4v-4H5a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z"/><path class="o" d="M6.5 8.5h11M6.5 12.5h7" stroke-width="1.5"/>`,
  mail: `<rect class="w" x="2" y="5" width="20" height="14" rx="2"/><path class="o" d="M3.5 7.5l8.500 6 8.500-6" stroke-width="1.5"/>`,
};
// Places one of them `size` wide, centred on cx, with its box standing on `bottom`.
const put = (g: string, cx: number, bottom: number, size: number, turn = 0) =>
  `<g transform="${turn ? `rotate(${turn} ${cx} ${r1(bottom - size / 2)}) ` : ""}translate(${r1(cx - size / 2)} ${r1(bottom - size)}) scale(${r1(size / 24)})">${g}</g>`;

// ---- Stations ----
// Every station is the same borderless block of the machine color, sunk a tenth into the belt, with its own roof.
// A darker copy stands behind it. The belt and the lamp's stem run between the two.
const station = (i: number, cx: number, base: number, w: number, h: number, k: number) => {
  const top = base - h * 0.9;
  const r = w * 0.045; // corner radius, made by a round-joined stroke in the fill color
  const [a, t, b, e] = [w / 2 - r, top + r, top + h - r, h * 0.2].map(r1);
  const d = [
    `M${-a},${t} H${a} L${r1(a * 0.8)},${b} H${r1(-a * 0.8)} Z`, // capture: a hopper, wider at the top
    `M${-a},${b} V${r1(t + e)} L0,${t} L${a},${r1(t + e)} V${b} Z`, // triage: a peak
    `M${-a},${b} L${r1(-a * 0.8)},${t} H${r1(a * 0.8)} L${a},${b} Z`, // refine: a wide base
    `M${-a},${b} V${r1(t + e)} L${a},${t} V${b} Z`, // implement: a sloped roof
    `M${-a},${b} V${r1(t + e)} Q0,${r1(t - e * 0.7)} ${a},${r1(t + e)} V${b} Z`, // review: a low dome
    `M${-a},${b} V${t} H${a} V${b} Z`, // closeout: a plain block
  ][i];
  const solid = (cls: string) => `<path ${cls} d="${d}" stroke-width="${r1(r * 2)}"/>`;
  const lamp = lit[i]
    ? at(cx + w * 0.05, -w * 0.04, `<line class="l" y1="${r1(top + h * 0.3)}" y2="${r1(top - h * 0.16)}" stroke-width="2"/>${lampAt(0, top - h * 0.24, h * 0.085)}`)
    : "";
  return {
    top,
    back: at(cx + w * 0.1, -w * 0.08, solid('class="sa"') + solid('class="sd"')),
    front: `${lamp}${at(cx, 0, solid('class="sa"') + `<g class="o" stroke-width="1.6" transform="translate(${r1(-12 * k)} ${r1(top + h * 0.56 - 12 * k)}) scale(${k})">${lucide[i]}</g>`)}`,
    hole: at(cx, 0, solid('fill="#000" stroke="#000"')), // the front, for a mask that hides what passes behind it
  };
};
// A lamp, with three short rays above it that show while it is lit.
const lampAt = (cx: number, cy: number, r: number) =>
  `<circle class="lamp" cx="${r1(cx)}" cy="${r1(cy)}" r="${r1(r)}"/><path class="rays" stroke-width="${r > 6 ? 2 : 1.5}" d="${[-42, 0, 42].map((a) => { const [x, y] = [Math.sin((a * Math.PI) / 180), -Math.cos((a * Math.PI) / 180)]; return `M${r1(cx + x * (r + 3.5))},${r1(cy + y * (r + 3.5))} L${r1(cx + x * (r * 1.6 + 6))},${r1(cy + y * (r * 1.6 + 6))}`; }).join(" ")}"/>`;
const belt = (from: number, to: number, y: number) =>
  `<line class="l" x1="${from}" y1="${y}" x2="${to - 12}" y2="${y}" stroke-width="3"/><polygon class="i" points="${to},${y} ${to - 14},${y - 7} ${to - 14},${y + 7}"/>`;
// Us: a speech bubble with a question in it, and a person. Both are patches of the mark color.
const ask = (x: number, y: number) => at(x, y, `<path class="m" mask="url(#fd-ask)" d="M-15-12h30a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6h-2l3 9-11-9h-20a6 6 0 0 1-6-6v-12a6 6 0 0 1 6-6z"/>`);
// A person standing on y: head with hair and eyes, arms a little out, darker legs. Their lamp stands beside them.
const person = (x: number, y: number) =>
  at(x, y, `<path class="sm" stroke-width="4.5" d="M-10,-31 L-17,-21 M10,-31 L15,-19"/><path class="sm" stroke-width="4" d="M-9,-33 H9 L8,-17 H-8 Z"/>${["sm", "sd"].map((c) => `<path class="${c}" stroke-width="3" d="M-8,-17 L-9,-1.5 H-2.500 L0,-11 L2.500,-1.5 H9 L8,-17 Z"/>`).join("")}<circle class="m" cy="-46.5" r="8.5"/><path d="M-8.100,-49 A8.500,8.500 0 0 1 8.100,-49 Q0,-52.500 -8.100,-49 Z" fill="var(--on)" opacity=".35"/><circle cx="-3" cy="-44.5" r="1.1" fill="var(--on)"/><circle cx="3" cy="-44.5" r="1.1" fill="var(--on)"/>`) +
  `<line class="l" x1="${x + 30}" y1="${y}" x2="${x + 30}" y2="${y - 24}" stroke-width="2"/>${lampAt(x + 30, y - 30, 5)}`;

// ---- Journey strip ----
// What each station hands on, standing just above y=0 and centred on x=0.
const forms = [G.note, G.map, G.tasks, G.change, G.done, G.happy].map((g, i) => (i === 2 ? put(g, 0, -1, 36) : put(g, 0, -3, 30)));
const stripLabel = "An idea's journey: a handwritten sticky note travels along a belt through six stations, each marked with its icon. It leaves them in turn as a filed note, a folded map, two task cards, a solid block, a block with a check mark, and a smiling face, a happy user. A lamp is lit on the second, third and fifth stations, where a human decides.";
// One layout: where the six stations stand, where the sticky note and the still items sit, and the legs a moving item travels.
type Leg = { f: number; x: number; y: number; a: number[]; b: number[]; pass?: 1; along?: 1; i?: 0; o?: 0; end?: 1 };
type Layout = { w: number; h: number; label: string; lines: string; at: number[][]; start: number; still: [number, number, number][]; legs: Leg[] };
const B = 92; // a row's belt
const wide: Layout = {
  w: 790, h: 112, label: stripLabel, lines: belt(10, 726, B), start: 50,
  at: [0, 1, 2, 3, 4, 5].map((i) => [112 + i * 112, B]),
  still: [...[0, 1, 2, 3, 4].map((i): [number, number, number] => [i, 168 + i * 112, B]), [5, 752, B]],
  legs: [...[0, 1, 2, 3, 4].map((i): Leg => ({ f: i, x: 168 + i * 112, y: B, a: [-56, 0], b: [56, 0] })), { f: 5, x: 752, y: B, a: [-80, 0], b: [0, 0], end: 1 }],
};
const rows = [B, B + 104, B + 208];
const tall: Layout = {
  w: 392, h: 320, label: stripLabel + " The belt is split into three rows of two.", lines: rows.map((y, r) => belt(10, r < 2 ? 382 : 316, y)).join(""), start: 40,
  at: [0, 1, 2, 3, 4, 5].map((i) => [104 + (i % 2) * 150, rows[i >> 1]]),
  still: [[0, 179, rows[0]], [1, 40, rows[1]], [2, 179, rows[1]], [3, 40, rows[2]], [4, 179, rows[2]], [5, 344, rows[2]]],
  // An item that reaches the end of a row runs off the drawing's right edge while it runs in from the left edge of the next (along: the next leg starts with this one).
  legs: rows.flatMap((y, r): Leg[] => [
    ...(r ? [{ f: r * 2 - 1, x: 254, y: rows[r - 1], a: [0, 0], b: [160, 0], pass: 1, along: 1 } as Leg, { f: r * 2 - 1, x: 40, y, a: [-60, 0], b: [64, 0] } as Leg] : []),
    { f: r * 2, x: 179, y, a: [-75, 0], b: [75, 0] },
    ...(r === 2 ? [{ f: 5, x: 344, y, a: [-90, 0], b: [0, 0], end: 1 } as Leg] : []),
  ]),
};
const strip = (L: Layout, live: boolean) => {
  const st = L.at.map(([x, y], i) => station(i, x, y, 52, 58, 1.25));
  const backs = `${st.map((s) => s.back).join("")}${L.lines}${put(G.sticky, L.start, B - 3, 30, -9)}`;
  const fronts = st.map((s) => s.front).join("\n");
  if (!live) return svg(L.w, L.h, L.label, `${backs}\n${fronts}\n${L.still.map(([f, x, y]) => at(x, y, forms[f])).join("")}`);
  // Items are drawn on their own layer. The mask hides them behind each station's front, so they pass between it and its darker copy.
  const mask = `<mask id="gaps" maskUnits="userSpaceOnUse" x="0" y="0" width="${L.w}" height="${L.h}"><rect width="${L.w}" height="${L.h}" fill="#fff"/>${st.map((s) => s.hole).join("")}</mask>`;
  const [, fx, fy] = L.still[5];
  const [hx] = L.at[0];
  const data = JSON.stringify({
    legs: L.legs,
    from: [L.start, B - 18], // the sticky note at the start of the belt
    slots: [[-14, -9, -8], [-5, -12, 6], [5, -8, -4], [13, -11, 10], [-1, -20, 3]].map(([x, y, r]) => [hx + x, r1(st[0].top + y), r]), // where waiting notes poke out of the hopper
  });
  return svg(
    L.w, L.h, L.label,
    `<defs>${mask}${forms.map((f, i) => `<g id="form${i}">${f}</g>`).join("")}</defs>
${backs}
<g class="wait"></g>
${fronts}
<g class="belt" mask="url(#gaps)"></g>
<g class="seal">${at(fx, fy, forms[5])}</g>
<rect class="hop" x="${L.start - 26}" y="4" width="${hx - L.start + 58}" height="${B + 6}"/>`,
    data,
  );
};

// ---- Step drawings ----
// One station, large, with what goes in on its left and what comes out on its right.
const decides = " A lit lamp and a speech bubble with a question mark show that a human decides here.";
const steps: { label: string; into: string; out: string }[] = [
  { label: "Capture: a handwritten sticky note, tilted and scribbled, enters the station and leaves as a filed note, square with straight lines.", into: G.sticky, out: G.note },
  { label: `Triage: a filed note enters the station and leaves as a folded map with a dashed route across it.${decides}`, into: G.note, out: G.map },
  { label: `Refine: a folded map enters the station and leaves as two task cards.${decides}`, into: G.map, out: G.tasks },
  { label: "Implement: a task card enters the station and leaves as a solid block, a built change.", into: G.task, out: G.change },
  { label: `Review: a solid block enters the station and leaves with a check mark on it.${decides}`, into: G.change, out: G.done },
  { label: "Closeout: a block with a check mark enters the station and leaves as a round smiling face, a happy user.", into: G.done, out: G.happy },
];
const step = (i: number) => {
  const s = station(i, 160, 150, 84, 96, 2.1);
  return svg(320, 178, steps[i].label, `${s.back}${belt(12, 308, 150)}\n${s.front}\n${lit[i] ? ask(105, 28) : ""}${put(steps[i].into, 56, 150, 58, i ? 0 : -9)}${put(steps[i].out, 262, i === 2 ? 152 : 150, i === 2 ? 64 : 58)}`);
};

// ---- Where ideas come from ----
// A loose row, not a belt: these have no order and aren't going anywhere yet. Left to right, they follow the caption's list.
const inputsLabel = "Where ideas come from: five things in a loose row. A handwritten sticky note, a voice note, a task card, a chat message and an email.";
const inputs = svg(400, 112, inputsLabel, `${put(G.sticky, 52, 92, 64, -9)}${put(G.voice, 128, 78, 64, 7)}${put(G.task, 200, 100, 64, -5)}${put(G.message, 274, 80, 64, 6)}${put(G.mail, 348, 98, 64, -8)}`);

// ---- Sorting the work ----
// A piece of work floating just above y: plain, an open decision ("?") or a settled one ("v").
const pc = (x: number, y: number, k = "") =>
  `<rect class="w" x="${x - 9}" y="${y - 23}" width="18" height="18" rx="3"/>${k === "?" ? `<path class="o" d="${qm}" stroke-width="1.6" transform="translate(${x} ${y - 14}) scale(.85)"/>` : k === "v" ? `<path class="o" d="M${x - 4.5},${y - 14} l3,3.5 l6,-7.5" stroke-width="1.6"/>` : ""}`;
const sortLabel = "Sorting the work: a line of plain squares runs along a belt into a station and comes out as solid blocks. One square marked with a question mark, a decision, is still on the belt; another has been lifted off to a human standing beside a lit lamp. A square with a check mark, a decision already settled, is back on the belt.";
const sorter = station(3, 214, 150, 52, 58, 1.25);
// The moving version, all in CSS so it runs in a plain image. The belt carries a slot every 50 units at 40 units a second.
// Of every four slots, two hold plain pieces, one holds a decision, and one is empty until a settled decision comes back down into it.
// A decision takes 15 seconds: along the belt to the lift, up, a stop beside the person, across, down, and on through the station.
const SPEED = 40;
const path: [number, number, number][] = [[0, -10, 0], [2.4, 86, 0], [3.3, 86, -66], [3.55, 96, -66], [5.5, 96, -66], [7.25, 166, -66], [8.15, 166, 0], [13.75, 390, 0], [15, 390, 0]];
const pc2 = (n: number) => +n.toFixed(2);
// Shown from a to b seconds of a d-second loop, fading out over the last `fade` seconds.
const shown = (name: string, a: number, b: number, d: number, fade = 0) =>
  `@keyframes ${name}{${a ? `0%,${pc2((a / d) * 100)}%{opacity:0}` : ""}${pc2((a / d) * 100 + (a ? 0.01 : 0))}%,${pc2(((b - fade) / d) * 100)}%{opacity:1}${pc2((b / d) * 100 + (fade ? 0 : 0.01))}%,100%{opacity:0}}`;
const inStation = (214 + 10) / SPEED; // seconds until a plain piece is hidden behind the station
const sortCss = `
.fd .moving g{animation-timing-function:linear;animation-iteration-count:infinite;animation-delay:var(--d)}
.fd .run{animation-name:fd-run;animation-duration:10s}
@keyframes fd-run{from{transform:translateX(-10px)}to{transform:translateX(390px)}}
.fd .run .raw{animation-name:fd-raw;animation-duration:10s}.fd .run .built{animation-name:fd-built;animation-duration:10s}
${shown("fd-raw", 0, inStation, 10)}${shown("fd-built", inStation, 9.3, 10, 0.8)}
.fd .ask{animation-name:fd-ask;animation-duration:15s}
@keyframes fd-ask{${path.map(([t, x, y]) => `${pc2((t / 15) * 100)}%{transform:translate(${x}px,${y}px)}`).join("")}}
.fd .ask g{animation-duration:15s}
.fd .ask .raw{animation-name:fd-araw}.fd .ask .built{animation-name:fd-abuilt}.fd .ask .q{animation-name:fd-q}.fd .ask .v{animation-name:fd-v}
${shown("fd-araw", 0, 9.35, 15)}${shown("fd-abuilt", 9.35, 13.05, 15, 0.8)}${shown("fd-q", 0, 5.2, 15)}${shown("fd-v", 5.2, 9.35, 15)}`;
const built = `<g class="built">${put(G.change, 0, 147, 26)}</g>`;
const mark = (k: string) => pc(0, 150, k).replace(/^<rect[^>]*>/, "");
const moving = [
  ...[1, 2].flatMap((j) => [0, 1].map((n) => `<g class="run" style="--d:${1.25 * j + 5 * n - 10}s"><g class="raw">${pc(0, 150)}</g>${built}</g>`)),
  ...[0, 1, 2].map((n) => `<g class="ask" style="--d:${5 * n - 15}s"><g class="raw">${pc(0, 150)}<g class="q">${mark("?")}</g><g class="v">${mark("v")}</g></g>${built}</g>`),
].join("");
const lift = (x: number, down: boolean) =>
  `<path class="l" d="M${x},${down ? 96 : 122} V${down ? 118 : 100}" stroke-width="1.5" stroke-dasharray="3 4"/><path class="l" d="M${x - 4.5},${down ? 117 : 101} L${x},${down ? 123 : 95} L${x + 4.5},${down ? 117 : 101}" stroke-width="1.5"/>`;
const sorting = svg(
  392, 170, sortLabel,
  `${sorter.back}${belt(12, 380, 150)}${lift(86, false)}${lift(166, true)}<line class="l" x1="68" y1="84" x2="184" y2="84" stroke-width="3"/>
<g class="moving">${moving}</g>
${person(120, 82.5)}
${sorter.front}`,
  "", sortCss,
);

// ---- System map ----
// Factory's own parts are patches of the machine color, like the stations. The tools it connects are outlines.
// Each part carries a mark in a 24 by 24 box: McWestling's castle on our own parts, and a tool's own logo on its part.
// The logos belong to their owners. They are here only to name the tools, and are drawn in one color like everything else.
const castle = `<path fill-rule="evenodd" d="M2 22V12H1l3.500-6L8 12H7v2h2.500V9h-1L12 3.500 15.500 9h-1v5H17v-2h-1l3.500-6 3.500 6h-1v10zM10.500 22v-3.500a1.500 1.500 0 0 1 3 0V22zM11.600 4.200V1h4l-1 .900 1 .900h-3.200v1.400z"/>`;
const logos: Record<string, string> = {
  Linear: `<path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"/>`,
  Orca: `<rect mask="url(#fd-orca)" width="24" height="24" rx="5.400"/>`,
  GitHub: `<path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>`,
};
const plate = (cx: number, top: number, name: string, role: string, own: boolean, w = 124, h = 44, fs = 13) => {
  const s = fs + 4, tx = cx + s / 2 + 3; // the mark's size, and the middle of the room left for the words
  const mark = `<g fill="${own ? "var(--on)" : "currentColor"}" stroke="none" transform="translate(${cx - w / 2 + 8} ${top + (h - s) / 2}) scale(${s / 24})">${own ? castle : logos[name]}</g>`;
  const box = (cls: string) => `<rect ${cls} x="${cx - w / 2}" y="${top}" width="${w}" height="${h}" rx="4"/>`;
  const on = own ? ' class="on"' : "";
  return `${own ? `<g transform="translate(7 -6)">${box('class="a"')}${box('fill="var(--on)" opacity=".28"')}</g>${box('class="a"')}` : box('class="l" stroke-width="1.5"')}${mark}<text${on} x="${tx}" y="${top + h / 2 - 3}" font-size="${fs}" font-weight="bold" text-anchor="middle">${name}</text><text${on} x="${tx}" y="${top + h / 2 + fs - 1}" font-size="${fs - 3}" text-anchor="middle">${role}</text>`;
};
// A line that stops short of x,y, and an arrowhead that ends on it.
const arrow = (d: string, [x, y]: number[], dir: "r" | "d" | "l" | "u") => {
  const head = { r: [[-10, -5], [-10, 5]], l: [[10, -5], [10, 5]], d: [[-5, -10], [5, -10]], u: [[-5, 10], [5, 10]] }[dir];
  return `<path class="l" d="${d}" stroke-width="2"/><polygon class="i" points="${x},${y} ${head.map(([a, b]) => `${x + a},${y + b}`).join(" ")}"/>`;
};
const parts: [string, string, boolean][] = [
  ["Linear", "holds the tasks", false],
  ["Delegator", "starts the work", true],
  ["Orca", "agents at work", false],
  ["Verifier", "runs the checks", true],
  ["GitHub", "code and previews", false],
];
const skills: [string, string, boolean] = ["Skills", "the instructions", true];
const mapLabel = "What the Factory is made of, as a loop: a human puts an idea into Linear, and a task there goes to Delegator, which starts coding agents in Orca. The agents follow the Factory's skills. Verifier runs the checks, and the change goes up to GitHub as a pull request. A human beside a lit lamp reviews and merges it there. The Factory's own parts, Skills, Delegator and Verifier, are filled shapes marked with McWestling's castle; the tools are outlines marked with their own logos.";
const note = (x: number, y: number, s: string, size: number, anchor = "middle") => `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${s}</text>`;
// The wide map is a loop read clockwise, drawn at the width a page shows it, so its text keeps its size. We are a stop on it.
const big = (cx: number, cy: number, p: [string, string, boolean]) => plate(cx, cy - 29, ...p, 150, 58, 16);
const mapWide = svg(
  600, 360, mapLabel,
  `${big(505, 38, skills)}${arrow("M505,71 V99", [505, 109], "d")}
${big(95, 140, parts[0])}${big(300, 140, parts[1])}${big(505, 140, parts[2])}
${arrow("M174,140 H213", [223, 140], "r")}${note(198, 130, "task", 12)}${arrow("M386,140 H418", [428, 140], "r")}
${arrow("M505,173 V253", [505, 263], "d")}${big(505, 300, parts[3])}${arrow("M426,300 H387", [377, 300], "l")}${big(300, 300, parts[4])}
${arrow("M221,300 H150", [140, 300], "l")}${note(181, 290, "pull request", 12)}
${person(88, 325)}${note(95, 348, "A human reviews and merges", 12)}
${arrow("M95,258 V181", [95, 171], "u")}${note(106, 218, "idea", 12, "start")}`,
);
const mapTall = svg(
  392, 548, mapLabel,
  `${parts.map(([n, r, own], i) => plate(160, 20 + i * 90, n, r, own)).join("")}
${[0, 1, 2, 3].map((i) => arrow(`M160,${66 + i * 90} V${102 + i * 90}`, [160, 110 + i * 90], "d")).join("")}${note(170, 92, "task", 10, "start")}
${plate(322, 200, ...skills)}${arrow("M258,222 H242", [232, 222], "l")}
${arrow("M160,426 V450", [160, 458], "d")}${note(170, 446, "pull request", 10, "start")}
${arrow("M144,524 H44 V42 H88", [96, 42], "r")}${note(52, 290, "idea", 10, "start")}
${person(160, 523)}${note(222, 510, "A human reviews and merges", 10, "start")}`,
);

// ---- The example's splash ----
// These two belong to the example and are the only drawings that carry its words. A different example redraws them and nothing else.
// The sticky note at full size, in whatever handwriting font the reader's device has.
const stickyLabel = "The sticky note, in handwriting: can't quickly tell who has the ladder, underlined.";
const sticky = svg(
  392, 208, stickyLabel,
  `<g transform="translate(196 104) rotate(-4)"><path class="w" d="M-84,-84 H84 V44 L44,84 H-84 Z"/><path d="M84,44 H44 V84 Z" fill="var(--on)" opacity=".35"/>${["can't quickly", "tell who has", "the ladder"].map((l, n) => `<text class="on hand" x="-70" y="${-30 + n * 30}" font-size="20">${l}</text>`).join("")}<path class="o" d="M-70,42 q32,-6 62,0 t40,-2" stroke-width="1.5"/></g>`,
);
const exampleLabel = "Shed, the made-up product used as the example: a small shed as its logo, the name Shed, and the line tools on loan, up and down the block.";
const example = svg(
  392, 96, exampleLabel,
  `<circle class="w" cx="100" cy="50" r="32"/><g class="o" transform="translate(100 52) scale(2.6)" stroke-width=".7"><path d="M-6,5.500 V-1.500 L0,-6 L6,-1.500 V5.500 Z M-1.800,5.500 V0.500 H1.800 V5.500"/></g>
<text x="146" y="56" font-size="34" font-style="italic">Shed</text><text x="147" y="74" font-size="10.5">Tools on loan, up and down the block.</text>`,
);

// ---- Write ----
mkdirSync(out, { recursive: true });
const files: Record<string, string> = {
  "inputs.svg": inputs,
  "example.svg": example,
  "sticky.svg": sticky,
  "journey-wide.svg": strip(wide, false),
  "journey-tall.svg": strip(tall, false),
  "journey-wide-live.svg": strip(wide, true),
  "journey-tall-live.svg": strip(tall, true),
  "sorting.svg": sorting,
  "map-wide.svg": mapWide,
  "map-tall.svg": mapTall,
};
names.forEach((name, i) => {
  files[`step-${name}.svg`] = step(i);
  files[`icon-${name}.svg`] = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 31 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><style>svg{--ink:#000;color:var(--ink)}@media(prefers-color-scheme:dark){svg{--ink:#fff}}</style>${lucide[i]}</svg>\n`;
});
// The work's symbols on their own, small enough to sit in a line of prose. They are decorative, so they carry no label.
for (const name of ["sticky", "note", "map", "tasks", "change", "done", "happy"] as const)
  files[`sym-${name}.svg`] = svg(24, 24, "", G[name]).replace(` role="img" aria-label=""`, "");
// The tools' logos on their own, to sit beside a link to the tool.
for (const [name, mark] of Object.entries(logos))
  files[`logo-${name.toLowerCase()}.svg`] = svg(24, 24, "", `<g fill="currentColor">${mark}</g>`).replace(` role="img" aria-label=""`, "");
for (const [name, text] of Object.entries(files)) writeFileSync(`${out}/${name}`, text.replace(/(\d\.\d)00\b/g, "$1"));
console.log(`Wrote ${Object.keys(files).length} files to ${out}`);
