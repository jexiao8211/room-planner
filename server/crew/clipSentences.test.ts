import { describe, expect, it } from "vitest";
import { clipSentences } from "./agents";

describe("clipSentences", () => {
  it("leaves a text that fits as it is, with its whitespace tidied", () => {
    expect(clipSentences("  A calm room.\n It stays open. ", 400)).toBe("A calm room. It stays open.");
  });

  it("ends a text that is too long at its last whole sentence", () => {
    const text = `${"A warm loft for two. ".repeat(3)}To keep the floor open, the shelving was left out of the plan entirely.`;
    expect(clipSentences(text, 80)).toBe("A warm loft for two. A warm loft for two. A warm loft for two.");
  });

  it("cuts one long sentence at a word and marks the cut", () => {
    expect(clipSentences("A room where every single piece has been thought about for a very long time, and more", 40)).toBe("A room where every single piece has…");
  });

  it("answers an empty string for nothing", () => {
    expect(clipSentences(undefined, 400)).toBe("");
  });
});
