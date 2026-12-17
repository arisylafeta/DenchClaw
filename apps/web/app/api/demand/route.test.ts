import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const { listLines, listAll, listWants, guard } = vi.hoisted(() => ({
  listLines: vi.fn(), listAll: vi.fn(), listWants: vi.fn(), guard: vi.fn(),
}));
vi.mock("@/lib/bulk-trades-route", () => ({ guardBulkTrades: guard }));
vi.mock("@/lib/crm-postgres/demand-screen", () => ({ listDemandLines: listLines, listAllDemandLines: listAll }));
vi.mock("@/lib/crm-postgres/demand-tracker", () => ({ listWants }));

const get = (query: string) => GET(new Request(`http://localhost/api/demand${query}`));

describe("demand API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    guard.mockResolvedValue({ userId: "u1", email: "Sean@rebattery.io" });
  });

  it("returns a view's lines with the signed-in owner", async () => {
    listLines.mockResolvedValue([{ id: "l1" }]);
    const res = await get("?view=repeat");
    await expect(res.json()).resolves.toEqual({ lines: [{ id: "l1" }], me: "Sean" });
    expect(listLines).toHaveBeenCalledWith("repeat");
  });

  it("returns all three views in one call with ?view=all", async () => {
    listAll.mockResolvedValue({ open: [{ id: "o" }], repeat: [], history: [{ id: "h" }] });
    await expect((await get("?view=all")).json()).resolves.toEqual({ open: [{ id: "o" }], repeat: [], history: [{ id: "h" }], me: "Sean" });
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(listLines).not.toHaveBeenCalled();
  });

  it("does not take alex@othercompany.com for Alex", async () => {
    guard.mockResolvedValue({ userId: "u3", email: "alex@othercompany.com" });
    listLines.mockResolvedValue([]);
    await expect((await get("?view=open")).json()).resolves.toEqual({ lines: [], me: null });
  });

  it("gives no owner for an address that is not Alex, Ari or Sean", async () => {
    guard.mockResolvedValue({ userId: "u2", email: "mailvin-agent@rebattery.io" });
    listLines.mockResolvedValue([]);
    await expect((await get("?view=open")).json()).resolves.toEqual({ lines: [], me: null });
  });

  it("rejects an unknown view", async () => {
    const res = await get("?view=archived");
    expect(res.status).toBe(400);
    expect(listLines).not.toHaveBeenCalled();
  });

  it("still returns open wants by lane without a view", async () => {
    listWants.mockResolvedValue([{ id: "w1" }]);
    await expect((await get("?lane=bulk")).json()).resolves.toEqual({ wants: [{ id: "w1" }] });
    expect(listWants).toHaveBeenCalledWith("bulk");
  });

  it("passes the guard's refusal through", async () => {
    guard.mockResolvedValue({ response: Response.json({ error: "Unauthorized" }, { status: 401 }) });
    expect((await get("?view=open")).status).toBe(401);
  });
});
