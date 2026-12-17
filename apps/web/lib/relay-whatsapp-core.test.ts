import { describe, expect, it } from "vitest";
import { daysBetween, isCloser, sinceLastReply } from "./relay-whatsapp-core";

describe("isCloser", () => {
  it("knows a message that only closes the chat", () => {
    for (const t of ["ok", "Ok!", "thanks", "Thank you so much", "Gotya", "got it", "👍", "Cheers.", ""]) expect(isCloser(t)).toBe(true);
  });
  it("keeps anything with a question or news", () => {
    for (const t of ["ok, what's the price?", "Thanks, I'll send the list tomorrow. How do I upload?", "Please🙏 am waiting for your response", "£6,500"]) {
      expect(isCloser(t)).toBe(false);
    }
  });
});

describe("sinceLastReply", () => {
  const m = (at: string, inbound: boolean, text: string | null, file = false) => ({ at, inbound, text, file });
  it("takes their messages after Alex last wrote, oldest first", () => {
    const rows = [m("2026-12-10", true, "old"), m("2026-12-11", false, "our reply"), m("2026-12-14", true, "second"), m("2026-12-12", true, "first")];
    expect(sinceLastReply(rows).map((r) => r.text)).toEqual(["first", "second"]);
  });
  it("keeps a photo with no text, drops empty messages, keeps the newest few", () => {
    const rows = [m("2026-12-01", true, ""), m("2026-12-02", true, null, true), ...[3, 4, 5, 6, 7, 8].map((d) => m(`2026-12-0${d}`, true, `n${d}`))];
    expect(sinceLastReply(rows, 3).map((r) => r.text)).toEqual(["n6", "n7", "n8"]);
    expect(sinceLastReply(rows, 10)[0]).toEqual({ at: "2026-12-02", text: "", file: true });
  });
});

it("counts whole days waited", () => {
  expect(daysBetween("2026-12-14T15:11:49Z", new Date("2026-12-17T18:00:00Z"))).toBe(3);
});
