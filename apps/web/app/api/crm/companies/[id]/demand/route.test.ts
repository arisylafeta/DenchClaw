import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const { user, lines, strip } = vi.hoisted(() => ({ user: vi.fn(), lines: vi.fn(), strip: vi.fn() }));
vi.mock("@/lib/auth", () => ({ currentUser: user }));
vi.mock("@/lib/crm-postgres/demand-screen", () => ({ companyDemandLines: lines, companyStrip: strip }));

const ctx = (id = "co_1") => ({ params: Promise.resolve({ id }) });
const req = new Request("http://localhost/api/crm/companies/co_1/demand");

describe("company demand API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    user.mockResolvedValue({ id: "u1", email: "alex@rebattery.io" });
  });

  it("returns the strip and the lines", async () => {
    strip.mockResolvedValue({ persona: "trader", buys: ["packs"], open_requests: 1, repeat_lines: 0, deals_paid: 2, last_contact_on: null });
    lines.mockResolvedValue([{ id: "l1" }]);
    const res = await GET(req, ctx());
    await expect(res.json()).resolves.toEqual({ strip: expect.objectContaining({ deals_paid: 2 }), lines: [{ id: "l1" }] });
    expect(lines).toHaveBeenCalledWith("co_1");
  });

  it("is 404 for an unknown company, 401 when signed out", async () => {
    strip.mockResolvedValue(null);
    expect((await GET(req, ctx())).status).toBe(404);
    user.mockResolvedValue(null);
    expect((await GET(req, ctx())).status).toBe(401);
  });
});
