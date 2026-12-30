import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HelpRow, OpportunityProposal, WantedContact } from "@/services/introducer";

// "undo" sends at once here, and keeps the toast's undo to press.
const toast: { text?: string; undo?: () => void } = {};
vi.mock("@/components/intents-home/undo", () => ({
  useUndo: () => (text: string, commit: () => unknown, undo?: () => void) => { toast.text = text; toast.undo = undo; return commit(); },
}));
const notify = { error: vi.fn(), info: vi.fn() };
vi.mock("@/contexts/NotificationContext", () => ({ useNotifications: () => notify }));
vi.mock("@/hooks/useContactsImport", () => ({ useContactsImport: () => ({ importing: false, error: null, connect: vi.fn(), doImport: vi.fn() }) }));

import PeopleYouCanHelp from "./PeopleYouCanHelp";
import type { HelpState } from "./useHelpRows";

const pair = (id: string, member: string, contact: WantedContact["contact"], status: OpportunityProposal["status"] = "proposed"): OpportunityProposal => ({
  id, status, failure: null, detection: {}, actors: [], interpretation: {}, context: {}, confidence: 0.8, opportunityId: null, networkTitle: "A network",
  member: { userId: `u-${id}`, name: member, avatar: null, line: "is raising", intentId: `i-${id}`, intentText: `${member} is raising` },
  contact, draft: "",
});
const wanted = (id: string, name: string, members: string[], status?: OpportunityProposal["status"]): WantedContact => {
  const contact = { id, name, line: "invests", detail: null, avatar: null, ghostUserId: null, email: `${id}@example.com` };
  return { contact, invitedAt: null, pairs: members.map((m, at) => pair(`${id}-${at}`, m, contact, status)) };
};
const WANTED = [wanted("jon", "Jonas Meyer", ["Ada Kaya", "Tomas Ruiz"]), wanted("kim", "Kim Lee", ["Ada Kaya"]), wanted("lou", "Lou Park", ["Ben Okoro"]), wanted("max", "Max Roy", ["Ben Okoro"])];
const ROWS: HelpRow[] = [{
  intentId: "i", intentText: "Ada is raising a seed round", member: { userId: "u-ada", name: "Ada Kaya", avatar: null },
  candidates: [
    { proposalId: "jon-0", status: "proposed", contact: { id: "jon", name: "Jonas Meyer", line: "invests", detail: null, avatar: null, ghostUserId: null }, draft: "" },
    { proposalId: "zed-0", status: "proposed", contact: { id: "zed", name: "Zed Other", line: "invests", detail: null, avatar: null, ghostUserId: null }, draft: "" },
  ],
}];
const status = { google: { linked: true, contactsScope: true, gmailScope: false, calendarScope: false }, contacts: { total: 40, onIndex: 0, lastImportAt: null } } as NonNullable<HelpState["status"]>;

function Body({ service, initial }: { service: Partial<HelpState["service"]>; initial: WantedContact[] | null }) {
  const [rows, setRows] = useState<HelpRow[] | null>(ROWS);
  const [list, setList] = useState<WantedContact[] | null>(initial);
  return (
    <>
      <PeopleYouCanHelp rows={rows} setRows={setRows} wanted={list} setWanted={setList} service={service as HelpState["service"]} status={status} senderName="Sam Example" />
      <output data-testid="rows">{rows?.map((r) => r.candidates.map((c) => c.proposalId).join(",")).join(";")}</output>
    </>
  );
}
function Section({ service = {}, initial = WANTED }: { service?: Partial<HelpState["service"]>; initial?: WantedContact[] | null }) {
  return (
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<Body service={service} initial={initial} />} />
        <Route path="/introduce" element={<div>the introduce page</div>} />
      </Routes>
    </MemoryRouter>
  );
}
const open = (name: string) => fireEvent.click(screen.getByText(name));

beforeEach(() => { notify.error.mockClear(); notify.info.mockClear(); toast.text = undefined; toast.undo = undefined; });

describe("you can help, by contact, on Home", () => {
  it("waits for the contacts before showing anything", () => {
    const { container } = render(<Section initial={null} />);
    expect(container.querySelector(".sv-hp")).toBeNull();
  });

  it("leads with one introduction, then your contacts people are looking for, three lines at most, with a link to the rest", () => {
    render(<Section />);
    expect(screen.getByText(/you can help · 5/)).toBeTruthy();
    // One person you can introduce someone to, then two contacts to invite.
    expect(screen.getByText("Ada Kaya")).toBeTruthy();
    expect(screen.getByText("Jonas Meyer")).toBeTruthy();
    expect(screen.getByText("Kim Lee")).toBeTruthy();
    expect(screen.queryByText("Lou Park")).toBeNull();
    fireEvent.click(screen.getByText(/show all/));
    expect(screen.getByText("the introduce page")).toBeTruthy();
  });

  it("falls back to the people you can help when no contact is wanted", () => {
    render(<Section initial={[wanted("jon", "Jonas Meyer", ["Ada Kaya"], "opening")]} />);
    expect(screen.queryByText("Jonas Meyer")).toBeNull();
    expect(screen.getByText("Ada Kaya")).toBeTruthy();
  });

  it("sends the invite through Index, with who is named and your note, and marks the contact invited", async () => {
    const invited = vi.fn(() => Promise.resolve({ ok: true as const }));
    render(<Section service={{ invited }} />);
    open("Jonas Meyer");
    fireEvent.click(screen.getByRole("button", { name: "remove Tomas Ruiz from the invite" }));
    fireEvent.change(screen.getByLabelText("your note to Jonas"), { target: { value: "Worth a look." } });
    fireEvent.click(screen.getByRole("button", { name: "send invite" }));
    expect(invited).toHaveBeenCalledWith("jon", ["jon-0"], "Worth a look.");
    expect((screen.getByRole("button", { name: "invited" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(notify.info).toHaveBeenCalledWith("invite sent to Jonas."));
  });

  it("says so in test mode, where no email goes out", async () => {
    render(<Section service={{ invited: () => Promise.resolve({ ok: true as const, dryRun: true }) }} />);
    open("Jonas Meyer");
    fireEvent.click(screen.getByRole("button", { name: "send invite" }));
    await waitFor(() => expect(notify.info).toHaveBeenCalledWith("test mode: no email went to Jonas."));
  });

  it("puts the contact back to not invited when the invite fails", async () => {
    render(<Section service={{ invited: () => Promise.reject(new Error("no")) }} />);
    open("Jonas Meyer");
    fireEvent.click(screen.getByRole("button", { name: "send invite" }));
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith("couldn't send the invite to Jonas."));
    expect((screen.getByRole("button", { name: "send invite" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("skips a contact from beside their name, once their line is open: they leave with every pair of theirs, and undo brings them back", () => {
    const skip = vi.fn((_id: string) => Promise.resolve({ ok: true as const }));
    render(<Section service={{ skip }} />);
    // A folded line carries no skip.
    expect(screen.queryByRole("button", { name: "skip Jonas Meyer" })).toBeNull();
    open("Jonas Meyer");
    fireEvent.click(screen.getByRole("button", { name: "skip Jonas Meyer" }));
    expect(toast.text).toBe("skipped Jonas");
    expect(skip.mock.calls.map((call) => call[0])).toEqual(["jon-0", "jon-1"]);
    expect(screen.queryByText("Jonas Meyer")).toBeNull();
    // The next contact moves up, and the same pair leaves the people list too.
    expect(screen.getByText("Lou Park")).toBeTruthy();
    expect(screen.getByTestId("rows").textContent).toBe("zed-0");
    fireEvent.click(document.body);
    toast.undo?.();
    return waitFor(() => expect(screen.getByText("Jonas Meyer")).toBeTruthy());
  });

  it("skips one person for a contact from the list of people left out", () => {
    const skip = vi.fn((_id: string) => Promise.resolve({ ok: true as const }));
    const five = wanted("jon", "Jonas Meyer", ["Ada Kaya", "Tomas Ruiz", "Lena Weiss", "Ben Okoro"]);
    render(<Section service={{ skip }} initial={[five]} />);
    open("Jonas Meyer");
    fireEvent.click(screen.getByRole("button", { name: "+ add from 1 more" }));
    fireEvent.click(screen.getByRole("button", { name: "skip Ben Okoro for Jonas" }));
    expect(skip).toHaveBeenCalledWith("jon-3");
    expect(toast.text).toBe("won't suggest Jonas for Ben");
    expect(screen.queryByRole("button", { name: "+ add from 1 more" })).toBeNull();
  });
});
