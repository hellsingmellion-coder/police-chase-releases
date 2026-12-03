'use strict';

// Shared, authoritative validation for room settings. The renderer uses the
// same numbers for its controls; the server re-validates everything it is
// given so a modified client cannot change a room after it has been created.

const DEFAULT_ROUND_SECONDS = 60;
const DEFAULT_BALL_RADIUS = 0.028;
const BALL_RADIUS_PRESETS = Object.freeze({ small: 0.02, medium: 0.028, large: 0.038 });
const MIN_BALL_RADIUS = 0.012;
const MAX_BALL_RADIUS = 0.06;
const MIN_THICKNESS = 0.001;
const MAX_THICKNESS = 0.05;
const MAX_BARRIERS = 200;
const MAX_POINTS = 2000;
const MIN_ROUND_SECONDS = 1;
const MAX_ROUND_SECONDS = 3600;
const DEFAULT_ASPECT = 1100 / 760;
// Background images are resized/compressed by the renderer before they are
// sent through the room settings. This cap keeps the WebSocket sync small.
const MAX_BACKGROUND_IMAGE_CHARS = 700000;
const SOUND_VARIATIONS = Object.freeze({ collision: 4, capture: 4 });

function round(value, places = 5) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeRoundSeconds(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < MIN_ROUND_SECONDS || number > MAX_ROUND_SECONDS) {
    throw new Error('Round duration must be a whole number from 1 to 3600 seconds.');
  }
  return number;
}

function normalizeBallRadius(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_BALL_RADIUS;
  const number = Number(value);
  if (!Number.isFinite(number) || number < MIN_BALL_RADIUS || number > MAX_BALL_RADIUS) {
    throw new Error('Ball radius is outside the allowed range.');
  }
  return round(number);
}

function normalizeThickness(value) {
  return round(clamp(numberOr(value, 0.006), MIN_THICKNESS, MAX_THICKNESS));
}

function normalizePoint(point) {
  if (!point || typeof point !== 'object') return null;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: round(clamp(x, 0, 1)), y: round(clamp(y, 0, 1)) };
}

// Map geometry is stored as plain normalized coordinates (x/y in [0,1]) plus
// a thickness measured against the board's smaller dimension. An optional
// visual background is copied through unchanged; it never participates in
// collision tests, so the server still does exact geometry checks.
function normalizeMap(raw) {
  const barriers = [];
  const backgroundImage = normalizeBackgroundImage(raw && raw.backgroundImage);
  if (!raw || !Array.isArray(raw.barriers)) {
    return backgroundImage ? { barriers, backgroundImage } : { barriers };
  }
  for (const item of raw.barriers) {
    if (barriers.length >= MAX_BARRIERS) break;
    if (!item || typeof item !== 'object') continue;
    const thickness = normalizeThickness(item.thickness);
    if (item.type === 'freehand') {
      if (!Array.isArray(item.points)) continue;
      const points = [];
      for (const candidate of item.points) {
        if (points.length >= MAX_POINTS) break;
        const point = normalizePoint(candidate);
        if (point) points.push(point);
      }
      if (points.length >= 2) barriers.push({ type: 'freehand', points, thickness });
    } else if (item.type === 'rect' || item.type === 'rectangle') {
      const x = Number(item.x);
      const y = Number(item.y);
      const width = Number(item.w === undefined ? item.width : item.w);
      const height = Number(item.h === undefined ? item.height : item.h);
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
      const x1 = clamp(x, 0, 1);
      const y1 = clamp(y, 0, 1);
      const x2 = clamp(x + width, 0, 1);
      const y2 = clamp(y + height, 0, 1);
      if (x2 - x1 < 0.001 || y2 - y1 < 0.001) continue;
      barriers.push({
        type: 'rect',
        x: round(x1),
        y: round(y1),
        w: round(x2 - x1),
        h: round(y2 - y1),
        thickness,
      });
    }
  }
  return backgroundImage ? { barriers, backgroundImage } : { barriers };
}

function normalizeBackgroundImage(value) {
  if (typeof value !== 'string' || !value.startsWith('data:image/')) return null;
  if (!/^data:image\/(png|jpeg);base64,/.test(value)) return null;
  if (value.length > MAX_BACKGROUND_IMAGE_CHARS) return null;
  return value;
}

// Independent random pickers for the two sound libraries. Passing the last
// index lets each library avoid repeating itself immediately, while still
// allowing every other variation to be chosen at random.
function pickSoundIndex(kind, previous = -1) {
  const count = SOUND_VARIATIONS[kind] || 0;
  if (count <= 0) return -1;
  if (count === 1) return 0;
  let index = previous;
  while (index === previous) index = Math.floor(Math.random() * count);
  return index;
}

function normalizeAspect(value) {
  const aspect = numberOr(value, DEFAULT_ASPECT);
  return round(clamp(aspect, 0.25, 4), 4);
}

// "practice" is a single-player room against the built-in bot; anything else is
// a normal online room. It is fixed when the room is created, like the rest of
// the settings.
function normalizeMode(value) {
  return value === 'practice' ? 'practice' : 'online';
}

function normalizeRoomConfig(raw) {
  const input = raw || {};
  return {
    roundSeconds: normalizeRoundSeconds(
      input.roundSeconds === undefined ? DEFAULT_ROUND_SECONDS : input.roundSeconds,
    ),
    ballRadius: normalizeBallRadius(input.ballRadius),
    map: normalizeMap(input.map),
    aspect: normalizeAspect(input.aspect),
    mode: normalizeMode(input.mode),
  };
}

module.exports = {
  DEFAULT_ROUND_SECONDS,
  DEFAULT_BALL_RADIUS,
  BALL_RADIUS_PRESETS,
  MIN_BALL_RADIUS,
  MAX_BALL_RADIUS,
  MIN_THICKNESS,
  MAX_THICKNESS,
  MAX_BACKGROUND_IMAGE_CHARS,
  SOUND_VARIATIONS,
  ROUND_SECONDS: DEFAULT_ROUND_SECONDS,
  pickSoundIndex,
  normalizeRoundSeconds,
  normalizeBallRadius,
  normalizeThickness,
  normalizeBackgroundImage,
  normalizeMap,
  normalizeRoomConfig,
  normalizeMode,
};
