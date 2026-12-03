import { describe, expect, it } from "vitest";
import { unreadFrom } from "./hermes-session-read-state";

describe("unread rule", () => {
	it("is unread only when activity postdates the server watermark", () => {
		expect(unreadFrom(100, 101_000)).toBe(true);
		expect(unreadFrom(100, 100_000)).toBe(false);
		expect(unreadFrom(100, 50_000)).toBe(false);
	});
	it("is untracked without a watermark so the browser fallback applies", () => {
		expect(unreadFrom(undefined, 999_000)).toBeUndefined();
	});
});
