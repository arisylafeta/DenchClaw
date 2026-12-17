import { describe, expect, it } from "vitest";
import type { HermesConversation } from "./hermes-conversations";
import { botConfig, botEntries, botName, conversationTitle, mainSession, startsFreshChat } from "./hermes-bots";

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

	it("titles a bot's main chat by the bot name and its other chats by their own title, in sidebar and header alike", () => {
		const main = row("team-main", "team", 1);
		const fresh = row("private-new", "private", 2);
		expect(conversationTitle(main, [main, fresh], "user-1", {})).toBe("Enricho");
		expect(conversationTitle(fresh, [main, fresh], "user-1", {})).toBe("private-new");
		expect(conversationTitle(undefined, [], "user-1", { profile: "dismantlercampaigns", title: "Bot Chat" })).toBe("Dismantler Campaigns");
		expect(conversationTitle(undefined, [], "user-1", { profile: "enricho", title: "Bot Chat" })).toBe("Bot Chat");
	});

	it("shares Sourcing Requests, Support, Recycling Requests and Auctions like Enricho", () => {
		for (const profile of ["sorcerer", "support", "recyclops", "haulie", "auctions"]) {
			expect(botConfig(profile)).toMatchObject({ mode: "single", scope: "shared", freshChats: true });
			expect(startsFreshChat(profile)).toBe(true);
		}
	});

	it("still treats the single-session bots as one main session", () => {
		for (const profile of ["dismantlercampaigns", "usersuccess"]) {
			expect(botConfig(profile).mode).toBe("single");
			expect(startsFreshChat(profile)).toBe(false);
		}
		expect(startsFreshChat("devon")).toBe(true);
	});

	const botChat = (profile: string, updatedAt: number, title = "Bot Chat") =>
		({ key: `${profile}-${updatedAt}`, kind: "solo", profile, source: "local", title, updatedAt, access: { visibility: "team", ownerId: null, canShare: false, canDelete: true, canWrite: true, canApprove: true } }) as unknown as HermesConversation;

	it("opens the canonical Bot Chat for single and multi bots, newest first", () => {
		const older = botChat("recyclops", 1), newer = botChat("recyclops", 2), crm = { ...row("crm-chat", "private", 9), profile: "recyclops" };
		expect(mainSession([older, newer, crm], "recyclops", "user-1")?.key).toBe("recyclops-2");
		expect(mainSession([botChat("devon", 1)], "devon", "user-1")?.key).toBe("devon-1");
		expect(mainSession([botChat("devon", 1, "Reply OK")], "devon", "user-1")).toBeNull();
		// A shared bot opens the Bot Chat too, never a newer private chat.
		expect(mainSession([botChat("enricho", 1), row("private-new", "private", 5)], "enricho", "user-1")?.key).toBe("enricho-1");
	});

	it("lists a multi bot only when it has a Bot Chat, and names it by the bot", () => {
		const rows = [botChat("devon", 1)];
		expect(botEntries(["devon", "matcha", "recyclops"], rows, "user-1").map((entry) => entry.profile)).toEqual(["devon", "recyclops"]);
		expect(conversationTitle(rows[0], rows, "user-1", {})).toBe("devon");
		expect(conversationTitle(botChat("recyclops", 1), [botChat("recyclops", 1)], "user-1", {})).toBe("Recycling Requests");
	});
});
