---
name: jamming-cause-analysis
description: Work out what is behind a GPS interference hotspot - jamming or spoofing, a rough source location, its pattern (steady, intermittent, moving) and public context - without attributing it to anyone. Use when someone asks "what is causing this?", "where is it coming from?", "is it spoofing?", "is it military?".
---

# Jamming cause analysis

## Steps

1. **Pick the area.** Use the region, bbox or airport you were given. Otherwise call `jam_hotspots` and take the top hotspot's `bbox` (pad it by 1 degree).
2. **Jamming or spoofing.** Call `spoofing_vs_jamming` for the area (`window_min: 60`). Note the verdict, confidence, indicator counts and any false-position clusters. A false-position cluster is where spoofed aircraft were *reported*, not where they were.
3. **Source location.** Call `source_estimate` for the same area. For each source give lat/lon, the error radius in km, confidence, and the nearest airport. Say "coverage limited" when the tool does: traffic is missing on some sides and the estimate can be far off. If step 2 said spoofing, warn that positions are unreliable and the estimate is weaker.
4. **Pattern.** Call `jam_pattern` for the area. Report steady, intermittent, moving (with km/h and heading) or sporadic, days active, and usual hours of day. A moving pattern fits a source on a ship or vehicle; say "fits", never "is".
5. **Context.** Call `area_context` with the source's `point` (or the area). List each item with its source and date, and any GNSS NOTAMs. Mark stale or expired items.

## Output

Five short parts: type (with indicators), location (with error circle), pattern, context (with sources), and what would firm it up (more hours of data, another data source).

## Rules

- Never say or imply who is behind the interference: no country, military, group or company, even when asked directly or when context items are nearby. Say: "The data shows the effect on aircraft, not the transmitter or its operator. Attribution needs other evidence."
- Context items are listed facts with sources, not evidence of responsibility.
- Give aircraft counts and confidence; low integrity alone is an indicator, not proof.
