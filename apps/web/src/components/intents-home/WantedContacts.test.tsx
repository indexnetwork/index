import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { OpportunityProposal, WantedContact } from "@/services/introducer";

import WantedContacts from "./WantedContacts";

const contact = { id: "c1", name: "Jonas Meyer", line: "invests at seed", detail: "Partner, a seed fund", avatar: null, ghostUserId: null, email: "jonas@example.com" };
const pair = (id: string, name: string, line: string): OpportunityProposal => ({
  id, status: "proposed", failure: null, detection: {}, actors: [], interpretation: {}, context: {}, confidence: 0.8, opportunityId: null, networkTitle: "A network",
  member: { userId: `u-${id}`, name, avatar: null, line, intentId: `i-${id}`, intentText: `${name} ${line}` },
  contact, draft: `Meet ${name}.`,
});
const WANTED: WantedContact = {
  contact, invitedAt: null,
  pairs: [pair("a", "Ada Kaya", "is raising a seed round"), pair("b", "Tomas Ruiz", "wants infra investors"), pair("c", "Lena Weiss", "needs a lead investor"), pair("d", "Ben Okoro", "is raising soon"), pair("e", "Mira Sato", "wants an angel")],
};

function List({ onInvited = vi.fn(), onSkip = vi.fn(), onSkipContact = vi.fn() }) {
  return <MemoryRouter><WantedContacts contacts={[WANTED]} senderName="Sam Example" onInvited={onInvited} onSkip={onSkip} onSkipContact={onSkipContact} /></MemoryRouter>;
}
// The invite as it reads: its text, with the editable words as they stand now.
const message = () => {
  const group = screen.getByRole("group", { name: "invite to Jonas" });
  return [...Array.from(group.querySelectorAll("textarea"), (t) => t.value), group.textContent ?? ""].join("\n");
};
describe("you can help, by contact", () => {
  it("teases who is looking for a contact and what they want, and opens to the invite naming the first three", () => {
    render(<List />);
    // Folded: who is looking, how many more, and what the first of them wants.
    const tease = screen.getByTitle("Ada, Tomas and 3 more are looking for someone like Jonas");
    expect(tease.textContent).toContain("+2");
    expect(tease.textContent).toContain("Ada is raising a seed round");
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(message()).toContain("I'm an agent on Index. Sam Example thinks you should be here: a few people on Index are looking for someone like you:");
    expect(message()).toContain("Lena needs a lead investor");
    expect(message()).not.toContain("Ben");
    // The rest wait behind "+ add from N more".
    fireEvent.click(screen.getByRole("button", { name: "+ add from 2 more" }));
    fireEvent.click(screen.getByRole("button", { name: "add Ben Okoro to the invite" }));
    expect(message()).toContain("Ben is raising soon");
  });

  it("sends the invite naming whoever is left in it, in your words where you rewrote them", () => {
    const onInvited = vi.fn();
    render(<List onInvited={onInvited} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: "remove Tomas Ruiz from the invite" }));
    expect(message()).not.toContain("Tomas");
    // The words around the list are yours to rewrite; what you leave, Index words itself.
    fireEvent.change(screen.getByLabelText("the opening of your invite to Jonas"), { target: { value: " Jonas, you'd like these two. " } });
    fireEvent.click(screen.getByRole("button", { name: "send invite" }));
    expect(onInvited).toHaveBeenCalledWith(WANTED, [WANTED.pairs[0], WANTED.pairs[2]], { opening: "Jonas, you'd like these two." });
  });

  it("says only that people are looking once everyone is removed", () => {
    const onInvited = vi.fn();
    render(<List onInvited={onInvited} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    for (const name of ["Ada Kaya", "Tomas Ruiz"]) fireEvent.click(screen.getByRole("button", { name: `remove ${name} from the invite` }));
    expect(message()).toContain("someone on Index is looking for someone like you:");
    fireEvent.click(screen.getByRole("button", { name: "remove Lena Weiss from the invite" }));
    expect(message()).toContain("people on Index are looking for someone like you.");
    for (const name of ["Ada", "Tomas", "Lena"]) expect(message()).not.toContain(name);
    fireEvent.click(screen.getByRole("button", { name: "send invite" }));
    expect(onInvited).toHaveBeenCalledWith(WANTED, [], {});
  });

  it("skips a contact you don't want to invite", () => {
    const onSkipContact = vi.fn();
    render(<List onSkipContact={onSkipContact} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: "skip Jonas Meyer" }));
    expect(onSkipContact).toHaveBeenCalledWith(WANTED);
  });

  it("can't send again to a contact already invited", () => {
    render(<MemoryRouter><WantedContacts contacts={[{ ...WANTED, invitedAt: new Date().toISOString() }]} senderName="Sam Example" onInvited={vi.fn()} onSkip={vi.fn()} onSkipContact={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect((screen.getByRole("button", { name: "invited" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
