import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CHAIN_LENGTH,
  PATTERN_BANK_COUNT,
  createDefaultEngineState,
  type EngineState,
} from "../engine/engineState";
import {
  PHYSICAL_TOM_PARAM_CAPACITY,
  PHYSICAL_TOM_PARAMS,
  VOICE_PARAM_CAPACITY,
} from "../engine/voiceParams";
import {
  PATTERN_SIZE,
  TRACK_COUNT,
  VEL_ACCENT,
  VEL_NORMAL,
  VEL_OFF,
} from "./pattern";
import {
  buildShareUrl,
  decodeState,
  encodeState,
  replaceAddressBarWithShareUrl,
  shareUrl,
} from "./persistence";

const LEGACY_TRACK_COUNT = 5;
const LEGACY_PATTERN_SIZE = LEGACY_TRACK_COUNT * 16;
const V1_BYTES = 38;
const V2_BYTES = V1_BYTES + LEGACY_TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V3_BYTES = V2_BYTES + 1;
const V4_PHYSICAL_CAPACITY = 13;
const V4_BYTES = V3_BYTES + V4_PHYSICAL_CAPACITY;
const V5_PHYSICAL_CAPACITY = 15;
const V6_BYTES = V3_BYTES + V5_PHYSICAL_CAPACITY;
const EXTRA_TRACK_COUNT = TRACK_COUNT - LEGACY_TRACK_COUNT;
const V7_EXTRA_BYTES =
  EXTRA_TRACK_COUNT * 2 +
  1 +
  (PATTERN_SIZE - LEGACY_PATTERN_SIZE) / 4 +
  EXTRA_TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V8_BYTES = V6_BYTES + V7_EXTRA_BYTES;
const V9_BYTES = V8_BYTES + 1 + V5_PHYSICAL_CAPACITY;
const V10_PHYSICAL_CAPACITY = 16;
const V10_BYTES =
  V3_BYTES + V10_PHYSICAL_CAPACITY + V7_EXTRA_BYTES + 1 + V10_PHYSICAL_CAPACITY;
const V13_BYTES =
  V3_BYTES +
  PHYSICAL_TOM_PARAM_CAPACITY +
  V7_EXTRA_BYTES +
  1 +
  PHYSICAL_TOM_PARAM_CAPACITY;

const V14_PATTERN_OFFSET = 8;
const V14_PATTERN_BYTES = PATTERN_SIZE / 4;
const V14_MIXER_OFFSET = V14_PATTERN_OFFSET + V14_PATTERN_BYTES;
const V14_MUTE_OFFSET = V14_MIXER_OFFSET + TRACK_COUNT * 2;
const V14_VOICE_OFFSET = V14_MUTE_OFFSET + 1;
const V14_MODEL_OFFSET = V14_VOICE_OFFSET + TRACK_COUNT * VOICE_PARAM_CAPACITY;
const V14_PHYSICAL_OFFSET = V14_MODEL_OFFSET + 1;
const V14_BYTES = V14_PHYSICAL_OFFSET + 2 * PHYSICAL_TOM_PARAM_CAPACITY;
const V15_VELOCITY_OFFSET = V14_BYTES;
const V15_PROBABILITY_OFFSET = V15_VELOCITY_OFFSET + PATTERN_SIZE;
const V15_CONDITION_OFFSET = V15_PROBABILITY_OFFSET + PATTERN_SIZE;
const V15_TRACK_LENGTH_OFFSET = V15_CONDITION_OFFSET + PATTERN_SIZE / 2;
const V15_FLAGS_OFFSET = V15_TRACK_LENGTH_OFFSET + TRACK_COUNT;
const V15_BYTES = V15_FLAGS_OFFSET + 1;
const V16_HUMANIZE_OFFSET = V15_BYTES;
const V16_BANK_BYTES = 1 + PATTERN_SIZE * 3 + PATTERN_SIZE / 2 + TRACK_COUNT;
const V16_EXTRA_BANKS_OFFSET = V16_HUMANIZE_OFFSET + PATTERN_SIZE;
const V16_STANDALONE_OFFSET =
  V16_EXTRA_BANKS_OFFSET + (PATTERN_BANK_COUNT - 1) * V16_BANK_BYTES;
const V16_CHAIN_FLAGS_OFFSET = V16_STANDALONE_OFFSET + 1;
const V16_CHAIN_LENGTH_OFFSET = V16_CHAIN_FLAGS_OFFSET + 1;
const V16_CHAIN_OFFSET = V16_CHAIN_LENGTH_OFFSET + 1;
const V16_BYTES = V16_CHAIN_OFFSET + MAX_CHAIN_LENGTH / 4;
const V17_REPEATS_OFFSET = V16_BYTES;
const V17_BYTES = V16_BYTES + (PATTERN_BANK_COUNT * PATTERN_SIZE) / 4;
const V18_PERFORMANCE_OFFSET = V17_BYTES;
const V18_BYTES = V17_BYTES + 1;

const LEGACY_VISUAL_TO_CURRENT = [0, 3, 4, 5, 6] as const;
const ENGINE_TO_VISUAL = [6, 5, 4, 3, 0, 2, 1] as const;

const q = (x: number): number => Math.round(x * 255) / 255;

function toBytes(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeState(): EngineState {
  const state = createDefaultEngineState();
  state.tempoBpm = 173;
  state.swing = q(0.4) * 0.5;
  state.reverb = q(0.6);
  state.probability = q(0.85);
  state.humanize = q(0.33);

  for (let bankIndex = 0; bankIndex < PATTERN_BANK_COUNT; bankIndex++) {
    const bank = state.banks[bankIndex]!;
    bank.stepCount = 7 + bankIndex;
    for (let i = 0; i < PATTERN_SIZE; i++) {
      bank.pattern[i] = q(
        [VEL_OFF, VEL_NORMAL, VEL_ACCENT][(i + bankIndex) % 3]!,
      );
      bank.cellProbabilities[i] = q(((i + bankIndex) % 11) / 10);
      bank.cellHumanize[i] = q(((i + bankIndex * 2) % 13) / 12);
      bank.cellConditions[i] = (i + bankIndex) % 7;
      bank.cellRepeats[i] = ((i + bankIndex) % 4) + 1;
    }
    bank.trackLengths.set(
      Array.from({ length: TRACK_COUNT }, (_, track) => 16 - track - bankIndex),
    );
  }
  state.fillMode = true;
  state.metronomeEnabled = true;
  state.countInBars = 2;
  state.standaloneBank = 2;
  state.chainEnabled = true;
  state.chain = Uint8Array.from([0, 1, 1, 3]);

  for (let track = 0; track < TRACK_COUNT; track++) {
    const row = state.tracks[track]!;
    row.volume = q((track + 1) / 9);
    row.decay = q((8 - track) / 10);
    row.muted = track % 3 === 1;
    for (let i = 0; i < row.voiceParams.length; i++) {
      row.voiceParams[i] = q((track * VOICE_PARAM_CAPACITY + i + 1) / 50);
    }
  }

  state.tracks[3].tom.model = "physical";
  state.tracks[5].tom.model = "procedural";
  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY; i++) {
    state.tracks[3].tom.physicalParams[i] = q((i + 1) / 20);
    state.tracks[5].tom.physicalParams[i] = q(
      (PHYSICAL_TOM_PARAM_CAPACITY - i) / 20,
    );
  }

  return state;
}

interface LegacyFixtureState {
  pattern: number[];
  steps: number;
  tempo: number;
  swing: number;
  reverb: number;
  prob: number;
  humanize: number;
  volumes: number[];
  decays: number[];
  muted: boolean[];
  voiceParams: number[][];
  tomModel: "procedural" | "physical";
  physicalTomParams: number[];
  tom2Model: "procedural" | "physical";
  physicalTom2Params: number[];
}

function makeLegacyState(): LegacyFixtureState {
  const pattern = new Array<number>(PATTERN_SIZE).fill(VEL_OFF);
  pattern[0] = VEL_ACCENT;
  pattern[3] = VEL_NORMAL;
  pattern[16] = VEL_NORMAL;
  pattern[PATTERN_SIZE - 1] = VEL_ACCENT;

  return {
    pattern,
    steps: q(0.6),
    tempo: q(0.43),
    swing: q(0.2),
    reverb: q(0.6),
    prob: q(0.85),
    humanize: q(0.33),
    volumes: [q(0.2), q(0.4), q(0.75), q(0.5), q(1), q(0), q(0.9)],
    decays: [q(0.7), q(0.3), q(0.5), q(0.25), q(0.8), q(0.1), q(0.6)],
    muted: [true, false, false, true, false, false, true],
    voiceParams: Array.from({ length: TRACK_COUNT }, (_, track) =>
      Array.from({ length: VOICE_PARAM_CAPACITY }, (_, i) =>
        q((track * VOICE_PARAM_CAPACITY + i + 1) / 50),
      ),
    ),
    tomModel: "physical",
    physicalTomParams: Array.from(
      { length: PHYSICAL_TOM_PARAM_CAPACITY },
      (_, i) => q((i + 1) / 20),
    ),
    tom2Model: "physical",
    physicalTom2Params: Array.from(
      { length: PHYSICAL_TOM_PARAM_CAPACITY },
      (_, i) => q((PHYSICAL_TOM_PARAM_CAPACITY - i) / 20),
    ),
  };
}

function legacyV13Bytes(state: LegacyFixtureState): Uint8Array {
  const bytes = new Uint8Array(V13_BYTES);
  const toByte = (value: number) =>
    Math.round(
      Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)) * 255,
    );
  let offset = 0;
  bytes[offset++] = 13;
  for (const scalar of [
    state.steps,
    state.tempo,
    state.swing,
    state.reverb,
    state.prob,
    state.humanize,
  ]) {
    bytes[offset++] = toByte(scalar);
  }

  for (const visual of LEGACY_VISUAL_TO_CURRENT)
    bytes[offset++] = toByte(state.volumes[visual]!);
  for (const visual of LEGACY_VISUAL_TO_CURRENT)
    bytes[offset++] = toByte(state.decays[visual]!);
  let muteMask = 0;
  for (let i = 0; i < LEGACY_TRACK_COUNT; i++) {
    if (state.muted[LEGACY_VISUAL_TO_CURRENT[i]!]) muteMask |= 1 << i;
  }
  bytes[offset++] = muteMask;

  const packPattern = (start: number, byteCount: number) => {
    for (let i = 0; i < byteCount; i++) {
      let packed = 0;
      for (let j = 0; j < 4; j++) {
        const velocity = state.pattern[start + i * 4 + j] ?? VEL_OFF;
        const code = velocity >= VEL_ACCENT ? 2 : velocity > VEL_OFF ? 1 : 0;
        packed |= code << (j * 2);
      }
      bytes[offset++] = packed;
    }
  };
  packPattern(0, LEGACY_PATTERN_SIZE / 4);

  const writeVoiceRows = (from: number, to: number) => {
    for (let track = from; track < to; track++) {
      for (let i = 0; i < VOICE_PARAM_CAPACITY; i++)
        bytes[offset++] = toByte(state.voiceParams[track]![i]!);
    }
  };
  writeVoiceRows(0, LEGACY_TRACK_COUNT);
  bytes[offset++] = state.tomModel === "physical" ? 1 : 0;
  for (const value of state.physicalTomParams) bytes[offset++] = toByte(value);

  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    bytes[offset++] = toByte(state.volumes[ENGINE_TO_VISUAL[track]!]!);
  }
  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    bytes[offset++] = toByte(state.decays[ENGINE_TO_VISUAL[track]!]!);
  }
  let extraMuteMask = 0;
  for (let track = LEGACY_TRACK_COUNT; track < TRACK_COUNT; track++) {
    if (state.muted[ENGINE_TO_VISUAL[track]!])
      extraMuteMask |= 1 << (track - LEGACY_TRACK_COUNT);
  }
  bytes[offset++] = extraMuteMask;
  packPattern(LEGACY_PATTERN_SIZE, (PATTERN_SIZE - LEGACY_PATTERN_SIZE) / 4);
  writeVoiceRows(LEGACY_TRACK_COUNT, TRACK_COUNT);
  bytes[offset++] = state.tom2Model === "physical" ? 1 : 0;
  for (const value of state.physicalTom2Params) bytes[offset++] = toByte(value);

  expect(offset).toBe(bytes.length);
  return bytes;
}

function bytesAtPhysicalWidth(
  state: LegacyFixtureState,
  width: number,
): Uint8Array {
  const current = legacyV13Bytes(state);
  const dropped = new Set<number>();
  for (let i = 0; i < PHYSICAL_TOM_PARAM_CAPACITY - width; i++) {
    dropped.add(V3_BYTES + PHYSICAL_TOM_PARAM_CAPACITY - 1 - i);
    dropped.add(current.length - 1 - i);
  }
  return current.filter((_, index) => !dropped.has(index));
}

function legacyBlob(state: LegacyFixtureState, version: number): string {
  let bytes: Uint8Array;
  switch (version) {
    case 1:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V1_BYTES,
      );
      break;
    case 2:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V2_BYTES,
      );
      break;
    case 3:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V3_BYTES,
      );
      break;
    case 4:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V4_BYTES,
      );
      break;
    case 5:
    case 6:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V6_BYTES,
      );
      break;
    case 7:
    case 8:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V8_BYTES,
      );
      break;
    case 9:
      bytes = bytesAtPhysicalWidth(state, V5_PHYSICAL_CAPACITY).slice(
        0,
        V9_BYTES,
      );
      break;
    case 10:
    case 11:
      bytes = bytesAtPhysicalWidth(state, V10_PHYSICAL_CAPACITY).slice(
        0,
        V10_BYTES,
      );
      break;
    case 12:
    case 13:
      bytes = legacyV13Bytes(state);
      break;
    default:
      throw new Error(`unsupported fixture version ${version}`);
  }
  bytes[0] = version;
  return toB64Url(bytes);
}

describe("v19 canonical persistence", () => {
  it("roundtrips a representative EngineState", () => {
    const state = makeState();
    expect(decodeState(encodeState(state))).toEqual(state);
  });

  it("has a stable fixed-width engine-major layout", () => {
    const state = makeState();
    const bytes = toBytes(encodeState(state));

    expect(bytes).toHaveLength(V18_BYTES);
    expect(bytes[0]).toBe(19);
    expect(bytes[1]! | (bytes[2]! << 8)).toBe(state.tempoBpm);
    expect(bytes[3]).toBe(state.banks[0].stepCount);
    expect(bytes[V14_MIXER_OFFSET]).toBe(
      Math.round(state.tracks[0].volume * 255),
    );
    expect(bytes[V14_MIXER_OFFSET + 2]).toBe(
      Math.round(state.tracks[1].volume * 255),
    );
    expect(bytes[V14_MUTE_OFFSET]).toBe(0b0010010);
    expect(bytes[V14_VOICE_OFFSET]).toBe(
      Math.round(state.tracks[0].voiceParams[0]! * 255),
    );
    expect(bytes[V14_VOICE_OFFSET + VOICE_PARAM_CAPACITY]).toBe(
      Math.round(state.tracks[1].voiceParams[0]! * 255),
    );
    expect(bytes[V14_MODEL_OFFSET]).toBe(0b01);
    expect(bytes[V14_PHYSICAL_OFFSET]).toBe(
      Math.round(state.tracks[3].tom.physicalParams[0]! * 255),
    );
    expect(bytes[V15_VELOCITY_OFFSET + 1]).toBe(
      Math.round(state.banks[0].pattern[1]! * 255),
    );
    expect(bytes[V15_PROBABILITY_OFFSET + 10]).toBe(255);
    expect(bytes[V15_CONDITION_OFFSET]).toBe(0x10);
    expect(bytes[V15_CONDITION_OFFSET + 3]).toBe(0x06);
    expect(
      Array.from(
        bytes.slice(V15_TRACK_LENGTH_OFFSET, V15_TRACK_LENGTH_OFFSET + 7),
      ),
    ).toEqual([16, 15, 14, 13, 12, 11, 10]);
    expect(bytes[V15_FLAGS_OFFSET]).toBe(1);
    expect(bytes[V16_HUMANIZE_OFFSET + 1]).toBe(
      Math.round(state.banks[0].cellHumanize[1]! * 255),
    );
    expect(bytes[V16_EXTRA_BANKS_OFFSET]).toBe(state.banks[1].stepCount);
    expect(bytes[V16_STANDALONE_OFFSET]).toBe(2);
    expect(bytes[V16_CHAIN_FLAGS_OFFSET]).toBe(1);
    expect(bytes[V16_CHAIN_LENGTH_OFFSET]).toBe(4);
    expect(bytes[V16_CHAIN_OFFSET]).toBe(0b11_01_01_00);
    expect(bytes[V17_REPEATS_OFFSET]).toBe(0b11_10_01_00);
    expect(bytes[V18_PERFORMANCE_OFFSET]).toBe(0b101);
  });

  it("stores BPM and step count semantically and exactly", () => {
    for (const [tempoBpm, stepCount] of [
      [30, 1],
      [137, 7],
      [300, 16],
    ] as const) {
      const state = makeState();
      state.tempoBpm = tempoBpm;
      state.banks[0].stepCount = stepCount;
      const decoded = decodeState(encodeState(state));
      expect(decoded?.tempoBpm).toBe(tempoBpm);
      expect(decoded?.banks[0].stepCount).toBe(stepCount);
    }
  });

  it("roundtrips continuous cell velocities at byte precision", () => {
    const state = makeState();
    state.banks[0].pattern.set([0.23, 0.51, 0.88]);

    const decoded = decodeState(encodeState(state))!;
    expect(decoded.banks[0].pattern[0]).toBeCloseTo(q(0.23), 6);
    expect(decoded.banks[0].pattern[1]).toBeCloseTo(q(0.51), 6);
    expect(decoded.banks[0].pattern[2]).toBeCloseTo(q(0.88), 6);
  });

  it("quantizes, clamps, and sanitizes normalized fields", () => {
    const state = makeState();
    state.swing = Infinity;
    state.reverb = -1;
    state.probability = 2;
    state.humanize = NaN;
    state.tracks[0].voiceParams.set([NaN, -1, 2]);
    state.banks[0].cellProbabilities.set([NaN, -1, 2]);
    state.banks[0].cellHumanize.set([NaN, -1, 2]);
    state.banks[0].cellConditions.set([255, 6]);
    state.banks[0].trackLengths.set([0, 255]);

    const decoded = decodeState(encodeState(state));
    expect(decoded?.swing).toBe(0);
    expect(decoded?.reverb).toBe(0);
    expect(decoded?.probability).toBe(1);
    expect(decoded?.humanize).toBe(0);
    expect(Array.from(decoded!.tracks[0].voiceParams.slice(0, 3))).toEqual([
      0, 0, 1,
    ]);
    expect(Array.from(decoded!.banks[0].cellProbabilities.slice(0, 3))).toEqual(
      [0, 0, 1],
    );
    expect(Array.from(decoded!.banks[0].cellHumanize.slice(0, 3))).toEqual([
      0, 0, 1,
    ]);
    expect(Array.from(decoded!.banks[0].cellConditions.slice(0, 2))).toEqual([
      0, 6,
    ]);
    expect(Array.from(decoded!.banks[0].trackLengths.slice(0, 2))).toEqual([
      1, 16,
    ]);
  });

  it("emits URL-safe base64 and is a stable fixed point", () => {
    const encoded = encodeState(makeState());
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeState(decodeState(encoded)!)).toBe(encoded);
  });

  it("rejects corrupt reserved codes and invalid semantic fields", () => {
    const pattern = toBytes(encodeState(makeState()));
    pattern[V14_PATTERN_OFFSET] = (pattern[V14_PATTERN_OFFSET] ?? 0) | 0b11;
    expect(decodeState(toB64Url(pattern))).toBeNull();

    const tempo = toBytes(encodeState(makeState()));
    tempo[1] = 0;
    tempo[2] = 0;
    expect(decodeState(toB64Url(tempo))).toBeNull();

    const stepCount = toBytes(encodeState(makeState()));
    stepCount[3] = 0;
    expect(decodeState(toB64Url(stepCount))).toBeNull();

    const model = toBytes(encodeState(makeState()));
    model[V14_MODEL_OFFSET] = 4;
    expect(decodeState(toB64Url(model))).toBeNull();

    const condition = toBytes(encodeState(makeState()));
    condition[V15_CONDITION_OFFSET] = 0x70;
    expect(decodeState(toB64Url(condition))).toBeNull();

    const trackLength = toBytes(encodeState(makeState()));
    trackLength[V15_TRACK_LENGTH_OFFSET] = 0;
    expect(decodeState(toB64Url(trackLength))).toBeNull();

    const flags = toBytes(encodeState(makeState()));
    flags[V15_FLAGS_OFFSET] = 2;
    expect(decodeState(toB64Url(flags))).toBeNull();

    const extraBankStepCount = toBytes(encodeState(makeState()));
    extraBankStepCount[V16_EXTRA_BANKS_OFFSET] = 0;
    expect(decodeState(toB64Url(extraBankStepCount))).toBeNull();

    const extraBankCondition = toBytes(encodeState(makeState()));
    const extraConditionOffset = V16_EXTRA_BANKS_OFFSET + 1 + PATTERN_SIZE * 3;
    extraBankCondition[extraConditionOffset] = 0x70;
    expect(decodeState(toB64Url(extraBankCondition))).toBeNull();

    const standaloneBank = toBytes(encodeState(makeState()));
    standaloneBank[V16_STANDALONE_OFFSET] = PATTERN_BANK_COUNT;
    expect(decodeState(toB64Url(standaloneBank))).toBeNull();

    const chainFlags = toBytes(encodeState(makeState()));
    chainFlags[V16_CHAIN_FLAGS_OFFSET] = 2;
    expect(decodeState(toB64Url(chainFlags))).toBeNull();

    for (const length of [0, MAX_CHAIN_LENGTH + 1]) {
      const chainLength = toBytes(encodeState(makeState()));
      chainLength[V16_CHAIN_LENGTH_OFFSET] = length;
      expect(decodeState(toB64Url(chainLength))).toBeNull();
    }

    const unusedChainEntry = toBytes(encodeState(makeState()));
    unusedChainEntry[V16_CHAIN_OFFSET + 1] = 1;
    expect(decodeState(toB64Url(unusedChainEntry))).toBeNull();
  });

  it("keeps the complete v14 record as an immutable prefix", () => {
    const state = makeState();
    const v16 = toBytes(encodeState(state));
    const v14 = v16.slice(0, V14_BYTES);
    v14[0] = 14;

    const decoded = decodeState(toB64Url(v14))!;
    expect(decoded.tempoBpm).toBe(state.tempoBpm);
    expect(decoded.banks[0].pattern).toEqual(
      Float32Array.from(state.banks[0].pattern, (velocity) =>
        velocity >= VEL_ACCENT
          ? VEL_ACCENT
          : velocity > VEL_OFF
            ? VEL_NORMAL
            : VEL_OFF,
      ),
    );
    // V19 rescales the attack level of every older bank.
    for (const track of [3, 5] as const) {
      const bank = state.tracks[track].tom.physicalParams;
      bank[16] = bank[16]! * 0.6;
    }
    expect(decoded.tracks).toEqual(state.tracks);
    expect(Array.from(decoded.banks[0].cellProbabilities)).toEqual(
      new Array(PATTERN_SIZE).fill(1),
    );
    expect(Array.from(decoded.banks[0].cellHumanize)).toEqual(
      new Array(PATTERN_SIZE).fill(1),
    );
    expect(Array.from(decoded.banks[0].cellConditions)).toEqual(
      new Array(PATTERN_SIZE).fill(0),
    );
    expect(Array.from(decoded.banks[0].trackLengths)).toEqual(
      new Array(TRACK_COUNT).fill(state.banks[0].stepCount),
    );
    expect(decoded.fillMode).toBe(false);
  });

  it("migrates the complete v15 prefix into Bank A", () => {
    const state = makeState();
    const defaults = createDefaultEngineState();
    const v15 = toBytes(encodeState(state)).slice(0, V15_BYTES);
    v15[0] = 15;

    const decoded = decodeState(toB64Url(v15))!;
    expect(decoded.banks[0].stepCount).toBe(state.banks[0].stepCount);
    expect(decoded.banks[0].pattern).toEqual(state.banks[0].pattern);
    expect(decoded.banks[0].cellProbabilities).toEqual(
      state.banks[0].cellProbabilities,
    );
    expect(decoded.banks[0].cellHumanize).toEqual(
      new Float32Array(PATTERN_SIZE).fill(1),
    );
    expect(decoded.banks[0].cellConditions).toEqual(
      state.banks[0].cellConditions,
    );
    expect(decoded.banks[0].trackLengths).toEqual(state.banks[0].trackLengths);
    expect(decoded.banks.slice(1)).toEqual(defaults.banks.slice(1));
    expect(decoded.standaloneBank).toBe(0);
    expect(decoded.chainEnabled).toBe(false);
    expect(decoded.chain).toEqual(Uint8Array.of(0));
  });
});

describe("legacy v1-v13 migration", () => {
  it.each(Array.from({ length: 13 }, (_, index) => index + 1))(
    "decodes v%i into semantic EngineState coordinates",
    (version) => {
      const legacy = makeLegacyState();
      const defaults = createDefaultEngineState();
      const decoded = decodeState(legacyBlob(legacy, version));
      expect(decoded).not.toBeNull();
      expect(decoded?.tempoBpm).toBe(Math.round(60 + legacy.tempo * 140));
      expect(decoded?.banks[0].stepCount).toBe(
        Math.round(1 + legacy.steps * 15),
      );
      expect(decoded?.swing).toBe(legacy.swing * 0.5);
      expect(decoded?.reverb).toBe(legacy.reverb);
      expect(decoded?.probability).toBe(legacy.prob);
      expect(decoded?.humanize).toBe(legacy.humanize);
      expect(Array.from(decoded!.banks[0].cellProbabilities)).toEqual(
        new Array(PATTERN_SIZE).fill(1),
      );
      expect(Array.from(decoded!.banks[0].cellHumanize)).toEqual(
        new Array(PATTERN_SIZE).fill(1),
      );
      expect(Array.from(decoded!.banks[0].cellConditions)).toEqual(
        new Array(PATTERN_SIZE).fill(0),
      );
      expect(Array.from(decoded!.banks[0].trackLengths)).toEqual(
        new Array(TRACK_COUNT).fill(decoded!.banks[0].stepCount),
      );
      expect(decoded!.fillMode).toBe(false);
      expect(decoded!.standaloneBank).toBe(0);
      expect(decoded!.chainEnabled).toBe(false);
      expect(decoded!.chain).toEqual(Uint8Array.of(0));
      expect(decoded!.banks.slice(1)).toEqual(defaults.banks.slice(1));
    },
  );

  it("maps the historical visual mixer rows back to engine tracks", () => {
    const legacy = makeLegacyState();
    const decoded = decodeState(legacyBlob(legacy, 13))!;

    for (let track = 0; track < TRACK_COUNT; track++) {
      const visual = ENGINE_TO_VISUAL[track];
      expect(decoded.tracks[track]!.volume).toBe(legacy.volumes[visual!]);
      expect(decoded.tracks[track]!.decay).toBe(legacy.decays[visual!]);
      expect(decoded.tracks[track]!.muted).toBe(legacy.muted[visual!]);
    }
  });

  it("fills state absent from early versions with canonical defaults", () => {
    const legacy = makeLegacyState();
    const defaults = createDefaultEngineState();
    const v1 = decodeState(legacyBlob(legacy, 1))!;

    expect(Array.from(v1.banks[0].pattern.slice(LEGACY_PATTERN_SIZE))).toEqual(
      new Array(PATTERN_SIZE - LEGACY_PATTERN_SIZE).fill(VEL_OFF),
    );
    for (const track of [5, 6]) {
      expect(v1.tracks[track]).toEqual(defaults.tracks[track]);
    }
    for (let track = 0; track < TRACK_COUNT; track++) {
      expect(v1.tracks[track]!.voiceParams).toEqual(
        defaults.tracks[track]!.voiceParams,
      );
    }
    expect(v1.tracks[3].tom.model).toBe("procedural");
    expect(v1.tracks[5].tom.model).toBe("procedural");
  });

  it("restores engine-major voice rows and both Tom banks", () => {
    const legacy = makeLegacyState();
    const decoded = decodeState(legacyBlob(legacy, 13))!;

    for (let track = 0; track < TRACK_COUNT; track++) {
      const length = decoded.tracks[track]!.voiceParams.length;
      expect(Array.from(decoded.tracks[track]!.voiceParams)).toEqual(
        legacy.voiceParams[track]!.slice(0, length).map(Math.fround),
      );
    }
    expect(decoded.tracks[3].tom.model).toBe("physical");
    expect(decoded.tracks[5].tom.model).toBe("physical");
    // The attack level is the one slot v19 rescales in every older bank.
    const rescaled = (bank: number[]) =>
      bank.map((value, i) => Math.fround(i === 16 ? value * 0.6 : value));
    expect(Array.from(decoded.tracks[3].tom.physicalParams)).toEqual(
      rescaled(legacy.physicalTomParams),
    );
    expect(Array.from(decoded.tracks[5].tom.physicalParams)).toEqual(
      rescaled(legacy.physicalTom2Params),
    );
  });

  it("preserves the two historical strike-radius migrations", () => {
    const legacy = makeLegacyState();
    legacy.physicalTomParams[4] = q(0.45 / 0.95);
    expect(
      decodeState(legacyBlob(legacy, 5))?.tracks[3].tom.physicalParams[4],
    ).toBe(Math.fround(PHYSICAL_TOM_PARAMS[4]!.default));

    legacy.physicalTomParams[4] = q(0.12 / 0.95);
    legacy.physicalTom2Params[4] = q(0.12 / 0.95);
    const v10 = decodeState(legacyBlob(legacy, 10))!;
    expect(v10.tracks[3].tom.physicalParams[4]).toBe(
      Math.fround(PHYSICAL_TOM_PARAMS[4]!.default),
    );
    expect(v10.tracks[5].tom.physicalParams[4]).toBe(
      Math.fround(PHYSICAL_TOM_PARAMS[4]!.default),
    );
  });

  it("rescales v12 attack level in both independent banks", () => {
    const legacy = makeLegacyState();
    const edited = q(0.4);
    legacy.physicalTomParams[16] = edited;
    legacy.physicalTom2Params[16] = edited;
    const decoded = decodeState(legacyBlob(legacy, 12))!;

    // Doubled by v13, then scaled by 0.6 by v19.
    for (const track of [3, 5] as const) {
      expect(decoded.tracks[track].tom.physicalParams[16]).toBeCloseTo(
        edited * 2 * 0.6,
        6,
      );
    }
  });

  it("moves an untouched attack level from v12 to today's default", () => {
    const legacy = makeLegacyState();
    legacy.physicalTomParams[16] = q(0.1 / 0.3);
    const decoded = decodeState(legacyBlob(legacy, 12))!;

    expect(decoded.tracks[3].tom.physicalParams[16]).toBeCloseTo(
      PHYSICAL_TOM_PARAMS[16]!.default,
      6,
    );
  });

  it("does not rescale an attack level the blob never had", () => {
    const decoded = decodeState(legacyBlob(makeLegacyState(), 10))!;

    for (const track of [3, 5] as const) {
      expect(decoded.tracks[track].tom.physicalParams[16]).toBe(
        Math.fround(PHYSICAL_TOM_PARAMS[16]!.default),
      );
    }
  });

  it("upgrades legacy blobs to v19 on re-encode", () => {
    const decoded = decodeState(legacyBlob(makeLegacyState(), 1))!;
    const bytes = toBytes(encodeState(decoded));
    expect(bytes[0]).toBe(19);
    expect(bytes).toHaveLength(V18_BYTES);
  });

  // [version, bytes a blob of that version has]
  const canonical: [number, number][] = [
    [14, V14_BYTES],
    [15, V15_BYTES],
    [16, V16_BYTES],
    [17, V17_BYTES],
    [18, V18_BYTES],
  ];
  const withTomBytes = (
    version: number,
    length: number,
    mic: number,
    attack: number,
  ) => {
    const bytes = toBytes(encodeState(makeState())).slice(0, length);
    bytes[0] = version;
    for (const bank of [0, 1]) {
      const start = V14_PHYSICAL_OFFSET + bank * PHYSICAL_TOM_PARAM_CAPACITY;
      bytes[start + 10] = mic;
      bytes[start + 16] = attack;
    }
    return decodeState(toB64Url(bytes))!;
  };

  it.each(canonical)(
    "moves v%i's untouched microphone and attack level to today's defaults",
    (version, length) => {
      // 0.32 of 0.95 and 0.05 of 0.15, the defaults up to algo-tom v0.2.0.
      const decoded = withTomBytes(version, length, 86, 85);

      for (const track of [3, 5] as const) {
        const bank = decoded.tracks[track].tom.physicalParams;
        expect(bank[10]).toBe(Math.fround(PHYSICAL_TOM_PARAMS[10]!.default));
        expect(bank[16]).toBeCloseTo(PHYSICAL_TOM_PARAMS[16]!.default, 6);
      }
    },
  );

  it.each(canonical)(
    "keeps v%i's edited microphone and scales its attack level",
    (version, length) => {
      const decoded = withTomBytes(version, length, 87, 200);

      for (const track of [3, 5] as const) {
        const bank = decoded.tracks[track].tom.physicalParams;
        expect(bank[10]).toBe(Math.fround(87 / 255));
        expect(bank[16]).toBeCloseTo((200 / 255) * 0.6, 6);
      }
    },
  );

  it("leaves both alone in a v19 blob", () => {
    const decoded = withTomBytes(19, V18_BYTES, 86, 85);

    for (const track of [3, 5] as const) {
      const bank = decoded.tracks[track].tom.physicalParams;
      expect(bank[10]).toBe(Math.fround(86 / 255));
      expect(bank[16]).toBe(Math.fround(85 / 255));
    }
  });

  it("migrates v16 ratchets to one hit per cell", () => {
    const bytes = toBytes(encodeState(makeState())).slice(0, V16_BYTES);
    bytes[0] = 16;
    const decoded = decodeState(toB64Url(bytes));
    expect(decoded).not.toBeNull();
    decoded?.banks.forEach((bank) => {
      expect(bank.cellRepeats).toEqual(new Uint8Array(PATTERN_SIZE).fill(1));
    });
  });

  it("migrates v17 metronome and count-in settings to disabled", () => {
    const bytes = toBytes(encodeState(makeState())).slice(0, V17_BYTES);
    bytes[0] = 17;
    const decoded = decodeState(toB64Url(bytes));
    expect(decoded).not.toBeNull();
    expect(decoded?.metronomeEnabled).toBe(false);
    expect(decoded?.countInBars).toBe(0);
  });

  it("rejects reserved performance bits and the unused count-in code", () => {
    const reserved = toBytes(encodeState(makeState()));
    reserved[V18_PERFORMANCE_OFFSET] = 0x80;
    expect(decodeState(toB64Url(reserved))).toBeNull();

    const unused = toBytes(encodeState(makeState()));
    unused[V18_PERFORMANCE_OFFSET] = 0b110;
    expect(decodeState(toB64Url(unused))).toBeNull();
  });
});

describe("invalid input", () => {
  it("rejects garbage, wrong lengths, and unknown versions", () => {
    expect(decodeState("@@@not-valid@@@")).toBeNull();
    expect(decodeState("")).toBeNull();
    expect(decodeState("AAAA")).toBeNull();

    const future = toBytes(encodeState(makeState()));
    future[0] = 99;
    expect(decodeState(toB64Url(future))).toBeNull();

    const truncatedV18 = toBytes(encodeState(makeState())).slice(0, -1);
    expect(decodeState(toB64Url(truncatedV18))).toBeNull();

    const encoded = toBytes(encodeState(makeState()));
    const extendedV18 = new Uint8Array(V18_BYTES + 1);
    extendedV18.set(encoded);
    expect(decodeState(toB64Url(extendedV18))).toBeNull();

    const truncatedV14 = toBytes(encodeState(makeState())).slice(
      0,
      V14_BYTES - 1,
    );
    truncatedV14[0] = 14;
    expect(decodeState(toB64Url(truncatedV14))).toBeNull();
  });
});

describe("share URLs", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("builds a URL purely from state and an explicit location", () => {
    const state = makeState();
    const currentHref =
      "https://example.test/algo-drum/?theme=dark#previous-state";

    const first = buildShareUrl(state, currentHref);
    const second = buildShareUrl(state, currentHref);

    expect(first).toBe(second);
    expect(first).toBe(
      `https://example.test/algo-drum/?theme=dark#${encodeState(state)}`,
    );
    expect(currentHref).toBe(
      "https://example.test/algo-drum/?theme=dark#previous-state",
    );
  });

  it("gets the current-page share URL without touching history", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "https://example.test/drums?preset=house#old" },
      history: { replaceState },
    });

    expect(shareUrl(makeState())).toMatch(
      /^https:\/\/example\.test\/drums\?preset=house#[A-Za-z0-9_-]+$/,
    );
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("mutates history only through the explicitly named operation", () => {
    const replaceState = vi.fn();
    const historyState = { route: "drums", scroll: 42 };
    vi.stubGlobal("window", {
      location: { href: "https://example.test/drums" },
      history: { state: historyState, replaceState },
    });

    const state = makeState();
    const url = replaceAddressBarWithShareUrl(state);

    expect(url).toBe(`https://example.test/drums#${encodeState(state)}`);
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(historyState, "", url);
  });

  it("returns the share URL when the address-bar mutation is unavailable", () => {
    const replaceState = vi.fn(() => {
      throw new DOMException("History access denied", "SecurityError");
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.test/drums" },
      history: { state: { route: "drums" }, replaceState },
    });

    const state = makeState();
    expect(replaceAddressBarWithShareUrl(state)).toBe(
      `https://example.test/drums#${encodeState(state)}`,
    );
    expect(replaceState).toHaveBeenCalledOnce();
  });
});
