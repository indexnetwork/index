import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { HelpRow } from "@/services/introducer";

// "undo" sends at once here.
// The toast's second button ("never suggest …") is kept here, to press.
const toast: { text?: string; link?: { label: string; go: () => void } } = {};
vi.mock("@/components/intents-home/undo", () => ({
  useUndo: () => (text: string, commit: () => unknown, _undo?: () => void, link?: { label: string; go: () => void }) => { toast.text = text; toast.link = link; return commit(); },
}));
vi.mock("@/contexts/NotificationContext", () => ({ useNotifications: () => ({ error: vi.fn() }) }));
const connect = vi.fn();
const doImport = vi.fn();
vi.mock("@/hooks/useContactsImport", () => ({ useContactsImport: () => ({ importing: false, error: null, connect, doImport }) }));

import PeopleYouCanHelp from "./PeopleYouCanHelp";
import type { HelpState } from "./useHelpRows";

const contact = (id: string, name: string) => ({ id, name, line: `${name} invests at seed`, detail: null, avatar: null, ghostUserId: null });
const row = (intentId: string, name: string, people: string[]): HelpRow => ({
  intentId, intentText: `${name} is raising a seed round`,
  member: { userId: `u-${intentId}`, name, avatar: null },
  candidates: people.map((person, at) => ({ proposalId: `${intentId}-${at}`, status: "proposed", contact: contact(`${intentId}-c${at}`, person), draft: `Meet ${person}.` })),
});

const ROWS = [
  row("a", "Seren Sandikci", ["Maya Chen", "Daniel Okafor"]),
  row("b", "Ashish Rao", ["Priya Nair"]),
  row("c", "Lena Ortiz", ["Rafael Sousa"]),
  row("d", "Jun Park", ["Omar Haddad"]),
];

const statusWith = (total: number, connected = false): NonNullable<HelpState["status"]> => ({
  google: { linked: connected, contactsScope: connected, gmailScope: false, calendarScope: false },
  contacts: { total, onIndex: 0, lastImportAt: null },
});

function SectionBody({ service = {}, rows = ROWS, status = statusWith(40, true), forMember }: { service?: Partial<HelpState["service"]>; rows?: HelpRow[]; status?: HelpState["status"]; forMember?: string }) {
  const [state, setState] = useState<HelpRow[] | null>(rows);
  return <PeopleYouCanHelp rows={state} setRows={setState} service={service as HelpState["service"]} status={status} forMember={forMember} />;
}

function Section(props: { service: Partial<HelpState["service"]>; rows?: HelpRow[]; status?: HelpState["status"]; forMember?: string }) {
  return <MemoryRouter><SectionBody {...props} /></MemoryRouter>;
}

describe("you can help", () => {
  it("on a profile, shows the rows it is given as Home does, without a heading, a fold or the starter", () => {
    const theirs = ["a", "b", "c", "d"].map((id) => ({ ...row(id, "Sam Example", ["Maya Chen"]), intentText: `intent ${id}`, member: { userId: "u-sam", name: "Sam Example", avatar: null } }));
    const { container, unmount } = render(<Section service={{}} rows={theirs} forMember="u-sam" />);
    expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(4);
    expect(container.textContent).not.toContain("you can help");
    expect(screen.getAllByText("Sam Example")).toHaveLength(4);
    fireEvent.click(screen.getByText("intent d"));
    expect(screen.getByText("Maya Chen")).toBeTruthy();
    expect(screen.getByLabelText("skip Sam Example")).toBeTruthy();
    unmount();
    const empty = render(<Section service={{}} rows={[]} status={statusWith(0)} forMember="u-sam" />);
    expect(empty.container.textContent).toBe("");
  });

  it("shows nothing when there is nobody to help", () => {
    const { container } = render(<Section service={{}} rows={[]} />);
    expect(container.textContent).toBe("");
  });

  it("offers to connect Google when you have no contacts yet, until you say skip", () => {
    localStorage.clear();
    render(<Section service={{}} rows={[]} status={statusWith(0)} />);
    expect(screen.getByText("you can help")).toBeTruthy();
    fireEvent.click(screen.getByText("connect Google contacts ▸"));
    expect(connect).toHaveBeenCalled();
    fireEvent.click(screen.getByText("skip"));
    expect(screen.queryByText("connect Google contacts ▸")).toBeNull();
  });

  it("comes back a week after skip, and stays away after the third", () => {
    localStorage.clear();
    const week = 7 * 24 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, "now");
    let at = 1_000_000_000_000;
    now.mockImplementation(() => at);
    const shown = () => {
      const view = render(<Section service={{}} rows={[]} status={statusWith(0)} />);
      const there = screen.queryByText("skip");
      if (there) fireEvent.click(there);
      view.unmount();
      return !!there;
    };
    expect(shown()).toBe(true);   // first "skip"
    at += week - 1000;
    expect(shown()).toBe(false);  // still resting
    at += 2000;
    expect(shown()).toBe(true);   // a week on: second "skip"
    at += week + 1000;
    expect(shown()).toBe(true);   // third "skip"
    at += 52 * week;
    expect(shown()).toBe(false);  // never again
    now.mockRestore();
  });

  it("syncs in place when Google is connected but no contacts came through", () => {
    localStorage.clear();
    render(<Section service={{}} rows={[]} status={statusWith(0, true)} />);
    fireEvent.click(screen.getByText("sync contacts ▸"));
    expect(doImport).toHaveBeenCalled();
  });

  it("shows three people folded, one line each", () => {
    render(<Section service={{}} />);
    expect(screen.getByText("you can help · 4")).toBeTruthy();
    expect(screen.getAllByRole("button", { expanded: false }).filter((b) => b.className === "sv-hp-line")).toHaveLength(3);
    expect(screen.queryByText("Jun Park")).toBeNull();
    expect(screen.queryByText("Maya Chen")).toBeNull();
  });

  it("sends \"show all\" to Introduce instead of opening the rest here", () => {
    render(<MemoryRouter><Routes><Route path="/" element={<SectionBody />} /><Route path="/introduce" element={<div>the introduce page</div>} /></Routes></MemoryRouter>);
    fireEvent.click(screen.getByText("show all ›"));
    expect(screen.getByText("the introduce page")).toBeTruthy();
  });

  it("opens one line at a time into the people who fit", () => {
    render(<Section service={{}} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    expect(screen.getByText("Maya Chen")).toBeTruthy();
    fireEvent.click(screen.getByText("Lena Ortiz"));
    expect(screen.queryByText("Maya Chen")).toBeNull();
    expect(screen.getByText("Rafael Sousa")).toBeTruthy();
  });

  it("introduces with the draft, once you send it", async () => {
    const open = vi.fn().mockResolvedValue({ ok: true });
    render(<Section service={{ open }} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    fireEvent.click(screen.getAllByText("introduce")[0]);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("send intro"));
    await waitFor(() => expect(open).toHaveBeenCalledWith("a-0", "Meet Maya Chen."));
    expect(await screen.findByText("introduced. both agents are talking it over.")).toBeTruthy();
  });

  it("drops someone on \"skip\", and the person with them once nobody is left", () => {
    const skip = vi.fn().mockResolvedValue({ ok: true });
    render(<Section service={{ skip }} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    fireEvent.click(document.querySelector(".sv-hp-skip")!);
    expect(skip).toHaveBeenCalledWith("a-0");
    expect(screen.getByText("Seren Sandikci")).toBeTruthy();
    fireEvent.click(screen.getByText("Lena Ortiz"));
    fireEvent.click(document.querySelector(".sv-hp-skip")!);
    expect(screen.queryByText("Lena Ortiz")).toBeNull();
  });

  it("never suggests a person again from the \"⋯\" beside a contact", async () => {
    const setMemberExcluded = vi.fn().mockResolvedValue({ ok: true });
    render(<Section service={{ setMemberExcluded }} />);
    fireEvent.click(screen.getByText("Ashish Rao"));
    fireEvent.click(screen.getAllByLabelText("More")[0]);
    fireEvent.click(screen.getByText("never suggest Ashish"));
    expect(screen.queryByText("Ashish Rao")).toBeNull();
    await waitFor(() => expect(setMemberExcluded).toHaveBeenCalledWith(expect.any(String), true));
  });

  it("adds a contact you type in yourself, with an empty intro to write", async () => {
    const helpContacts = vi.fn().mockResolvedValue([{ kind: "contact", id: "c-nora", name: "Nora Vale", avatar: null, line: "Partner at a seed fund" }]);
    const suggest = vi.fn().mockResolvedValue({ ok: true });
    const withNora = [{ ...ROWS[0], candidates: [{ proposalId: "a-new", status: "proposed" as const, contact: contact("c-nora", "Nora Vale"), draft: "" }, ...ROWS[0].candidates] }, ...ROWS.slice(1)];
    const help = vi.fn().mockResolvedValue(withNora);
    render(<Section service={{ helpContacts, suggest, help }} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    fireEvent.change(screen.getByLabelText("suggest someone for Seren"), { target: { value: "nora" } });
    fireEvent.click(await screen.findByText("Nora Vale"));
    await waitFor(() => expect(suggest).toHaveBeenCalledWith("a", "c-nora"));
    expect(await screen.findByText("Nora Vale invests at seed")).toBeTruthy();
    expect(helpContacts).toHaveBeenCalledWith("nora", "a");
  });

  it("tells apart people found under the same name, and leaves a name of its own alone", async () => {
    const helpContacts = vi.fn().mockResolvedValue([
      { kind: "member", id: "u-1", name: "Nora Vale", avatar: null, line: "Partner at a seed fund" },
      { kind: "member", id: "u-2", name: "Nora Vale", avatar: null, line: null },
      { kind: "contact", id: "c-1", name: "nora vale", avatar: null, line: "Investor", email: "nora@work.example" },
      { kind: "contact", id: "c-2", name: "Nora Vale", avatar: null, line: "Investor", email: "nora@home.example" },
      { kind: "contact", id: "c-3", name: "Nora Quist", avatar: null, line: "Designer", email: "quist@home.example" },
    ]);
    const suggest = vi.fn().mockResolvedValue({ ok: true });
    render(<Section service={{ helpContacts, suggest, help: vi.fn().mockResolvedValue(ROWS) }} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    fireEvent.change(screen.getByLabelText("suggest someone for Seren"), { target: { value: "nora" } });
    expect(await screen.findByText("Partner at a seed fund")).toBeTruthy();
    expect(screen.getByText("no intro yet")).toBeTruthy();
    expect(screen.getByText("nora@work.example")).toBeTruthy();
    expect(screen.queryByText("quist@home.example")).toBeNull();
    fireEvent.click(screen.getByText("nora@home.example"));
    await waitFor(() => expect(suggest).toHaveBeenCalledWith("a", "c-2"));
  });

  it("skips a person from beside their name, once their row is open", async () => {
    const dismissHelp = vi.fn().mockResolvedValue({ ok: true });
    const setMemberExcluded = vi.fn().mockResolvedValue({ ok: true });
    render(<Section service={{ dismissHelp, setMemberExcluded }} />);
    // A closed row carries no skip.
    expect(screen.queryByLabelText("skip Ashish Rao")).toBeNull();
    fireEvent.click(screen.getByText("Ashish Rao"));
    fireEvent.click(screen.getByLabelText("skip Ashish Rao"));
    await waitFor(() => expect(dismissHelp).toHaveBeenCalledWith("b"));
    expect(screen.queryByText("Ashish Rao")).toBeNull();
    expect(screen.queryByText("Priya Nair")).toBeNull();
    expect(setMemberExcluded).not.toHaveBeenCalled();
    // The message that follows offers to make it for good.
    expect(toast.text).toBe("skipped Ashish Rao");
    expect(toast.link?.label).toBe("never suggest Ashish");
    toast.link!.go();
    expect(setMemberExcluded).toHaveBeenCalledWith("u-b", true);
  });

  it("introduces someone already on Index with your own note", async () => {
    const helpContacts = vi.fn().mockResolvedValue([{ kind: "member", id: "u-anna", name: "Anna Kerner", avatar: null, line: "Immigration lawyer" }]);
    const introduceMember = vi.fn().mockResolvedValue({ ok: true, outcome: "joined" });
    const suggest = vi.fn();
    render(<Section service={{ helpContacts, introduceMember, suggest }} />);
    fireEvent.click(screen.getByText("Seren Sandikci"));
    fireEvent.change(screen.getByLabelText("suggest someone for Seren"), { target: { value: "anna" } });
    fireEvent.click(await screen.findByText("Anna Kerner"));
    // Nothing is sent until the intro is written.
    expect(introduceMember).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("your intro for Seren and Anna"), { target: { value: " Anna does O-1 visas. " } });
    fireEvent.click(screen.getByText("send intro"));
    await waitFor(() => expect(introduceMember).toHaveBeenCalledWith("a", "u-anna", "Anna does O-1 visas."));
    expect(await screen.findByText("introduced. Anna and Seren were already matched; they now see it came from you.")).toBeTruthy();
    expect(suggest).not.toHaveBeenCalled();
  });
});
