// Persistence + shareable links.
//
// The full user state (pattern + parameters) is serialized into a compact,
// versioned byte blob and base64url-encoded. The same blob backs both
// localStorage (auto-save/restore) and the URL hash (SHARE links). Encoding is
// pure and testable; the localStorage/hash glue below is a thin, fail-soft
// wrapper around it.

import {
  PHYSICAL_TOM_PARAM_CAPACITY,
  PHYSICAL_TOM_PARAMS,
  VOICE_PARAM_CAPACITY,
} from "../engine/voiceParams";
import {
  MAX_CHAIN_LENGTH,
  PATTERN_BANK_COUNT,
  createDefaultEngineState,
  TRIGGER_CONDITION,
  type EngineState,
  type PatternBankState,
} from "../engine/engineState";
import {
  PATTERN_SIZE,
  STEP_CAPACITY,
  TRACK_COUNT,
  VEL_ACCENT,
  VEL_NORMAL,
  VEL_OFF,
} from "./pattern";
import type { TomModel } from "../engine/tomModel";

// Bump when the byte layout or its UI interpretation changes. Layout changes
// through v7 are strict appends, so old offsets and meanings stay fixed: v2
// added voice parameters, v3 the Tom model selector, v4 the original 13-slot
// physical Tom bank, v5 the two tension-asymmetry controls, v6 the corrected
// central-hit default, and v7 the second Tom and Percussion tracks. V8 keeps
// the same bytes but migrates the reordered mixer strips; v9 appends Tom 2's
// physical model choice and independent parameter bank. V10 widens both
// physical banks by one slot for the damping tilt. V11 keeps v10's bytes and
// migrates the former shipped strike-radius position again, this time off the
// near-centre 0.12 detent. V12 widens both physical banks by two more slots for
// the attack layer's level and tone. V13 keeps v12's bytes and rescales the
// attack level, whose range narrowed from 0–0.3 to 0–0.15 once the layer became
// three bands instead of one. Older links still decode with values attached to
// the same voices. V15 strictly appends the per-cell probability/condition
// grids, per-track lengths and the fill-mode latch used by conditional trigs.
// V16 adds four rhythm banks, local humanize and chain configuration; v17
// preserves that complete record and appends packed per-cell ratchet counts.
// V18 appends the metronome latch and 0–2-bar count-in selection. V19 keeps
// v18's bytes and moves two physical Tom positions onto algo-tom v0.3.0: the
// shipped microphone place, and the attack level, whose range ends at 0.04.
const FORMAT_VERSION = 19;

// Byte layout: version, 6 scalar knobs, 5 volumes, 5 decays, 1 mute mask,
// then the 80-cell pattern packed 2 bits per cell (20 bytes)...
const LEGACY_TRACK_COUNT = 5;
const LEGACY_PATTERN_SIZE = LEGACY_TRACK_COUNT * 16;
const LEGACY_HEADER_BYTES = 1 + 6 + 5 + 5 + 1;
const LEGACY_PATTERN_BYTES = LEGACY_PATTERN_SIZE / 4;
const V1_BYTES = LEGACY_HEADER_BYTES + LEGACY_PATTERN_BYTES;

// ...then, in v2, the per-voice synthesis parameters: one byte per slot,
// engine-major, at V1_BYTES + track*VOICE_PARAM_CAPACITY + index. Voices with
// fewer parameters than the capacity leave their trailing slots at 0.
const LEGACY_VOICE_PARAM_BYTES = LEGACY_TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V2_BYTES = V1_BYTES + LEGACY_VOICE_PARAM_BYTES;

// v3 appends one byte for the explicitly selected Tom implementation.
const V3_BYTES = V2_BYTES + 1;

// v4 appended the original independent physical-model parameter bank. Keep
// its width explicit: the generated capacity grows append-only, while old v4
// links must continue to decode at their original length.
const V4_PHYSICAL_TOM_PARAM_CAPACITY = 13;
const V4_BYTES = V3_BYTES + V4_PHYSICAL_TOM_PARAM_CAPACITY;

// v5 extends that bank with the P6 asymmetry amount and principal axis. v6 has
// the same width and migrates only the former shipped strike-radius position.
// Pinned for the same reason as v4's width: the generated capacity grows
// append-only, while a v5–v9 link must keep decoding at the length it was
// written with.
const V5_PHYSICAL_TOM_PARAM_CAPACITY = 15;
const V6_BYTES = V3_BYTES + V5_PHYSICAL_TOM_PARAM_CAPACITY;

// v7 appends all state belonging to engine tracks 5 and 6. The original five
// tracks keep byte-for-byte v1–v6 offsets, so existing links remain decodable.
const EXTRA_TRACK_COUNT = TRACK_COUNT - LEGACY_TRACK_COUNT;
const EXTRA_PATTERN_BYTES = (PATTERN_SIZE - LEGACY_PATTERN_SIZE) / 4;
const V7_EXTRA_BYTES =
  EXTRA_TRACK_COUNT * 2 + // volumes and decays
  1 + // mute mask
  EXTRA_PATTERN_BYTES +
  EXTRA_TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V8_BYTES = V6_BYTES + V7_EXTRA_BYTES;

// v9 gives Tom 2 the same independently persisted physical-model controls.
const V9_BYTES = V8_BYTES + 1 + V5_PHYSICAL_TOM_PARAM_CAPACITY;

// v10 adds the damping tilt to both physical banks. The Tom 1 bank sits in the
// middle of the record, so widening it moves every offset after it — hence a
// version bump rather than an append. Pinned like v4's and v5's widths: v10 and
// v11 links must keep decoding at 16 even after the generated capacity grows.
const V10_PHYSICAL_TOM_PARAM_CAPACITY = 16;
const V10_BYTES =
  V3_BYTES +
  V10_PHYSICAL_TOM_PARAM_CAPACITY +
  V7_EXTRA_BYTES +
  1 +
  V10_PHYSICAL_TOM_PARAM_CAPACITY;

// v11 changed no bytes, only the meaning of one stored position, so it shares
// v10's length. v12 widens both banks again, for the attack layer, and v13 in
// turn changes only the interpretation of one of v12's slots, so those two share
// a length the same way.
const V11_BYTES = V10_BYTES;
const V12_PHYSICAL_TOM_PARAM_CAPACITY = 18;
const V12_BYTES =
  V3_BYTES +
  V12_PHYSICAL_TOM_PARAM_CAPACITY +
  V7_EXTRA_BYTES +
  1 +
  V12_PHYSICAL_TOM_PARAM_CAPACITY;
const V13_BYTES =
  V3_BYTES +
  PHYSICAL_TOM_PARAM_CAPACITY +
  V7_EXTRA_BYTES +
  1 +
  PHYSICAL_TOM_PARAM_CAPACITY;

// V14 is the first canonical EngineState record. Unlike v1-v13, every field
// is engine-major and scalar values carry their engine semantics rather than a
// UI knob position. The fixed-width layout is:
//
//   byte 0       version
//   bytes 1..2   tempo BPM, uint16 little-endian
//   byte 3       step count, uint8
//   bytes 4..7   swing (normalized over 0..0.5), reverb, probability, humanize
//   bytes 8..35  pattern, four 2-bit cells per byte, engine-major
//   bytes 36..49 volume/decay pairs for engine tracks 0..6
//   byte 50      mute bitset, bit = engine track
//   bytes 51..92 voice parameter rows, engine-major, padded to capacity
//   byte 93      physical-model bitset: bit 0 = Tom (track 3), bit 1 = Tom 2 (5)
//   bytes 94..   physical banks for tracks 3 then 5
const V14_SCALAR_BYTES = 1 + 2 + 1 + 4;
const V14_PATTERN_BYTES = PATTERN_SIZE / 4;
const V14_MIXER_BYTES = TRACK_COUNT * 2 + 1;
const V14_VOICE_PARAM_BYTES = TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V14_TOM_BYTES = 1 + 2 * PHYSICAL_TOM_PARAM_CAPACITY;
const V14_BYTES =
  V14_SCALAR_BYTES +
  V14_PATTERN_BYTES +
  V14_MIXER_BYTES +
  V14_VOICE_PARAM_BYTES +
  V14_TOM_BYTES;

// V15 is a strict append to the complete v14 record. Keeping the old record as
// an immutable prefix means old offsets remain useful documentation and, more
// importantly, later features cannot accidentally retune an existing field.
//
//   bytes V14_BYTES..+111       per-cell velocity refinement, engine-major uint8
//   next 112 bytes              per-cell probability, engine-major uint8
//   next 56 bytes               two 4-bit condition codes per byte, low first
//   next 7 bytes                per-track lengths, engine-major uint8
//   final byte                  flags; bit 0 = fill mode, bits 1..7 reserved
//
// Four bits leave codes 7..15 available for future conditions without moving
// the track-length offset. Unknown codes and non-zero reserved bits are rejected
// until a version explicitly assigns them semantics.
const V15_CELL_VELOCITY_BYTES = PATTERN_SIZE;
const V15_CELL_PROBABILITY_BYTES = PATTERN_SIZE;
const V15_CELL_CONDITION_BYTES = PATTERN_SIZE / 2;
const V15_TRACK_LENGTH_BYTES = TRACK_COUNT;
const V15_FLAG_BYTES = 1;
const V15_CELL_VELOCITY_OFFSET = V14_BYTES;
const V15_CELL_PROBABILITY_OFFSET =
  V15_CELL_VELOCITY_OFFSET + V15_CELL_VELOCITY_BYTES;
const V15_CELL_CONDITION_OFFSET =
  V15_CELL_PROBABILITY_OFFSET + V15_CELL_PROBABILITY_BYTES;
const V15_TRACK_LENGTH_OFFSET =
  V15_CELL_CONDITION_OFFSET + V15_CELL_CONDITION_BYTES;
const V15_FLAGS_OFFSET = V15_TRACK_LENGTH_OFFSET + V15_TRACK_LENGTH_BYTES;
const V15_BYTES = V15_FLAGS_OFFSET + V15_FLAG_BYTES;

// V16 preserves the complete v15 record as Bank A, then appends the per-cell
// humanize multiplier that v15 did not have. Banks B-D follow as complete
// rhythm blocks; global sound/mixer state remains shared by all four banks.
// The final fixed-width chain record stores up to sixteen 2-bit bank IDs.
const V16_CELL_HUMANIZE_BYTES = PATTERN_SIZE;
const V16_BANK_BYTES =
  1 + // step count
  PATTERN_SIZE + // velocity
  PATTERN_SIZE + // probability
  PATTERN_SIZE + // humanize
  PATTERN_SIZE / 2 + // packed trigger conditions
  TRACK_COUNT; // track lengths
const V16_EXTRA_BANK_COUNT = PATTERN_BANK_COUNT - 1;
const V16_CHAIN_ENTRY_BYTES = MAX_CHAIN_LENGTH / 4;
const V16_BANK_A_HUMANIZE_OFFSET = V15_BYTES;
const V16_EXTRA_BANKS_OFFSET =
  V16_BANK_A_HUMANIZE_OFFSET + V16_CELL_HUMANIZE_BYTES;
const V16_STANDALONE_BANK_OFFSET =
  V16_EXTRA_BANKS_OFFSET + V16_EXTRA_BANK_COUNT * V16_BANK_BYTES;
const V16_CHAIN_FLAGS_OFFSET = V16_STANDALONE_BANK_OFFSET + 1;
const V16_CHAIN_LENGTH_OFFSET = V16_CHAIN_FLAGS_OFFSET + 1;
const V16_CHAIN_ENTRIES_OFFSET = V16_CHAIN_LENGTH_OFFSET + 1;
const V16_BYTES = V16_CHAIN_ENTRIES_OFFSET + V16_CHAIN_ENTRY_BYTES;
// V17 appends four 2-bit repeat-count codes (stored as count-1) per byte for
// every bank. The complete v16 record remains an immutable migration prefix.
const V17_CELL_REPEAT_BYTES = (PATTERN_BANK_COUNT * PATTERN_SIZE) / 4;
const V17_BYTES = V16_BYTES + V17_CELL_REPEAT_BYTES;
// bit 0 = metronome enabled; bits 1..2 = count-in bars; bits 3..7 reserved.
const V18_PERFORMANCE_BYTES = 1;
const V18_BYTES = V17_BYTES + V18_PERFORMANCE_BYTES;
const MAX_TRIGGER_CONDITION = TRIGGER_CONDITION.notPreviousFired;

// migrateStrikeRadius moves the *exact* shipped strike-radius detent onto the
// current default, twice over, and leaves every edited position alone.
//
// The two rules stay separately gated. v4/v5 shipped a peripheral 45% hit; v6
// corrected that to a near-central 0.12, which turned out to be the other
// extreme — a centre hit excites the axisymmetric modes and almost nothing else
// — and v11 moves it to 0.30. Merging the gates would overwrite a v6–v10 blob
// that a user had deliberately dragged back to 0.45.
//
// One accepted false positive: a v4/v5 blob edited to exactly 0.1255 is treated
// as the shipped detent. There is no way to tell those apart from one byte.
function migrateStrikeRadius(version: number, bank: number[]): void {
  const shipped = requiredAt(
    PHYSICAL_TOM_PARAMS,
    PHYSICAL_STRIKE_RADIUS_INDEX,
  ).default;
  if (
    version < 6 &&
    bank[PHYSICAL_STRIKE_RADIUS_INDEX] === OLD_PHYSICAL_STRIKE_RADIUS_DEFAULT
  ) {
    bank[PHYSICAL_STRIKE_RADIUS_INDEX] = shipped;
  }
  if (
    version < 11 &&
    bank[PHYSICAL_STRIKE_RADIUS_INDEX] ===
      CENTRAL_PHYSICAL_STRIKE_RADIUS_DEFAULT
  ) {
    bank[PHYSICAL_STRIKE_RADIUS_INDEX] = shipped;
  }
}

// physicalBankWidth is a table rather than a "below the current version" test on
// purpose. The old form read every earlier version at the v5 width, which is
// correct only until a bump makes the previous version wider than that — and then
// it misreads the bank and desynchronizes the offset of everything after it: the
// extra tracks, the mute mask, the pattern and the whole Tom 2 record.
function physicalBankWidth(version: number): number {
  if (version === 4) return V4_PHYSICAL_TOM_PARAM_CAPACITY;
  if (version <= 9) return V5_PHYSICAL_TOM_PARAM_CAPACITY;
  if (version <= 11) return V10_PHYSICAL_TOM_PARAM_CAPACITY;
  if (version <= 13) return V12_PHYSICAL_TOM_PARAM_CAPACITY;

  return PHYSICAL_TOM_PARAM_CAPACITY;
}

// migrateAttackLevel rescales the stored attack level onto its narrowed range.
//
// v12 mapped the slot linearly onto 0–0.3 with 0.1 shipped. The layer became
// three summed bands in v13, which is about three times as loud for the same
// number, so the useful range narrowed to 0–0.15 with 0.05 shipped. A stored
// position therefore has to double to keep meaning the same level.
//
// The untouched detent is handled first and separately, exactly as
// migrateStrikeRadius does: a bank still sitting on v12's default gets v13's
// default rather than v12's level, because the refit *is* the new default. That
// default is v13's own, not today's: migrateToAlgoTom030 runs next and expects a
// v13 position.
function migrateAttackLevel(version: number, bank: number[]): void {
  if (version >= 13 || bank.length <= PHYSICAL_ATTACK_LEVEL_INDEX) return;

  const stored = bank[PHYSICAL_ATTACK_LEVEL_INDEX];
  if (stored === undefined) return;
  if (stored === OLD_PHYSICAL_ATTACK_LEVEL_DEFAULT) {
    bank[PHYSICAL_ATTACK_LEVEL_INDEX] = V13_PHYSICAL_ATTACK_LEVEL_DEFAULT;

    return;
  }

  bank[PHYSICAL_ATTACK_LEVEL_INDEX] = Math.min(1, stored * 2);
}

// migrateToAlgoTom030 carries a v4–v18 bank over to algo-tom v0.3.0.
//
// The microphone's place keeps its range, so an edited position keeps its meaning
// and only the untouched detent moves, as in migrateStrikeRadius.
//
// The attack layer was fitted anew: 0.008 of 0–0.04 now does what 0.05 of 0–0.15
// did. Scaling every position by 0.6 maps the old default onto the new one and
// keeps an edited level as far above or below it as it was.
//
// The two tensions are left alone. Their ranges grew to make up for the air the
// heads now carry, which holds the pitch of a stored tuning to about half a
// semitone near the default size. The smallest drums sound up to 1.4 semitones
// higher and the largest up to 1.3 lower.
function migrateToAlgoTom030(
  version: number,
  bank: number[] | Float32Array,
): void {
  if (version >= 19) return;

  const pickupRadius = bank[PHYSICAL_PICKUP_RADIUS_INDEX];
  if (
    pickupRadius !== undefined &&
    toByte(pickupRadius) === OLD_PHYSICAL_PICKUP_RADIUS_BYTE
  ) {
    bank[PHYSICAL_PICKUP_RADIUS_INDEX] = requiredAt(
      PHYSICAL_TOM_PARAMS,
      PHYSICAL_PICKUP_RADIUS_INDEX,
    ).default;
  }

  // Absent before v12, where the caller fills in today's default.
  const attackLevel = bank[PHYSICAL_ATTACK_LEVEL_INDEX];
  if (attackLevel !== undefined) {
    bank[PHYSICAL_ATTACK_LEVEL_INDEX] = attackLevel * 0.6;
  }
}

const PHYSICAL_PICKUP_RADIUS_INDEX = 10;
// The shipped position up to v18: 0.32 on a 0–0.95 linear range.
const OLD_PHYSICAL_PICKUP_RADIUS_BYTE = Math.round((0.32 / 0.95) * 255);

const PHYSICAL_ATTACK_LEVEL_INDEX = 16;
// The position v13–v18 shipped: 0.05 on a 0–0.15 linear range.
const V13_PHYSICAL_ATTACK_LEVEL_DEFAULT = 0.05 / 0.15;
// v12's shipped position: 0.1 on a 0–0.3 linear range, as one byte.
const OLD_PHYSICAL_ATTACK_LEVEL_DEFAULT = Math.round((0.1 / 0.3) * 255) / 255;

const PHYSICAL_STRIKE_RADIUS_INDEX = 4;
const OLD_PHYSICAL_STRIKE_RADIUS_DEFAULT =
  Math.round((0.45 / 0.95) * 255) / 255;
// The v6–v10 shipped detent, corrected again by v11. Encoded exactly as
// toByte(0.12 / 0.95) so only the untouched default matches it.
const CENTRAL_PHYSICAL_STRIKE_RADIUS_DEFAULT =
  Math.round((0.12 / 0.95) * 255) / 255;

// Names the storage slot, not the blob version — it never tracked
// FORMAT_VERSION, and the decoder is version-tolerant. Bumping it would orphan
// every pattern users have saved, which is exactly what v2 avoids.
export const STORAGE_KEY = "algo-drum.state.v1";

// Internal representation of a v1-v13 record before its historical UI
// coordinates are migrated into the canonical EngineState.
interface LegacyState {
  pattern: number[]; // flat, engine-major velocities, length PATTERN_SIZE
  steps: number;
  tempo: number;
  swing: number;
  reverb: number;
  prob: number;
  humanize: number;
  volumes: number[]; // visual row order, length TRACK_COUNT
  decays: number[]; // visual row order, length TRACK_COUNT
  muted: boolean[]; // visual row order, length TRACK_COUNT
  // Per-voice synthesis parameters, engine-major, TRACK_COUNT rows of
  // VOICE_PARAM_CAPACITY normalized positions. Absent from v1 blobs — callers
  // fall back to the per-voice defaults in engine/voiceParams.ts.
  voiceParams?: number[][];
  // Absent from v1/v2 blobs, which always used the procedural Tom.
  tomModel?: TomModel;
  // Absent from v1/v2/v3 blobs. The call site supplies generated defaults.
  physicalTomParams?: number[];
  // Absent before v9; Tom 2 used its procedural model and fresh defaults.
  tom2Model?: TomModel;
  physicalTom2Params?: number[];
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function toByte(v: number): number {
  return Math.round(clamp01(v) * 255);
}

function fromByte(b: number | undefined): number {
  return (b ?? 0) / 255;
}

function requiredAt<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined) {
    throw new RangeError(`Missing value at index ${index}`);
  }
  return value;
}

function velToCode(v: number): number {
  if (v >= VEL_ACCENT) return 2;
  return v > VEL_OFF ? 1 : 0;
}

function codeToVel(code: number): number {
  if (code === 2) return VEL_ACCENT;
  return code === 1 ? VEL_NORMAL : VEL_OFF;
}

// Persisted mixer values are split between the original five visual rows
// (Cymbal, Tom, HiHat, Snare, Bass) and the two appended engine tracks. These
// mappings keep that byte layout independent from later UI reordering.
const LEGACY_VISUAL_TO_CURRENT = [0, 3, 4, 5, 6] as const;
const ENGINE_TO_VISUAL = [6, 5, 4, 3, 0, 2, 1] as const;

function visualIndexForEngineTrack(track: number): number {
  return ENGINE_TO_VISUAL[track] ?? -1;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64UrlToBytes(text: string): Uint8Array | null {
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    // Restore the "=" padding stripped by encoding — not every atob
    // implementation accepts unpadded input.
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

// encodeState serializes the canonical engine-owned state into v19, whose bytes
// are laid out like v18's.
export function encodeState(state: EngineState): string {
  const bytes = new Uint8Array(V18_BYTES);
  let offset = 0;
  const bankA = state.banks[0];

  bytes[offset++] = FORMAT_VERSION;
  const tempo = Math.round(
    Math.min(
      300,
      Math.max(30, Number.isFinite(state.tempoBpm) ? state.tempoBpm : 30),
    ),
  );
  bytes[offset++] = tempo & 0xff;
  bytes[offset++] = tempo >>> 8;
  const stepCount = Number.isFinite(bankA.stepCount)
    ? Math.round(bankA.stepCount)
    : 1;
  const encodedStepCount = Math.min(STEP_CAPACITY, Math.max(1, stepCount));
  bytes[offset++] = encodedStepCount;
  bytes[offset++] = toByte(state.swing / 0.5);
  bytes[offset++] = toByte(state.reverb);
  bytes[offset++] = toByte(state.probability);
  bytes[offset++] = toByte(state.humanize);

  // Pack four 2-bit cell codes into each pattern byte.
  for (let i = 0; i < V14_PATTERN_BYTES; i++) {
    let packed = 0;
    for (let j = 0; j < 4; j++) {
      const code = velToCode(bankA.pattern[i * 4 + j] ?? VEL_OFF);
      packed |= code << (j * 2);
    }
    bytes[offset++] = packed;
  }

  let muteMask = 0;
  for (let track = 0; track < TRACK_COUNT; track++) {
    const trackState = state.tracks[track];
    bytes[offset++] = toByte(trackState?.volume ?? 0);
    bytes[offset++] = toByte(trackState?.decay ?? 0);
    if (trackState?.muted) muteMask |= 1 << track;
  }
  bytes[offset++] = muteMask;

  // Rows are padded and truncated to the generated capacity so the record
  // stays fixed width when voices expose different parameter counts.
  for (let track = 0; track < TRACK_COUNT; track++) {
    for (let i = 0; i < VOICE_PARAM_CAPACITY; i++) {
      bytes[offset++] = toByte(state.tracks[track]?.voiceParams[i] ?? 0);
    }
  }

  const tom = state.tracks[3];
  const tom2 = state.tracks[5];
  let modelMask = 0;
  if (tom.tom.model === "physical") modelMask |= 1;
  if (tom2.tom.model === "physical") modelMask |= 2;
  bytes[offset++] = modelMask;

  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY; i++) {
    bytes[offset++] = toByte(tom.tom.physicalParams[i] ?? 0);
  }
  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY; i++) {
    bytes[offset++] = toByte(tom2.tom.physicalParams[i] ?? 0);
  }

  // The v14 record above is frozen. All Phase-5 semantics begin here.
  // V15's byte-precision velocity grid overrides the coarse 2-bit v14 pattern
  // on decode, while the old prefix keeps v14 readers and offsets coherent.
  for (let i = 0; i < PATTERN_SIZE; i++) {
    bytes[offset++] = toByte(bankA.pattern[i] ?? VEL_OFF);
  }

  for (let i = 0; i < PATTERN_SIZE; i++) {
    bytes[offset++] = toByte(bankA.cellProbabilities[i] ?? 1);
  }

  for (let i = 0; i < PATTERN_SIZE; i += 2) {
    const low = conditionCode(bankA.cellConditions[i]);
    const high = conditionCode(bankA.cellConditions[i + 1]);
    bytes[offset++] = low | (high << 4);
  }

  for (let track = 0; track < TRACK_COUNT; track++) {
    bytes[offset++] = trackLength(bankA.trackLengths[track], encodedStepCount);
  }
  bytes[offset++] = state.fillMode ? 1 : 0;

  for (let i = 0; i < PATTERN_SIZE; i++) {
    bytes[offset++] = toByte(bankA.cellHumanize[i] ?? 1);
  }

  for (let bank = 1; bank < PATTERN_BANK_COUNT; bank++) {
    offset = writePatternBank(bytes, offset, requiredAt(state.banks, bank));
  }

  bytes[offset++] = validBankIndex(state.standaloneBank);
  bytes[offset++] = state.chainEnabled ? 1 : 0;
  const chainLength = Math.min(
    MAX_CHAIN_LENGTH,
    Math.max(1, state.chain.length || 1),
  );
  bytes[offset++] = chainLength;
  for (let index = 0; index < chainLength; index++) {
    const bank = validBankIndex(state.chain[index] ?? 0);
    const packedOffset = offset + Math.floor(index / 4);
    bytes[packedOffset] =
      (bytes[packedOffset] ?? 0) | (bank << ((index % 4) * 2));
  }

  offset = V16_BYTES;
  for (const bank of state.banks) {
    for (let index = 0; index < PATTERN_SIZE; index += 4) {
      let packed = 0;
      for (let lane = 0; lane < 4; lane++) {
        packed |= repeatCode(bank.cellRepeats[index + lane]) << (lane * 2);
      }
      bytes[offset++] = packed;
    }
  }

  const rawCountIn = Number.isFinite(state.countInBars)
    ? Math.round(state.countInBars)
    : 0;
  const countInBars = Math.min(2, Math.max(0, rawCountIn));
  bytes[offset] = (state.metronomeEnabled ? 1 : 0) | (countInBars << 1);

  return bytesToBase64Url(bytes);
}

function writePatternBank(
  bytes: Uint8Array,
  start: number,
  bank: PatternBankState,
): number {
  let offset = start;
  const rawStepCount = Number.isFinite(bank.stepCount)
    ? Math.round(bank.stepCount)
    : 1;
  const stepCount = Math.min(STEP_CAPACITY, Math.max(1, rawStepCount));
  bytes[offset++] = stepCount;

  for (let i = 0; i < PATTERN_SIZE; i++)
    bytes[offset++] = toByte(bank.pattern[i] ?? VEL_OFF);
  for (let i = 0; i < PATTERN_SIZE; i++)
    bytes[offset++] = toByte(bank.cellProbabilities[i] ?? 1);
  for (let i = 0; i < PATTERN_SIZE; i++)
    bytes[offset++] = toByte(bank.cellHumanize[i] ?? 1);
  for (let i = 0; i < PATTERN_SIZE; i += 2) {
    const low = conditionCode(bank.cellConditions[i]);
    const high = conditionCode(bank.cellConditions[i + 1]);
    bytes[offset++] = low | (high << 4);
  }
  for (let track = 0; track < TRACK_COUNT; track++) {
    bytes[offset++] = trackLength(bank.trackLengths[track], stepCount);
  }

  return offset;
}

function validBankIndex(value: number | undefined): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value >= PATTERN_BANK_COUNT
  ) {
    return 0;
  }
  return value;
}

function conditionCode(value: number | undefined): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_TRIGGER_CONDITION
  ) {
    return 0;
  }
  return value;
}

function repeatCode(value: number | undefined): number {
  const finite =
    typeof value === "number" && Number.isFinite(value) ? value : 1;
  const repeats = Math.min(4, Math.max(1, Math.round(finite)));
  return repeats - 1;
}

function trackLength(value: number | undefined, fallback: number): number {
  const finite =
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(STEP_CAPACITY, Math.max(1, Math.round(finite)));
}

// decodeState parses any supported blob into the canonical EngineState,
// returning null on a version/length/garbage mismatch.
export function decodeState(text: string): EngineState | null {
  const bytes = base64UrlToBytes(text);
  if (!bytes || bytes.length === 0) return null;

  if (bytes[0] === FORMAT_VERSION || bytes[0] === 18) return decodeV18(bytes);
  if (bytes[0] === 17) return decodeV17(bytes);
  if (bytes[0] === 16) return decodeV16(bytes);
  if (bytes[0] === 15) return decodeV15(bytes);
  if (bytes[0] === 14) return decodeV14(bytes);

  const legacy = decodeLegacyState(bytes);
  return legacy ? canonicalizeLegacy(legacy) : null;
}

function decodeV18(bytes: Uint8Array): EngineState | null {
  if (bytes.length !== V18_BYTES) return null;

  const state = decodeV17(bytes.subarray(0, V17_BYTES));
  if (!state) return null;

  const settings = requiredAt(bytes, V17_BYTES);
  if ((settings & 0b1111_1000) !== 0) return null;

  const countInBars = (settings >>> 1) & 0b11;
  if (countInBars > 2) return null;

  state.metronomeEnabled = (settings & 1) !== 0;
  state.countInBars = countInBars;

  return state;
}

function decodeV17(bytes: Uint8Array): EngineState | null {
  if (bytes.length !== V17_BYTES) return null;

  const state = decodeV16(bytes.subarray(0, V16_BYTES));
  if (!state) return null;

  let offset = V16_BYTES;
  for (const bank of state.banks) {
    for (let index = 0; index < PATTERN_SIZE; index += 4) {
      const packed = requiredAt(bytes, offset++);
      for (let lane = 0; lane < 4; lane++) {
        bank.cellRepeats[index + lane] = ((packed >>> (lane * 2)) & 0b11) + 1;
      }
    }
  }

  return state;
}

function decodeV16(bytes: Uint8Array): EngineState | null {
  if (bytes.length !== V16_BYTES) return null;

  const state = decodeV15(bytes.subarray(0, V15_BYTES));
  if (!state) return null;

  let offset = V16_BANK_A_HUMANIZE_OFFSET;
  const bankA = state.banks[0];
  for (let i = 0; i < PATTERN_SIZE; i++) {
    bankA.cellHumanize[i] = fromByte(bytes[offset++]);
  }

  for (let bank = 1; bank < PATTERN_BANK_COUNT; bank++) {
    const next = readPatternBank(bytes, offset);
    if (!next) return null;
    state.banks[bank] = next.bank;
    offset = next.offset;
  }

  const standaloneBank = requiredAt(bytes, offset++);
  if (standaloneBank >= PATTERN_BANK_COUNT) return null;
  state.standaloneBank = standaloneBank;

  const flags = requiredAt(bytes, offset++);
  if ((flags & ~1) !== 0) return null;
  state.chainEnabled = (flags & 1) !== 0;

  const chainLength = requiredAt(bytes, offset++);
  if (chainLength < 1 || chainLength > MAX_CHAIN_LENGTH) return null;

  const chain = new Uint8Array(chainLength);
  for (let index = 0; index < MAX_CHAIN_LENGTH; index++) {
    const packed = requiredAt(bytes, offset + Math.floor(index / 4));
    const bank = (packed >>> ((index % 4) * 2)) & 0b11;
    if (index < chainLength) chain[index] = bank;
    else if (bank !== 0) return null;
  }
  state.chain = chain;

  return state;
}

function readPatternBank(
  bytes: Uint8Array,
  start: number,
): { bank: PatternBankState; offset: number } | null {
  let offset = start;
  const stepCount = requiredAt(bytes, offset++);
  if (stepCount < 1 || stepCount > STEP_CAPACITY) return null;

  const bank: PatternBankState = {
    stepCount,
    pattern: new Float32Array(PATTERN_SIZE),
    cellProbabilities: new Float32Array(PATTERN_SIZE),
    cellHumanize: new Float32Array(PATTERN_SIZE),
    cellConditions: new Uint8Array(PATTERN_SIZE),
    cellRepeats: new Uint8Array(PATTERN_SIZE).fill(1),
    trackLengths: new Uint8Array(TRACK_COUNT),
  };
  for (let i = 0; i < PATTERN_SIZE; i++)
    bank.pattern[i] = fromByte(bytes[offset++]);
  for (let i = 0; i < PATTERN_SIZE; i++)
    bank.cellProbabilities[i] = fromByte(bytes[offset++]);
  for (let i = 0; i < PATTERN_SIZE; i++)
    bank.cellHumanize[i] = fromByte(bytes[offset++]);
  for (let i = 0; i < PATTERN_SIZE; i += 2) {
    const packed = requiredAt(bytes, offset++);
    const low = packed & 0x0f;
    const high = packed >>> 4;
    if (low > MAX_TRIGGER_CONDITION || high > MAX_TRIGGER_CONDITION)
      return null;
    bank.cellConditions[i] = low;
    bank.cellConditions[i + 1] = high;
  }
  for (let track = 0; track < TRACK_COUNT; track++) {
    const length = requiredAt(bytes, offset++);
    if (length < 1 || length > STEP_CAPACITY) return null;
    bank.trackLengths[track] = length;
  }

  return { bank, offset };
}

function decodeV15(bytes: Uint8Array): EngineState | null {
  if (bytes.length !== V15_BYTES) return null;

  // decodeV14 reads the version byte only to migrate the Tom banks. A view of the
  // immutable v14 prefix therefore gives the new format one canonical core decoder.
  const state = decodeV14(bytes.subarray(0, V14_BYTES));
  if (!state) return null;
  const bank = state.banks[0];

  let offset = V15_CELL_VELOCITY_OFFSET;
  for (let i = 0; i < PATTERN_SIZE; i++) {
    bank.pattern[i] = fromByte(bytes[offset++]);
  }

  for (let i = 0; i < PATTERN_SIZE; i++) {
    bank.cellProbabilities[i] = fromByte(bytes[offset++]);
  }

  for (let i = 0; i < PATTERN_SIZE; i += 2) {
    const packed = requiredAt(bytes, offset++);
    const low = packed & 0x0f;
    const high = packed >>> 4;
    if (low > MAX_TRIGGER_CONDITION || high > MAX_TRIGGER_CONDITION)
      return null;
    bank.cellConditions[i] = low;
    bank.cellConditions[i + 1] = high;
  }

  for (let track = 0; track < TRACK_COUNT; track++) {
    const length = requiredAt(bytes, offset++);
    if (length < 1 || length > STEP_CAPACITY) return null;
    bank.trackLengths[track] = length;
  }

  const flags = requiredAt(bytes, offset);
  if ((flags & ~1) !== 0) return null;
  state.fillMode = (flags & 1) !== 0;

  return state;
}

function decodeV14(bytes: Uint8Array): EngineState | null {
  if (bytes.length !== V14_BYTES) return null;

  let offset = 1;
  const tempoBpm =
    requiredAt(bytes, offset++) | (requiredAt(bytes, offset++) << 8);
  const stepCount = requiredAt(bytes, offset++);
  if (tempoBpm < 30 || tempoBpm > 300 || stepCount < 1 || stepCount > 16)
    return null;

  const state = createDefaultEngineState();
  const bank = state.banks[0];
  state.tempoBpm = tempoBpm;
  bank.stepCount = stepCount;
  // Before v15 every track wrapped at the one global length. Migrating to that
  // value is behavior-preserving even when it differs from the fresh default.
  bank.trackLengths.fill(stepCount);
  state.swing = fromByte(bytes[offset++]) * 0.5;
  state.reverb = fromByte(bytes[offset++]);
  state.probability = fromByte(bytes[offset++]);
  state.humanize = fromByte(bytes[offset++]);

  for (let i = 0; i < V14_PATTERN_BYTES; i++) {
    const packed = requiredAt(bytes, offset++);
    for (let j = 0; j < 4; j++) {
      const code = (packed >> (j * 2)) & 0b11;
      // Code 3 has never represented a velocity. Treat it as corruption
      // rather than silently turning a damaged accent into an off cell.
      if (code === 3) return null;
      bank.pattern[i * 4 + j] = codeToVel(code);
    }
  }

  for (let track = 0; track < TRACK_COUNT; track++) {
    const trackState = requiredAt(state.tracks, track);
    trackState.volume = fromByte(bytes[offset++]);
    trackState.decay = fromByte(bytes[offset++]);
  }

  const muteMask = requiredAt(bytes, offset++);
  if ((muteMask & 0x80) !== 0) return null;
  for (let track = 0; track < TRACK_COUNT; track++) {
    requiredAt(state.tracks, track).muted = (muteMask & (1 << track)) !== 0;
  }

  for (let track = 0; track < TRACK_COUNT; track++) {
    for (let i = 0; i < VOICE_PARAM_CAPACITY; i++) {
      const value = fromByte(bytes[offset++]);
      const voiceParams = requiredAt(state.tracks, track).voiceParams;
      if (i < voiceParams.length) {
        voiceParams[i] = value;
      }
    }
  }

  const modelMask = requiredAt(bytes, offset++);
  if ((modelMask & ~0b11) !== 0) return null;

  const tom = state.tracks[3];
  const tom2 = state.tracks[5];
  tom.tom.model = (modelMask & 1) !== 0 ? "physical" : "procedural";
  tom2.tom.model = (modelMask & 2) !== 0 ? "physical" : "procedural";
  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY; i++) {
    tom.tom.physicalParams[i] = fromByte(bytes[offset++]);
  }
  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY; i++) {
    tom2.tom.physicalParams[i] = fromByte(bytes[offset++]);
  }

  const version = requiredAt(bytes, 0);
  migrateToAlgoTom030(version, tom.tom.physicalParams);
  migrateToAlgoTom030(version, tom2.tom.physicalParams);

  return state;
}

function canonicalizeLegacy(legacy: LegacyState): EngineState {
  const state = createDefaultEngineState();
  const bank = state.banks[0];
  state.tempoBpm = Math.round(60 + clamp01(legacy.tempo) * 140);
  bank.stepCount = Math.round(1 + clamp01(legacy.steps) * 15);
  state.swing = clamp01(legacy.swing) * 0.5;
  state.reverb = clamp01(legacy.reverb);
  state.probability = clamp01(legacy.prob);
  state.humanize = clamp01(legacy.humanize);
  bank.pattern.set(legacy.pattern);
  bank.trackLengths.fill(bank.stepCount);

  for (let track = 0; track < TRACK_COUNT; track++) {
    const visual = visualIndexForEngineTrack(track);
    const trackState = requiredAt(state.tracks, track);
    trackState.volume = requiredAt(legacy.volumes, visual);
    trackState.decay = requiredAt(legacy.decays, visual);
    trackState.muted = requiredAt(legacy.muted, visual);

    const storedParams = legacy.voiceParams?.[track];
    if (storedParams) {
      const params = trackState.voiceParams;
      for (let i = 0; i < Math.min(params.length, storedParams.length); i++) {
        params[i] = requiredAt(storedParams, i);
      }
    }
  }

  const tom = state.tracks[3];
  tom.tom.model = legacy.tomModel ?? "procedural";
  if (legacy.physicalTomParams)
    tom.tom.physicalParams.set(legacy.physicalTomParams);

  const tom2 = state.tracks[5];
  tom2.tom.model = legacy.tom2Model ?? "procedural";
  if (legacy.physicalTom2Params)
    tom2.tom.physicalParams.set(legacy.physicalTom2Params);

  return state;
}

function decodeLegacyState(bytes: Uint8Array): LegacyState | null {
  // The expected length is version-specific: a v1 blob is not a truncated v2
  // blob, and a full-length blob claiming v1 is corrupt rather than v1 with
  // junk appended.
  const version = requiredAt(bytes, 0);
  const expected =
    version === 1
      ? V1_BYTES
      : version === 2
        ? V2_BYTES
        : version === 3
          ? V3_BYTES
          : version === 4
            ? V4_BYTES
            : version === 5 || version === 6
              ? V6_BYTES
              : version === 7 || version === 8
                ? V8_BYTES
                : version === 9
                  ? V9_BYTES
                  : version === 10
                    ? V10_BYTES
                    : version === 11
                      ? V11_BYTES
                      : version === 12
                        ? V12_BYTES
                        : version === 13
                          ? V13_BYTES
                          : -1;
  if (bytes.length !== expected) return null;

  let offset = 1;

  const steps = fromByte(bytes[offset++]);
  const tempo = fromByte(bytes[offset++]);
  const swing = fromByte(bytes[offset++]);
  const reverb = fromByte(bytes[offset++]);
  const prob = fromByte(bytes[offset++]);
  const humanize = fromByte(bytes[offset++]);

  const legacyVolumes: number[] = [];
  for (let i = 0; i < LEGACY_TRACK_COUNT; i++)
    legacyVolumes.push(fromByte(bytes[offset++]));

  const legacyDecays: number[] = [];
  for (let i = 0; i < LEGACY_TRACK_COUNT; i++)
    legacyDecays.push(fromByte(bytes[offset++]));

  const muteMask = requiredAt(bytes, offset++);
  const legacyMuted: boolean[] = [];
  for (let i = 0; i < LEGACY_TRACK_COUNT; i++)
    legacyMuted.push((muteMask & (1 << i)) !== 0);

  const pattern = new Array<number>(PATTERN_SIZE).fill(VEL_OFF);
  for (let i = 0; i < LEGACY_PATTERN_BYTES; i++) {
    const packed = requiredAt(bytes, offset++);
    for (let j = 0; j < 4; j++) {
      pattern[i * 4 + j] = codeToVel((packed >> (j * 2)) & 0b11);
    }
  }

  const volumes = new Array<number>(TRACK_COUNT).fill(0.75);
  const decays = new Array<number>(TRACK_COUNT).fill(0.5);
  const muted = new Array<boolean>(TRACK_COUNT).fill(false);
  for (let i = 0; i < LEGACY_TRACK_COUNT; i++) {
    const visualIndex = requiredAt(LEGACY_VISUAL_TO_CURRENT, i);
    volumes[visualIndex] = requiredAt(legacyVolumes, i);
    decays[visualIndex] = requiredAt(legacyDecays, i);
    muted[visualIndex] = requiredAt(legacyMuted, i);
  }

  const state: LegacyState = {
    pattern,
    steps,
    tempo,
    swing,
    reverb,
    prob,
    humanize,
    volumes,
    decays,
    muted,
  };

  if (version === 1) return state;

  const voiceParams: number[][] = [];
  for (let track = 0; track < LEGACY_TRACK_COUNT; track++) {
    const row: number[] = [];
    for (let i = 0; i < VOICE_PARAM_CAPACITY; i++)
      row.push(fromByte(bytes[offset++]));
    voiceParams.push(row);
  }

  if (version === 2) return { ...state, voiceParams };

  const tomModelCode = requiredAt(bytes, offset++);
  if (tomModelCode > 1) return null;

  const stateWithModel: LegacyState = {
    ...state,
    voiceParams,
    tomModel: tomModelCode === 1 ? "physical" : "procedural",
  };

  if (version === 3) return stateWithModel;

  const physicalTomParams: number[] = [];
  const physicalParamCount = physicalBankWidth(version);
  for (let i = 0; i < physicalParamCount; i++) {
    physicalTomParams.push(fromByte(bytes[offset++]));
  }

  migrateStrikeRadius(version, physicalTomParams);
  migrateAttackLevel(version, physicalTomParams);
  migrateToAlgoTom030(version, physicalTomParams);

  const stateWithPhysical = { ...stateWithModel, physicalTomParams };
  if (version < 7) return stateWithPhysical;

  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    stateWithPhysical.volumes[visualIndexForEngineTrack(track)] = fromByte(
      bytes[offset++],
    );
  }
  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    stateWithPhysical.decays[visualIndexForEngineTrack(track)] = fromByte(
      bytes[offset++],
    );
  }

  const extraMuteMask = requiredAt(bytes, offset++);
  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    stateWithPhysical.muted[visualIndexForEngineTrack(track)] =
      (extraMuteMask & (1 << (track - LEGACY_TRACK_COUNT))) !== 0;
  }

  for (let i = 0; i < EXTRA_PATTERN_BYTES; i++) {
    const packed = requiredAt(bytes, offset++);
    for (let j = 0; j < 4; j++) {
      pattern[LEGACY_PATTERN_SIZE + i * 4 + j] = codeToVel(
        (packed >> (j * 2)) & 0b11,
      );
    }
  }

  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    const row: number[] = [];
    for (let i = 0; i < VOICE_PARAM_CAPACITY; i++)
      row.push(fromByte(bytes[offset++]));
    voiceParams.push(row);
  }

  if (version < 9) return stateWithPhysical;

  const tom2ModelCode = requiredAt(bytes, offset++);
  if (tom2ModelCode > 1) return null;

  // Both banks were widened together, so they share physicalParamCount.
  const physicalTom2Params: number[] = [];
  for (let i = 0; i < physicalParamCount; i++) {
    physicalTom2Params.push(fromByte(bytes[offset++]));
  }

  // Tom 2's bank needs the same correction. The v6 rule above deliberately did
  // not touch it, which was right at the time — this bank did not exist before
  // v9, so it could never hold a pre-v6 detent — but v9 and v10 blobs do carry
  // the 0.12 one, and leaving them alone would strand Tom 2 on a centre hit.
  migrateStrikeRadius(version, physicalTom2Params);
  migrateAttackLevel(version, physicalTom2Params);
  migrateToAlgoTom030(version, physicalTom2Params);

  return {
    ...stateWithPhysical,
    tom2Model: tom2ModelCode === 1 ? "physical" : "procedural",
    physicalTom2Params,
  };
}

// ── localStorage + URL hash glue (fail-soft) ────────────────────────────────

// saveLocal persists state to localStorage; storage errors are swallowed.
export function saveLocal(state: EngineState): void {
  try {
    localStorage.setItem(STORAGE_KEY, encodeState(state));
  } catch {
    // Ignore quota / disabled-storage errors — persistence is best-effort.
  }
}

// loadLocal restores state from localStorage, or null if absent/invalid.
export function loadLocal(): EngineState | null {
  try {
    const text = localStorage.getItem(STORAGE_KEY);
    return text ? decodeState(text) : null;
  } catch {
    return null;
  }
}

// readHash decodes state from the current URL hash (if present and valid).
export function readHash(): EngineState | null {
  const hash = window.location.hash.replace(/^#/, "");
  return hash ? decodeState(hash) : null;
}

// buildShareUrl is the pure share-link constructor. Taking the location as an
// argument keeps URL construction testable and makes it impossible for a
// getter to acquire a hidden history mutation again.
export function buildShareUrl(state: EngineState, currentHref: string): string {
  const url = new URL(currentHref);
  url.hash = encodeState(state);
  return url.toString();
}

// shareUrl returns a link rooted at the current page. It deliberately does
// not mutate the address bar: copying a share link is a read operation.
export function shareUrl(state: EngineState): string {
  return buildShareUrl(state, window.location.href);
}

// replaceAddressBarWithShareUrl is the explicit opt-in mutation for callers
// that intentionally want the share state reflected in browser history. It is
// fail-soft like local persistence: a locked-down History API must not prevent
// the already-built URL from being copied, and the current history state is
// preserved so this module does not erase router/application metadata.
export function replaceAddressBarWithShareUrl(state: EngineState): string {
  const url = shareUrl(state);
  try {
    window.history.replaceState(window.history.state, "", url);
  } catch {
    // Best-effort address-bar update; the returned share URL is still valid.
  }
  return url;
}

// loadInitialState prefers a valid URL hash over localStorage, so shared links
// always win.
export function loadInitialState(): EngineState | null {
  return readHash() ?? loadLocal();
}
