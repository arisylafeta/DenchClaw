// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useMailDraft } from "./mail-draft-view";

function Card({ id }: { id: string }) {
  const load = useMailDraft(id);
  return <p>{load.status === "ready" ? `ready ${load.draft.subject}` : load.status}</p>;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("shared mail draft store", () => {
  it("fetches a draft once for several cards and drops the entry when they unmount", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "d1", subject: "Hello", updated_at: "1", state: "draft" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<><Card id="d1" /><Card id="d1" /><Card id="d1" /></>);
    await waitFor(() => expect(view.getAllByText("ready Hello")).toHaveLength(3));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.unmount();
    const again = render(<Card id="d1" />);
    expect(again.getByText("loading")).toBeTruthy();
    await waitFor(() => expect(again.getByText("ready Hello")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
