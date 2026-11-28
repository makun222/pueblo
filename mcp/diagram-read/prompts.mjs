// ---------------------------------------------------------------------------
// Narrow, kind-specific prompts. One crop, one JSON object, no prose.
// ---------------------------------------------------------------------------

const COMMON_RULES = `
Hard rules:
- Coordinates are NORMALISED [x, y, w, h] / [x, y] in 0..1, relative to THIS image crop (x right, y down). Never return pixels.
- Report only what is visibly present. If a value/symbol/label is unclear, put it in "unknowns" instead of guessing.
- Do not infer connectivity, right angles, equal lengths or parallel lines that are not explicitly drawn/marked.
- Output exactly one JSON object. No markdown, no prose, no comments.`;

const CIRCUIT_CONTRACT = `{
  "summary": "one sentence",
  "components": [
    {
      "type": "resistor|capacitor|inductor|battery|dc_source|ac_source|lamp|switch|ammeter|voltmeter|galvanometer|rheostat|diode|motor|fuse|unknown",
      "label": "as printed, e.g. R1 (empty if none)",
      "value": "as printed exactly, e.g. 10 Ω / 2kΩ / 100μF (empty if none)",
      "bbox": [x, y, w, h],
      "orientation": "horizontal|vertical|unknown",
      "terminals": [
        { "point": [x, y], "role": "positive|negative|passive|unknown" }
      ],
      "confidence": 0.0
    }
  ],
  "wires": [
    { "from": [x, y], "to": [x, y], "note": "empty unless the wire is unusual" }
  ],
  "junctions": [
    { "point": [x, y] }
  ],
  "crossings_not_connected": [
    { "point": [x, y], "note": "why they only cross" }
  ],
  "unknowns": [
    { "reason": "what is unclear", "bbox": [x, y, w, h], "question": "what should be asked" }
  ],
  "notes": ["short observations"]
}`;

const GEOMETRY_CONTRACT = `{
  "summary": "one sentence",
  "points": [
    { "id": "A", "label": "A", "point": [x, y] }
  ],
  "segments": [
    { "id": "AB", "from": "A", "to": "B", "label": "optional" }
  ],
  "marks": [
    {
      "id": "M1",
      "type": "right_angle|equal_length|parallel|angle|midpoint|tangent|circle_center",
      "at": [x, y],
      "subjects": ["AB", "BC"]
    }
  ],
  "constraints": [
    {
      "type": "perpendicular|parallel|equal_length|collinear|concyclic|point_on_segment|point_on_circle|angle_value|equal_angle",
      "subjects": ["AB", "BC"],
      "value": 90,
      "evidence": { "kind": "visible_mark", "markId": "M1" }
    }
  ],
  "unknowns": [
    { "reason": "what is unclear", "bbox": [x, y, w, h], "question": "what should be asked" }
  ],
  "notes": ["short observations"]
}`;

export function buildObservationPrompt(
  kind,
  { focus = null, width, height, extra = '' } = {},
) {
  const kindText =
    kind === 'circuit'
      ? 'You are reading a hand-drawn or printed ELECTRICAL CIRCUIT diagram.'
      : 'You are reading a GEOMETRY diagram from a textbook or exam paper.';
  const sizeText =
    typeof width === 'number' && typeof height === 'number'
      ? `The source image is ${width}x${height}px; this crop may be scaled.`
      : '';
  const focusText = focus
    ? `Only this crop is visible; it covers normalised region [${focus.map((v) => v.toFixed(3)).join(', ')}] of the full page.`
    : 'The full diagram is visible.';

  return `${kindText}
${sizeText}
${focusText}

Task: transcribe the visible diagram into the JSON contract below. Keep printed values verbatim; do not convert units.
For circuit diagrams: every component gets a tight bbox; wires are NOT components.
- Every component lists its visible connection points in "terminals". A two-lead symbol has exactly two; a battery/source marks which lead is positive.
- "wires" holds CONNECTING CONDUCTORS ONLY: one entry per straight run, "from"/"to" placed exactly on the connection point it touches (component terminal, junction dot, or another wire end). Bend a corner into two entries; never draw a wire through a component body.
- "junctions" holds only dots that are explicitly drawn. A crossing without a junction dot is not a connection and belongs in "crossings_not_connected".
For angle constraints: subjects are SEGMENT ids (an "angle" mark id is also accepted and expands to that mark's two segments); never point ids.
- "angle_value": exactly two segments that share a vertex, plus "value" in degrees for the angle at that shared vertex.
- "equal_angle": exactly four segments in pair order [s1, s2, s3, s4], meaning angle(s1, s2) = angle(s3, s4); each pair must share a vertex. Omit "value" — equal angles are compared against each other, not a stated number.
For geometry diagrams: points are labelled vertices; segments reference point ids; marks are only what is drawn; constraints require visible mark evidence or explicit problem text.

JSON contract:
${kind === 'circuit' ? CIRCUIT_CONTRACT : GEOMETRY_CONTRACT}
${COMMON_RULES}
${extra ? `\nAdditional instruction: ${extra}` : ''}`;
}

export const DEFAULT_ZOOM_PROMPT = `Transcribe only this crop. Return a short plain-text description of every visible label, value and symbol. Do not guess anything that is cut off.`;

export const JSON_REPAIR_PROMPT = `Your previous answer was not valid JSON. Return ONLY the corrected JSON object, using the same content and contract. Do not add markdown fences or commentary.`;
