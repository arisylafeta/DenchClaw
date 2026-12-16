import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const dir = mkdtempSync(join(tmpdir(), "lessons-"));
const file = join(dir, "email-writing-lessons.md");
process.env.RELAY_LESSONS_FILE = file;
const { lessonsBody, readLessons } = await import("./relay-lessons");

describe("relay lessons", () => {
  it("reads the file without its frontmatter, and nothing when it's missing", async () => {
    expect(await readLessons()).toBe("");
    writeFileSync(file, "---\nname: email-writing-lessons\n---\n\n## Voice\n- Plain, not effusive.\n");
    expect(await readLessons()).toBe("## Voice\n- Plain, not effusive.");
    expect(lessonsBody("no frontmatter")).toBe("no frontmatter");
  });
});
