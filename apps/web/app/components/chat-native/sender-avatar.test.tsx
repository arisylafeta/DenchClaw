import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SenderAvatar, senderInitials } from "./sender-avatar";
import { parseSender, withSender } from "@/lib/agent-message";

describe("sender avatar", () => {
  it("maps Ari, Alex and Sean", () => {
    expect(senderInitials({ name: "Ari Sylafeta", email: "ari@rebattery.io" })).toBe("Ar");
    expect(senderInitials({ name: "Alex Polglase", email: "alex@rebattery.io" })).toBe("A");
    expect(senderInitials({ name: "Sean", email: "sean@rebattery.io" })).toBe("S");
    expect(senderInitials({ name: "", email: "ari@rebattery.io" })).toBe("Ar");
    expect(senderInitials({ name: "Mia Chen" })).toBe("M");
  });
  it("renders initials", () => {
    expect(renderToStaticMarkup(<SenderAvatar sender={{ name: "Ari" }} />)).toContain(">Ar<");
  });
  it("round-trips the stored sender label", () => {
    expect(parseSender(withSender("hi", { displayName: "Ari S", email: "ari@rebattery.io" }))).toEqual({ displayName: "Ari S", email: "ari@rebattery.io" });
    expect(parseSender("hi")).toBeNull();
  });
});
