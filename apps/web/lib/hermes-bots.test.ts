import { describe, expect, it } from "vitest";
import type { HermesConversation } from "./hermes-conversations";
import { botConfig, botEntries, botName, mainSession, startsFreshChat } from "./hermes-bots";

const row = (key: string, visibility: "team" | "private", updatedAt: number) =>
	({ key, kind: "solo", profile: "enricho", source: "crm", title: key, updatedAt, access: { visibility, ownerId: "user-1", canShare: true, canDelete: true, canWrite: true, canApprove: true } }) as unknown as HermesConversation;

describe("hermes bots", () => {
	it("lists Enricho as a bot whose New chat still starts a fresh chat", () => {
		expect(botConfig("enricho").mode).toBe("single");
		expect(botName("enricho")).toBe("Enricho");
		expect(startsFreshChat("enricho")).toBe(true);
		expect(botEntries(["enricho", "sorcerer"], [], "user-1").map((entry) => entry.profile)).toEqual(["enricho", "sorcerer"]);
	});

	it("gives Jules Watcher the same both-ways setup as Enricho", () => {
		expect(botConfig("papajules")).toMatchObject({ mode: "single", scope: "shared", freshChats: true });
		expect(startsFreshChat("papajules")).toBe(true);
	});

	it("keeps Enricho's main chat on the shared chat, never a newer private one", () => {
		const main = row("team-main", "team", 1);
		const fresh = row("private-new", "private", 2);
		expect(mainSession([main, fresh], "enricho", "user-1")?.key).toBe("team-main");
	});

	it("still treats the single-session bots as one main session", () => {
		for (const profile of ["sorcerer", "dismantlercampaigns", "auctions", "recyclops"]) {
			expect(botConfig(profile).mode).toBe("single");
			expect(startsFreshChat(profile)).toBe(false);
		}
		expect(startsFreshChat("devon")).toBe(true);
	});
});
