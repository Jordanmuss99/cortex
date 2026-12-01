import { dgEncode, sparseOverlap, sparseJaccard, DG_CONFIG } from "../hippocampus/dentate-gyrus.js";

describe("Dentate Gyrus — Pattern Separation", () => {
  // Generate a deterministic test embedding
  function makeEmbedding(seed: number): number[] {
    const emb = new Array(DG_CONFIG.INPUT_DIM);
    for (let i = 0; i < DG_CONFIG.INPUT_DIM; i++) {
      emb[i] = Math.sin(seed * (i + 1) * 0.01) * 0.5;
    }
    return emb;
  }

  describe("dgEncode", () => {
    it("should produce a sparse code with correct dimensions", () => {
      const emb = makeEmbedding(42);
      const code = dgEncode(emb);

      expect(code.dim).toBe(DG_CONFIG.EXPANDED_DIM);
      expect(code.indices.length).toBe(DG_CONFIG.K);
      expect(code.values.length).toBe(DG_CONFIG.K);
    });

    it("should produce L2-normalized output", () => {
      const emb = makeEmbedding(42);
      const code = dgEncode(emb);

      const normSq = code.values.reduce((s, v) => s + v * v, 0);
      expect(normSq).toBeCloseTo(1.0, 3);
    });

    it("should be deterministic (same input → same output)", () => {
      const emb = makeEmbedding(42);
      const code1 = dgEncode(emb);
      const code2 = dgEncode(emb);

      expect(code1.indices).toEqual(code2.indices);
      expect(code1.values).toEqual(code2.values);
    });

    it("should reject wrong-dimension input", () => {
      expect(() => dgEncode([1, 2, 3])).toThrow("expected 1024-dim");
    });

    it("should enforce sparsity (5% activation)", () => {
      const emb = makeEmbedding(42);
      const code = dgEncode(emb);
      const activationRatio = code.indices.length / code.dim;

      expect(activationRatio).toBeCloseTo(DG_CONFIG.SPARSITY_RATIO, 2);
    });

    it("should have all non-negative values (ReLU)", () => {
      const emb = makeEmbedding(42);
      const code = dgEncode(emb);

      for (const v of code.values) {
        expect(v).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe("sparseOverlap", () => {
    it("should return 1.0 (bounded in [0, 1]) for identical codes", () => {
      const emb = makeEmbedding(42);
      const code = dgEncode(emb);
      const selfOverlap = sparseOverlap(code, code);

      // L2 dot product of normalized sparse vector with itself is 1.0
      expect(selfOverlap).toBeCloseTo(1.0, 5);
      expect(selfOverlap).toBeLessThanOrEqual(1.0);

      // Any other code should have strictly less overlap in [0, 1)
      const other = dgEncode(makeEmbedding(999));
      const cross = sparseOverlap(code, other);
      expect(cross).toBeGreaterThanOrEqual(0);
      expect(cross).toBeLessThan(selfOverlap);
    });

    it("should return lower overlap for dissimilar inputs than identical", () => {
      const code1 = dgEncode(makeEmbedding(1));
      const code2 = dgEncode(makeEmbedding(999));
      const selfOverlap = sparseOverlap(code1, code1);

      // Cross-overlap should be strictly less than self-overlap
      expect(sparseOverlap(code1, code2)).toBeLessThan(selfOverlap);
    });

    it("should return partial overlap for moderately different inputs", () => {
      const code1 = dgEncode(makeEmbedding(42));
      const code2 = dgEncode(makeEmbedding(43));

      const overlap = sparseOverlap(code1, code2);
      // Different seeds produce different embeddings — overlap should be partial
      expect(overlap).toBeGreaterThanOrEqual(0);
      expect(overlap).toBeLessThan(1.0);
    });

    it("should be symmetric", () => {
      const code1 = dgEncode(makeEmbedding(1));
      const code2 = dgEncode(makeEmbedding(2));

      expect(sparseOverlap(code1, code2)).toBeCloseTo(sparseOverlap(code2, code1), 6);
    });
  });

  describe("sparseJaccard", () => {
    it("should return 1.0 for identical codes", () => {
      const code = dgEncode(makeEmbedding(42));
      expect(sparseJaccard(code, code)).toBe(1.0);
    });

    it("should return value in [0, 1]", () => {
      const code1 = dgEncode(makeEmbedding(1));
      const code2 = dgEncode(makeEmbedding(2));
      const jaccard = sparseJaccard(code1, code2);

      expect(jaccard).toBeGreaterThanOrEqual(0);
      expect(jaccard).toBeLessThanOrEqual(1);
    });
  });

  describe("pattern separation property", () => {
    it("should produce different sparse codes for different dense inputs", () => {
      const code1 = dgEncode(makeEmbedding(1));
      const code2 = dgEncode(makeEmbedding(100));

      // Different inputs should activate different neuron sets
      const jaccard = sparseJaccard(code1, code2);
      // Low Jaccard means low index overlap — pattern separation is working
      expect(jaccard).toBeLessThan(0.5);
    });

    it("should produce identical codes for identical inputs", () => {
      const emb = makeEmbedding(42);
      const code1 = dgEncode(emb);
      const code2 = dgEncode(emb);

      expect(sparseJaccard(code1, code2)).toBe(1.0);
    });
  });

  describe("multi-model dimension support (768d, 1024d, 1536d)", () => {
    function makeDimEmbedding(dim: number, seed: number): number[] {
      const emb = new Array(dim);
      for (let i = 0; i < dim; i++) {
        emb[i] = Math.sin(seed * (i + 1) * 0.013 + 0.25) * 0.5;
      }
      return emb;
    }

    it.each([768, 1024, 1536])(
      "deterministically projects %id embeddings to 4096d with K=204 sparsity",
      (dim) => {
        const embA = makeDimEmbedding(dim, 7);
        const embB = makeDimEmbedding(dim, 777);

        const codeA1 = dgEncode(embA);
        const codeA2 = dgEncode(embA);
        const codeB = dgEncode(embB);

        expect(codeA1.dim).toBe(4096);
        expect(codeA1.indices.length).toBe(204);
        expect(codeA1.values.length).toBe(204);

        // Deterministic per-dimension seeded projection cache
        expect(codeA1.indices).toEqual(codeA2.indices);
        expect(codeA1.values).toEqual(codeA2.values);

        // L2-normalized non-negative activations
        const normSq = codeA1.values.reduce((s, v) => s + v * v, 0);
        expect(normSq).toBeCloseTo(1.0, 3);
        expect(codeA1.values.every((v) => v >= 0)).toBe(true);

        // Pattern separation holds across supported dimensions
        expect(sparseJaccard(codeA1, codeB)).toBeLessThan(0.5);
      }
    );

    it("rejects unsupported arbitrary dimensions", () => {
      expect(() => dgEncode(makeDimEmbedding(512, 1))).toThrow(/expected 1024-dim/i);
    });
  });
});
