/**
 * Dentate Gyrus — Pattern Separation via Sparse Coding
 *
 * Implements the computational equivalent of DG granule cell expansion:
 *
 *   1. Random projection: D-dim dense (768d / 1024d / 1536d) → 4096-dim expanded
 *      (~4-5x biological DG granule cell expansion from entorhinal cortex).
 *
 *   2. ReLU nonlinearity: enforce non-negative activations (biological firing
 *      rates are non-negative).
 *
 *   3. k-Winners-Take-All: keep only top 5% of activations (204 out of 4096),
 *      matching biological DG sparsity (~2-5% activation).
 *
 *   4. L2-normalize: so dot product = cosine similarity for downstream use.
 *
 * Two dense vectors with cosine similarity 0.9 (nearly identical) will activate
 * partially overlapping but distinct sets of ~204 neurons. The probability of
 * overlap in the top-k set drops exponentially with the expansion ratio, making
 * sparse representations far more orthogonal than the dense inputs.
 *
 * References:
 *   - Rolls (2013) "The mechanisms for pattern completion and pattern separation
 *     in the hippocampus"
 *   - Knierim & Neunzig (2016) "Tracking the flow of hippocampal computation:
 *     Pattern separation, pattern completion, and attractor dynamics"
 */

import type { SparseCode } from "./types.js";

const INPUT_DIM = 1024;
export const SUPPORTED_INPUT_DIMS = [768, 1024, 1536] as const;
const SUPPORTED_DIM_SET = new Set<number>(SUPPORTED_INPUT_DIMS);
const EXPANDED_DIM = 4096;
const SPARSITY_RATIO = 0.05; // ~5% activation, biological DG sparsity
const K = Math.floor(SPARSITY_RATIO * EXPANDED_DIM); // 204 active neurons
const DG_SEED = 314159265; // deterministic projection — pi digits

/**
 * Seeded pseudo-random number generator (Mulberry32).
 * Deterministic: same seed always produces the same sequence.
 * This ensures all memories of a given input dimension use the identical projection matrix.
 */
function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Derive a deterministic seed per embedding dimensionality.
 * 1024d retains the exact legacy DG_SEED so existing 1024d hippocampal_codes
 * remain bit-for-bit compatible.
 */
function seedForDim(inputDim: number): number {
  if (inputDim === INPUT_DIM) return DG_SEED;
  return (DG_SEED ^ Math.imul(inputDim, 0x9e3779b1)) >>> 0;
}

/**
 * Generate a deterministic projection matrix W of shape (inputDim, EXPANDED_DIM).
 * Values drawn from N(0, 1/inputDim) for variance preservation.
 *
 * Stored as a flat Float32Array for cache-friendly access during matrix multiply.
 * Computed lazily once per dimension and cached for process lifetime.
 */
function generateProjectionMatrix(inputDim: number): Float32Array {
  const rng = mulberry32(seedForDim(inputDim));
  const matrix = new Float32Array(inputDim * EXPANDED_DIM);
  const scale = 1.0 / Math.sqrt(inputDim);

  // Box-Muller transform for Gaussian distribution
  for (let i = 0; i < matrix.length; i += 2) {
    const u1 = rng();
    const u2 = rng();
    const r = Math.sqrt(-2.0 * Math.log(u1 || 1e-10));
    const theta = 2.0 * Math.PI * u2;
    matrix[i] = r * Math.cos(theta) * scale;
    if (i + 1 < matrix.length) {
      matrix[i + 1] = r * Math.sin(theta) * scale;
    }
  }

  return matrix;
}

// Per-dimension lazy projection cache (768d, 1024d, 1536d)
const _projectionCache = new Map<number, Float32Array>();

function getProjectionMatrix(inputDim: number): Float32Array {
  let matrix = _projectionCache.get(inputDim);
  if (!matrix) {
    matrix = generateProjectionMatrix(inputDim);
    _projectionCache.set(inputDim, matrix);
  }
  return matrix;
}

/**
 * Encode a dense embedding (768d, 1024d, or 1536d) into a sparse 4096-dim DG representation.
 *
 * Performance: ~1-5ms on modern hardware (pure math, no I/O).
 *
 * @param denseEmbedding - Dense embedding (768d Gemini/Nomic, 1024d Voyage/Ollama, or 1536d)
 * @param expectedInputDim - Optional explicit dimension assertion
 * @returns SparseCode with ~204 active indices and L2-normalized values
 */
export function dgEncode(
  denseEmbedding: number[],
  expectedInputDim?: number
): SparseCode {
  const inputDim = denseEmbedding.length;

  if (expectedInputDim !== undefined && inputDim !== expectedInputDim) {
    throw new Error(
      `DG encode: expected ${expectedInputDim}-dim input, got ${inputDim}`
    );
  }

  if (!SUPPORTED_DIM_SET.has(inputDim)) {
    throw new Error(
      `DG encode: expected 1024-dim (or supported 768/1536-dim) input, got ${inputDim}`
    );
  }

  const W = getProjectionMatrix(inputDim);

  // Step 1: Random projection — z = W^T * x
  // Optimized: Iterate in row-major order to maximize CPU cache locality
  const z = new Float32Array(EXPANDED_DIM);
  for (let i = 0; i < inputDim; i++) {
    const val = denseEmbedding[i];
    const offset = i * EXPANDED_DIM;
    for (let j = 0; j < EXPANDED_DIM; j++) {
      z[j] += val * W[offset + j];
    }
  }

  // Step 2: ReLU — enforce non-negative activations
  for (let j = 0; j < EXPANDED_DIM; j++) {
    if (z[j] < 0) z[j] = 0;
  }

  // Step 3: k-Winners-Take-All — find the K-th largest value
  const activations: Array<{ idx: number; val: number }> = [];
  for (let j = 0; j < EXPANDED_DIM; j++) {
    if (z[j] > 0) {
      activations.push({ idx: j, val: z[j] });
    }
  }

  // Sort descending by value, take top K
  activations.sort((a, b) => b.val - a.val);
  const topK = activations.slice(0, K);

  // Step 4: L2-normalize the sparse vector
  let normSq = 0;
  for (const entry of topK) {
    normSq += entry.val * entry.val;
  }
  const norm = Math.sqrt(normSq) || 1e-10;

  const indices: number[] = [];
  const values: number[] = [];
  for (const entry of topK) {
    indices.push(entry.idx);
    values.push(entry.val / norm);
  }

  return { indices, values, dim: EXPANDED_DIM };
}

/**
 * Compute sparse overlap between two DG codes.
 *
 * Uses L2 dot product normalized by Cauchy-Schwarz support asymmetry
 * sqrt(min(|a|, |b|) / max(|a|, |b|)), so symmetric K=204 codes equal
 * exact L2 cosine similarity in [0, 1] (with sparseOverlap(v, v) === 1.0)
 * and short query codes scale cleanly in [0, 1].
 *
 * @returns Overlap score strictly in [0, 1]
 */
export function sparseOverlap(a: SparseCode, b: SparseCode): number {
  const la = a.indices.length;
  const lb = b.indices.length;
  if (la === 0 || lb === 0) return 0;

  const [smaller, larger] = la <= lb ? [a, b] : [b, a];

  const map = new Map<number, number>();
  for (let i = 0; i < smaller.indices.length; i++) {
    map.set(smaller.indices[i], smaller.values[i]);
  }

  let dot = 0;
  for (let i = 0; i < larger.indices.length; i++) {
    const val = map.get(larger.indices[i]);
    if (val !== undefined) {
      dot += val * larger.values[i];
    }
  }

  const asymScale = la === lb ? 1.0 : Math.sqrt(Math.min(la, lb) / Math.max(la, lb));
  return Math.min(1.0, Math.max(0.0, dot / (asymScale || 1.0)));
}

/**
 * Compute the Jaccard index of active neuron sets (index-level overlap).
 * Useful for understanding structural similarity independent of activation magnitudes.
 */
export function sparseJaccard(a: SparseCode, b: SparseCode): number {
  const setA = new Set(a.indices);
  const setB = new Set(b.indices);
  let intersection = 0;
  for (const idx of setA) {
    if (setB.has(idx)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// Export constants for testing and configuration
export const DG_CONFIG = {
  INPUT_DIM,
  SUPPORTED_INPUT_DIMS,
  EXPANDED_DIM,
  SPARSITY_RATIO,
  K,
  SEED: DG_SEED,
} as const;
