import { describe, expect, it } from "vitest";
import { fenceAlignedText } from "./aligned-text";

describe("fenceAlignedText", () => {
  it("fences a titled space-aligned table", () => {
    const src = "Intro\n\nMARKETPLACE\nDismantler   Ready  Total\nSilverlake    288    459\nGTV Group     424    451\n\nAfter";
    expect(fenceAlignedText(src)).toBe("Intro\n\n```\nMARKETPLACE\nDismantler   Ready  Total\nSilverlake    288    459\nGTV Group     424    451\n```\n\nAfter");
  });
  it("leaves pipe tables, existing fences and short runs alone", () => {
    const pipe = "| a  | b |\n|---|---|\n| 1  | 2 |\n| 3  | 4 |";
    expect(fenceAlignedText(pipe)).toBe(pipe);
    const fenced = "```\na   b\nc   d\ne   f\n```";
    expect(fenceAlignedText(fenced)).toBe(fenced);
    const two = "a   b\nc   d";
    expect(fenceAlignedText(two)).toBe(two);
  });
});
