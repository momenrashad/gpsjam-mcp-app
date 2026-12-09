// Mock readsb-style ADS-B aggregator for testing feed/adsb.mjs offline.
// GET /point/{lat}/{lon}/{dist}  -> { ac: [...] } aircraft within dist NM.
// A jamming zone around Kaliningrad gives most aircraft NACp 0-4; one aircraft there
// has lost its position entirely (only lastPosition). Everything else is NACp 9-10.
import http from "node:http";
const PORT = Number(process.env.PORT || 9900);
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const ZONE = { lat: 54.7, lon: 20.5, km: 220 };
const km = (a, b, c, d) => { const r = 6371, p = Math.PI / 180; const x = Math.sin(((c - a) * p) / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin(((d - b) * p) / 2) ** 2; return 2 * r * Math.asin(Math.sqrt(x)); };
const fleet = [];
for (let i = 0; i < 4000; i++) {
  const lat = 50 + rnd() * 20, lon = 5 + rnd() * 30;
  const inZone = km(lat, lon, ZONE.lat, ZONE.lon) < ZONE.km;
  const hex = (0x400000 + i).toString(16);
  const flight = `MCK${i}`.padEnd(8);
  if (inZone && i % 50 === 0) fleet.push({ hex, flight, type: "adsb_icao", lastPosition: { lat, lon, seen_pos: 20 } });
  else fleet.push({ hex, flight, gs: 440, track: (i * 37) % 360, alt_baro: 35000, alt_geom: 35200, nic: 8, type: i % 17 === 0 ? "mlat" : "adsb_icao", lat, lon, seen_pos: 1, nac_p: inZone && rnd() < 0.7 ? Math.floor(rnd() * 5) : 9 + (i % 2) });
}
let calls = 0;
http.createServer((req, res) => {
  const f = req.url.match(/^\/(callsign|hex)\/([A-Za-z0-9]+)/);
  if (f) {
    calls++;
    const ac = fleet.filter((a) => (f[1] === "callsign" ? a.flight.trim() === f[2].toUpperCase() : a.hex === f[2].toLowerCase()));
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ac, now: Date.now(), total: ac.length }));
  }
  const m = req.url.match(/^\/point\/([-\d.]+)\/([-\d.]+)\/([\d.]+)/);
  if (!m) { res.writeHead(404); return res.end(); }
  calls++;
  const [lat, lon, dist] = m.slice(1).map(Number);
  const ac = fleet.filter((a) => { const p = a.lat !== undefined ? a : a.lastPosition; return km(lat, lon, p.lat, p.lon) <= dist * 1.852; });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ac, now: Date.now(), total: ac.length }));
}).listen(PORT, () => console.log(`mock ADS-B on :${PORT}`));
process.on("SIGTERM", () => { console.log(`calls=${calls}`); process.exit(0); });
